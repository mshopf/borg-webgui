import express from 'express';
import { allowed, permittedTargets } from '../management-schema';
import { activeJob } from '../state-store';
import { mayAccessRestore } from '../restore';
import type { AccessControl } from '../access-control';
import type { BackupService } from '../backup-runtime';
import type { LegacyLog } from '../legacy-log';
import type { ManagedUser } from '../management-schema';
import type { ManagementStore } from '../management-store';
import type { Job, StateStore } from '../state-store';
import type { RestoreTrees } from '../trees';
import type { Config, StatusEntry } from '../types';

export interface StatusDependencies {
    access: AccessControl;
    config: () => Config;
    legacyLog: LegacyLog;
    service: BackupService;
    state: StateStore;
    store: ManagementStore;
    trees: RestoreTrees;
}
/** Backup runs on the main page; it lists the newest 30. */
const MAIN_PAGE_RUNS = 30;

const statusStates: Record<Job['state'], StatusEntry['state']> = {
    queued: 'wait', waiting: 'wait', running: 'run', done: 'done', warning: 'done', error: 'err', interrupted: 'err', skipped: 'err', cancelled: 'cancelled'
};
function time (value: string | undefined): number | null { return value === undefined ? null : Date.parse (value); }
/** A restore job as the main page lists it, for `user`. */
export function statusEntry (job: Job, user: ManagedUser): StatusEntry {
    return { id: job.id, handle: job.handle ?? null, state: statusStates[job.state], info: job.message, archive: job.params?.archive ?? '', short: job.params?.short ?? '',
        tschedule: time (job.queuedAt), texecute: time (job.startedAt), tfinish: time (job.finishedAt), twait: time (job.waitingSince), tretry: time (job.retryAt),
        cancellable: activeJob (job) && mayAccessRestore (user, job) };
}

/** The main page: browsable trees, restores and legacy log lines, schedules and backup runs the user may see. */
export function statusRoutes ({ access, config, legacyLog, service, state, store, trees }: StatusDependencies): express.Router {
    const router = express.Router ();
    router.get ('/status', (req, res) => {
        console.log (`* api/status`);
        const user = access.principal (req);
        const backups: Record<string, number> = {};
        for (const [name, entry] of trees.entries ()) {
            if (allowed (user, name, 'browse')) backups[name] = entry.archives.length - 1;
        }
        // The newest restores plus every active one, oldest first like the legacy lines they are merged with.
        const restores = state.jobs ({ kinds: ['restore'], targets: permittedTargets (user, 'restore'), requestedBy: user.id, limit: config ().max_status_entries });
        const listed = new Set (restores.map (job => job.id));
        restores.push (...state.activeJobs (['restore']).filter (job => !listed.has (job.id) && mayAccessRestore (user, job)));
        const entries = restores.map (job => ({ seen: Date.parse (job.queuedAt), entry: statusEntry (job, user) }));
        // Legacy log lines are not tied to a backup and only visible to administrators.
        if (user.admin) entries.push (...legacyLog.entries.map (({ seen, ...entry }) => ({ seen, entry })));
        entries.sort ((a, b) => a.seen - b.seen);
        const nextRuns = service.nextRuns ();
        res.json ({ backups, state: entries.map (item => item.entry), config: config ().client_config, admin: user.admin,
            scheduled: store.snapshot ().backups.filter (backup => allowed (user, backup.id, 'browse') || allowed (user, backup.id, 'run'))
                .map (backup => ({ id: backup.id, name: backup.name, enabled: backup.enabled, nextRun: nextRuns[backup.id], canRun: allowed (user, backup.id, 'run') })),
            backupRuns: service.runs ({ limit: MAIN_PAGE_RUNS, targets: permittedTargets (user, 'run') }) });
    });
    return router;
}
