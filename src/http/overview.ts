import express from 'express';
import { Temporal } from '@js-temporal/polyfill';
import { accessLevel, permits } from '../config/management-schema';
import { destinationPlans, scheduleSummary } from '../config/destinations';
import { DESTINATION_KINDS } from '../backup/backup-runtime';
import { activeJob } from '../state/state-store';
import { formatBytes } from '../backup/borg-log';
import { destinationHealth, lastFailure, staleHours } from '../monitoring/health';
import type { AccessControl } from '../auth/access-control';
import type { BackupService } from '../backup/backup-runtime';
import type { DestinationPlan } from '../config/destinations';
import type { JobView } from '../state/job-view';
import type { Maintenance, RepositoryHealth, SpaceInfo } from '../backup/maintenance';
import type { ManagementDocument } from '../config/management-schema';
import type { ManagementStore } from '../config/management-store';
import type { RepositoryLocks } from '../backup/repository-lock';
import type { Job, StateStore } from '../state/state-store';
import type { RestoreTrees } from '../restore/trees';
import type { Config } from '../types';

export interface OverviewDependencies {
    access: AccessControl;
    config: () => Config;
    locks: RepositoryLocks;
    maintenance: Maintenance;
    service: BackupService;
    state: StateStore;
    store: ManagementStore;
    trees: RestoreTrees;
    clock?: () => Date;
}
export type DayStatus = 'ok' | 'warning' | 'failed' | 'missed' | 'running' | 'none';
export interface Attention {
    level: 'error' | 'warning';
    kind: 'failed' | 'missed' | 'stale' | 'check-failed' | 'check-overdue' | 'low-disk' | 'key-not-exported';
    message: string;
    detail: string;
    target: { sourceId: string; destinationId: string; jobId?: string } | { repositoryId: string; jobId?: string } | { sourceId: string; jobId: string };
    /** What the user may do about it: `run` the destination now, read the job's `log`, `check` the repository, export its key. */
    actions: ('run' | 'log' | 'check' | 'key-export')[];
}
const DAYS = 30;
const RESTORES = 10;

/** Status of one local day: a running job; else the best outcome (a later success makes a failed day ok). */
function dayStatus (jobs: readonly Job[]): DayStatus {
    const states = new Set (jobs.map (job => job.state));
    if (jobs.some (activeJob)) return 'running';
    if (states.has ('done')) return 'ok';
    if (states.has ('warning')) return 'warning';
    if (states.has ('error') || states.has ('interrupted') || states.has ('cancelled')) return 'failed';
    if (states.has ('skipped')) return 'missed';
    return 'none';
}
function summary (view: JobView): Partial<JobView> {
    const { id, kind, state, origin, queuedAt, startedAt, finishedAt, message, statistics, progress } = view;
    return { id, kind, state, origin, queuedAt, startedAt, finishedAt, message, statistics, progress };
}

/**
 * `GET /overview`: the sources a user can see with the state of their destinations, what needs attention,
 * the latest restores and, for administrators, the repositories.
 */
export function overviewRoutes ({ access, config, locks, maintenance, service, state, store, trees, clock = () => new Date () }: OverviewDependencies): express.Router {
    const router = express.Router ();
    router.get ('/overview', (req, res) => {
        const user = access.principal (req);
        const now = clock ();
        const timezone = Intl.DateTimeFormat ().resolvedOptions ().timeZone;
        const today = Temporal.Instant.fromEpochMilliseconds (now.getTime ()).toZonedDateTimeISO (timezone).toPlainDate ();
        const days = Array.from ({ length: DAYS }, (_, index) => today.subtract ({ days: DAYS - 1 - index }).toString ());
        const since = new Date (Temporal.PlainDate.from (days[0] ?? today.toString ()).toZonedDateTime (timezone).epochMilliseconds).toISOString ();
        const localDay = (iso: string) => Temporal.Instant.from (iso).toZonedDateTimeISO (timezone).toPlainDate ().toString ();
        const recent = new Map<string, Job[]> ();
        for (const job of state.jobsSince (DESTINATION_KINDS, since)) recent.set (job.target, [...recent.get (job.target) ?? [], job]);
        const document = store.snapshot ();
        const plans = destinationPlans (document).filter (plan => permits (user, plan.sourceId, 'browse'));
        const nextRuns = service.nextRuns (now);
        const attention: Attention[] = [];
        const hours = staleHours (document, config ());
        const destination = (plan: DestinationPlan) => {
            const canRun = permits (user, plan.sourceId, 'operate');
            const { latest, success, failed, missed, stale } = destinationHealth (plan, state, now, hours);
            const target = { sourceId: plan.sourceId, destinationId: plan.id };
            const label = plan.sourceName + ' → ' + plan.name;
            if (failed) {
                attention.push ({ level: 'error', kind: 'failed', message: label + ': the last run failed', detail: failed.message, target: { ...target, jobId: failed.id },
                    actions: canRun ? ['run', 'log'] : [] });
            }
            if (missed) {
                attention.push ({ level: 'warning', kind: 'missed', message: label + ': a scheduled run did not take place', detail: missed.message, target: { ...target, jobId: missed.id },
                    actions: canRun ? ['run'] : [] });
            }
            if (stale) {
                attention.push ({ level: 'warning', kind: 'stale', message: label + ': no successful run for ' + String (hours) + ' hours',
                    detail: success?.finishedAt ? 'Last success ' + success.finishedAt : 'No successful run since it was added', target, actions: canRun ? ['run'] : [] });
            }
            // Runs into another repository say nothing about the current one (rows without one recorded count).
            const jobs = (recent.get (plan.id) ?? []).filter (job => job.details?.repository === undefined || job.details.repository === plan.repository.id);
            const tree = trees.get (plan.id);
            return {
                id: plan.id, name: plan.name, kind: plan.origin.type === 'external' ? 'index' : 'backup',
                repository: { id: plan.repository.id, name: plan.repository.name, location: plan.repository.location },
                enabled: plan.enabled, schedule: { ...plan.schedule, summary: scheduleSummary (plan.schedule) }, nextRun: nextRuns[plan.id] ?? null,
                lastJob: latest ? summary (service.present (latest)) : null, lastSuccessAt: success?.finishedAt ?? null,
                days: days.map (date => ({ date, status: dayStatus (jobs.filter (job => localDay (job.queuedAt) === date)) })),
                archives: tree ? tree.archives.length - 1 : null, lastArchiveBytes: success?.statistics?.originalBytes ?? null, canRun
            };
        };
        const sources = document.sources.filter (source => permits (user, source.id, 'browse')).map (source => ({
            id: source.id, name: source.name, origin: source.origin.type === 'ssh-pull' ? { type: source.origin.type, host: source.origin.host } : { type: source.origin.type },
            access: accessLevel (user, source.id),
            destinations: plans.filter (plan => plan.sourceId === source.id).map (destination)
        }));
        const restores = state.jobs ({ kinds: ['restore'], targets: access.destinationsFor (user, 'restore'), requestedBy: user.id, limit: RESTORES })
            .filter (job => access.mayView (user, job)).reverse ().slice (0, RESTORES)
            .map (job => ({ ...service.present (job), canOperate: access.mayOperate (user, job) }));
        const limit = config ().download_max_bytes;
        const result: Record<string, unknown> = { user: { id: user.id, admin: user.admin }, serverTimezone: timezone, sources,
            downloads: { enabled: limit !== 0, maxBytes: limit ?? null },
            attention: attention.sort ((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1)), restores };
        if (user.admin) {
            const health = new Map (document.repositories.map (repository => [repository.id, maintenance.health (repository, now)]));
            result.repositories = repositories (document, locks, store, health);
            attention.push (...repositoryAttention (document, health, state));
            for (const source of document.sources) {
                const cleanup = lastFailure (state, source.id, ['cleanup']);
                if (cleanup) attention.push ({ level: 'error', kind: 'failed', message: 'Source ' + source.name + ': the last cleanup of restore folders failed',
                    detail: cleanup.message, target: { sourceId: source.id, jobId: cleanup.id }, actions: ['log'] });
            }
            attention.sort ((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1));
        }
        res.setHeader ('Cache-Control', 'no-store');
        res.json (result);
    });
    return router;
}
function percent (space: SpaceInfo): string { return String (Math.floor (space.freeBytes * 100 / space.totalBytes)) + '%'; }
/** Repository problems, for administrators. */
function repositoryAttention (document: ManagementDocument, health: Map<string, RepositoryHealth>, jobs: StateStore): Attention[] {
    const items: Attention[] = [];
    for (const repository of document.repositories) {
        const state = health.get (repository.id);
        if (!state) continue;
        const label = 'Repository ' + repository.name;
        const target = { repositoryId: repository.id };
        const { status, space } = state;
        const compaction = lastFailure (jobs, repository.id, ['compact']);
        if (compaction) {
            items.push ({ level: 'error', kind: 'failed', message: label + ': the last compaction failed', detail: compaction.message, target: { ...target, jobId: compaction.id }, actions: ['log'] });
        }
        if (state.checkFailed) {
            const incomplete = status.lastCheckResult === 'incomplete';
            items.push ({ level: 'error', kind: 'check-failed', message: label + (incomplete ? ': the last check did not complete' : ': the last check failed'),
                detail: (incomplete ? 'Timed out or interrupted ' : 'Checked ') + String (status.lastCheckAt) + '; see the log',
                target: status.lastCheckJob ? { ...target, jobId: status.lastCheckJob } : target, actions: ['check', 'log'] });
        }
        if (state.checkOverdue) {
            items.push ({ level: 'warning', kind: 'check-overdue', message: label + ': check overdue',
                detail: 'Checked every ' + String (repository.maintenance.checkEveryDays) + ' days; ' + (status.lastCheckAt ? 'last check ' + status.lastCheckAt : 'never checked'), target, actions: ['check'] });
        }
        if (state.lowDisk && space) {
            items.push ({ level: 'warning', kind: 'low-disk', message: label + ': ' + percent (space) + ' disk space free',
                detail: formatBytes (space.freeBytes) + ' of ' + formatBytes (space.totalBytes) + ' free', target, actions: [] });
        }
        if (state.keyNotExported) {
            items.push ({ level: 'warning', kind: 'key-not-exported', message: label + ': key never exported',
                detail: 'Without the key, the passphrase cannot open this repository if its key is lost', target, actions: ['key-export'] });
        }
    }
    return items;
}
/** Repositories for administrators: their destinations, whether their credential has a passphrase, health, and who uses them now. */
function repositories (document: ManagementDocument, locks: RepositoryLocks, store: ManagementStore, health: Map<string, RepositoryHealth>) {
    return document.repositories.map (repository => {
        const lock = locks.state (repository.location);
        const { status, space } = health.get (repository.id) ?? { status: {} };
        return { id: repository.id, name: repository.name, location: repository.location, credential: repository.credential ?? null,
            hasPassphrase: repository.credential !== undefined && store.hasPassphrase (repository.credential), borgId: repository.borgId ?? null,
            maintenance: repository.maintenance, keyExportedAt: repository.keyExportedAt,
            lastCheckAt: status.lastCheckAt ?? null, lastCheckResult: status.lastCheckResult ?? null, lastCheckJob: status.lastCheckJob ?? null,
            sizeBytes: status.sizeBytes ?? null, sizeAt: status.sizeAt ?? null,
            freeBytes: space?.freeBytes ?? null, totalBytes: space?.totalBytes ?? null, spaceAt: space?.at ?? null, spaceOutdated: space?.outdated === true,
            destinations: document.sources.flatMap (source => source.destinations.filter (item => item.repository === repository.id).map (item => ({ id: item.id, sourceId: source.id }))),
            lock: { holders: lock.holders.map (party => party.owner), waiting: lock.waiting.map (party => party.owner) } };
    });
}
