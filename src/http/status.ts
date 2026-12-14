import express from 'express';
import { permits } from '../config/management-schema';
import { activeJob } from '../state/state-store';
import { destinationPlans } from '../config/destinations';
import { SERVICE_KINDS } from '../backup/backup-runtime';
import type { AccessControl } from '../auth/access-control';
import type { BackupService } from '../backup/backup-runtime';
import type { ManagementStore } from '../config/management-store';
import type { Job, StateStore } from '../state/state-store';
import type { RestoreTrees } from '../restore/trees';
import type { Config, StatusEntry } from '../types';

export interface StatusDependencies {
    access: AccessControl;
    config: () => Config;
    service: BackupService;
    state: StateStore;
    store: ManagementStore;
    trees: RestoreTrees;
}
/** Backup runs listed in `/api/status`. */
const STATUS_RUNS = 30;

const statusStates: Record<Job['state'], StatusEntry['state']> = {
    queued: 'wait', waiting: 'wait', running: 'run', done: 'done', warning: 'done', error: 'err', interrupted: 'err', skipped: 'err', cancelled: 'cancelled'
};
function time (value: string | undefined): number | null { return value === undefined ? null : Date.parse (value); }
/** A restore job as a row of `/api/status`; `mayCancel`: the user may cancel it while it is active. */
export function statusEntry (job: Job, mayCancel: boolean): StatusEntry {
    return { id: job.id, handle: job.handle ?? null, state: statusStates[job.state], info: job.message, archive: job.params?.archive ?? '', short: job.params?.short ?? '',
        tschedule: time (job.queuedAt), texecute: time (job.startedAt), tfinish: time (job.finishedAt), twait: time (job.waitingSince), tretry: time (job.retryAt),
        cancellable: activeJob (job) && mayCancel };
}

/** `/api/status`: browsable trees, client limits and, for scripts, the restores, schedules and backup runs the user may see. */
export function statusRoutes ({ access, config, service, state, store, trees }: StatusDependencies): express.Router {
    const router = express.Router ();
    router.get ('/status', (req, res) => {
        const user = access.principal (req);
        const backups: Record<string, number> = {};
        for (const [name, entry] of trees.entries ()) {
            if (permits (user, access.sourceOf (name), 'browse')) backups[name] = entry.archives.length - 1;
        }
        // The newest restores plus every active one, oldest first.
        const restores = state.jobs ({ kinds: ['restore'], targets: access.destinationsFor (user, 'restore'), requestedBy: user.id, limit: config ().max_status_entries })
            .filter (job => access.mayView (user, job));
        const listed = new Set (restores.map (job => job.id));
        restores.push (...state.activeJobs (['restore']).filter (job => !listed.has (job.id) && access.mayView (user, job)));
        restores.sort ((a, b) => a.queuedAt < b.queuedAt ? -1 : a.queuedAt > b.queuedAt ? 1 : 0);
        const nextRuns = service.nextRuns ();
        const limit = config ().download_max_bytes;
        res.json ({ backups, state: restores.map (job => statusEntry (job, access.mayOperate (user, job))), config: config ().client_config, admin: user.admin,
            downloads: { enabled: limit !== 0, maxBytes: limit ?? null },
            scheduled: destinationPlans (store.snapshot ()).filter (plan => permits (user, plan.sourceId, 'browse'))
                .map (plan => ({ id: plan.id, name: plan.name, sourceName: plan.sourceName, enabled: plan.enabled, nextRun: nextRuns[plan.id] ?? null, canRun: permits (user, plan.sourceId, 'operate') })),
            // Repository jobs are for administrators; cleanups for restore users of their source (as in /api/jobs).
            backupRuns: service.runs ({ limit: STATUS_RUNS, targets: access.destinationsFor (user, 'browse'), kinds: user.admin ? SERVICE_KINDS : ['backup', 'index', 'cleanup'],
                visible: job => access.mayView (user, job) }) });
    });
    return router;
}
