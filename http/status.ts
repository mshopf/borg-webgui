import express from 'express';
import { allowed } from '../management-schema';
import type { AccessControl } from '../access-control';
import type { BackupService } from '../backup-runtime';
import type { LegacyLog } from '../legacy-log';
import type { ManagementStore } from '../management-store';
import type { RestoreTrees } from '../trees';
import type { Config, StatusEntry } from '../types';

export interface StatusDependencies {
    access: AccessControl;
    config: () => Config;
    legacyLog: LegacyLog;
    service: BackupService;
    store: ManagementStore;
    trees: RestoreTrees;
}

/** The main page: browsable trees, restore/legacy log entries, schedules and backup runs the user may see. */
export function statusRoutes ({ access, config, legacyLog, service, store, trees }: StatusDependencies): express.Router {
    const router = express.Router ();
    router.get ('/status', (req, res) => {
        console.log (`* api/status`);
        const user = access.principal (req);
        const backups: Record<string, number> = {};
        for (const [name, entry] of trees.entries ()) {
            if (allowed (user, name, 'browse')) backups[name] = entry.archives.length - 1;
        }
        const state: StatusEntry[] = legacyLog.entries.filter (item => user.admin || ('backup' in item && allowed (user, item.backup, 'restore')))
            .map (({ handle, state, info, tschedule, texecute, tfinish, twait, tretry, short, archive }) =>
                ({ handle, state, info, tschedule, texecute, tfinish, twait, tretry, short, archive }));
        const nextRuns = service.nextRuns ();
        res.json ({ backups, state, config: config ().client_config, admin: user.admin,
            scheduled: store.snapshot ().backups.filter (backup => allowed (user, backup.id, 'browse') || allowed (user, backup.id, 'run'))
                .map (backup => ({ id: backup.id, name: backup.name, enabled: backup.enabled, nextRun: nextRuns[backup.id], canRun: allowed (user, backup.id, 'run') })),
            backupRuns: service.runs ().filter (run => allowed (user, run.backupId, 'run')) });
    });
    return router;
}
