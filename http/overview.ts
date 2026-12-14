import express from 'express';
import { Temporal } from '@js-temporal/polyfill';
import { accessLevel, permits } from '../management-schema';
import { destinationPlans, scheduleSummary } from '../destinations';
import { DESTINATION_KINDS } from '../backup-runtime';
import { activeJob } from '../state-store';
import type { AccessControl } from '../access-control';
import type { BackupService } from '../backup-runtime';
import type { DestinationPlan } from '../destinations';
import type { JobView } from '../job-view';
import type { ManagementDocument } from '../management-schema';
import type { ManagementStore } from '../management-store';
import type { RepositoryLocks } from '../repository-lock';
import type { Job, JobState, StateStore } from '../state-store';
import type { RestoreTrees } from '../trees';
import type { Config } from '../types';

export interface OverviewDependencies {
    access: AccessControl;
    config: () => Config;
    locks: RepositoryLocks;
    service: BackupService;
    state: StateStore;
    store: ManagementStore;
    trees: RestoreTrees;
    clock?: () => Date;
}
export type DayStatus = 'ok' | 'warning' | 'failed' | 'missed' | 'running' | 'none';
export interface Attention {
    level: 'error' | 'warning';
    kind: 'failed' | 'missed' | 'stale';
    message: string;
    detail: string;
    target: { sourceId: string; destinationId: string; jobId?: string };
    /** What the user may do about it: `run` the destination now, read the job's `log`. */
    actions: ('run' | 'log')[];
}
const DAYS = 30;
const RESTORES = 10;
const FINISHED: readonly JobState[] = ['done', 'warning', 'error', 'interrupted', 'cancelled'];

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
const timedOut = (job: Job) => job.state === 'cancelled' && job.message.startsWith ('Timed out');

/**
 * `GET /overview`: the sources a user can see with the state of their destinations, what needs attention,
 * the latest restores and, for administrators, the repositories.
 */
export function overviewRoutes ({ access, config, locks, service, state, store, trees, clock = () => new Date () }: OverviewDependencies): express.Router {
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
        const staleMs = config ().stale_hours * 3600000;
        const destination = (plan: DestinationPlan) => {
            const canRun = permits (user, plan.sourceId, 'operate');
            const latest = state.latestJob (plan.id, DESTINATION_KINDS);
            const finished = state.latestJob (plan.id, DESTINATION_KINDS, FINISHED);
            const success = state.latestJob (plan.id, DESTINATION_KINDS, ['done', 'warning']);
            const target = { sourceId: plan.sourceId, destinationId: plan.id };
            const label = plan.sourceName + ' → ' + plan.name;
            if (finished && (finished.state === 'error' || finished.state === 'interrupted' || timedOut (finished))) {
                attention.push ({ level: 'error', kind: 'failed', message: label + ': the last run failed', detail: finished.message, target: { ...target, jobId: finished.id },
                    actions: canRun ? ['run', 'log'] : [] });
            }
            if (latest?.state === 'skipped') {
                attention.push ({ level: 'warning', kind: 'missed', message: label + ': a scheduled run did not take place', detail: latest.message, target: { ...target, jobId: latest.id },
                    actions: canRun ? ['run'] : [] });
            }
            const reference = success?.finishedAt ?? state.seenSince (plan.id);
            if (plan.enabled && reference !== undefined && now.getTime () - Date.parse (reference) > staleMs) {
                attention.push ({ level: 'warning', kind: 'stale', message: label + ': no successful run for ' + String (config ().stale_hours) + ' hours',
                    detail: success?.finishedAt ? 'Last success ' + success.finishedAt : 'No successful run since it was added', target, actions: canRun ? ['run'] : [] });
            }
            const jobs = recent.get (plan.id) ?? [];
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
        const result: Record<string, unknown> = { user: { id: user.id, admin: user.admin }, serverTimezone: timezone, sources,
            attention: attention.sort ((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1)), restores };
        if (user.admin) result.repositories = repositories (document, locks, store);
        res.setHeader ('Cache-Control', 'no-store');
        res.json (result);
    });
    return router;
}
/** Repositories for administrators: their destinations, whether their credential has a passphrase, and who uses them now. */
function repositories (document: ManagementDocument, locks: RepositoryLocks, store: ManagementStore) {
    return document.repositories.map (repository => {
        const lock = locks.state (repository.location);
        return { id: repository.id, name: repository.name, location: repository.location, credential: repository.credential ?? null,
            hasPassphrase: repository.credential !== undefined && store.hasPassphrase (repository.credential), borgId: repository.borgId ?? null,
            maintenance: repository.maintenance, keyExportedAt: repository.keyExportedAt,
            destinations: document.sources.flatMap (source => source.destinations.filter (item => item.repository === repository.id).map (item => ({ id: item.id, sourceId: source.id }))),
            lock: { holders: lock.holders.map (party => party.owner), waiting: lock.waiting.map (party => party.owner) } };
    });
}
