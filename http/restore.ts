import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import { credentialEnvironment } from '../backup-process';
import { normalizeRepository } from '../backup-repository';
import type { AccessControl } from '../access-control';
import type { ManagementStore } from '../management-store';
import type { RestoreQueue } from '../restore';
import type { RestoreTrees } from '../trees';
import type { Config, RestoreJob } from '../types';

// Paths become Borg pattern lines: a line break would inject another pattern.
const restoreRequest = z.object ({
    archive: z.string (),
    list: z.array (z.string ().min (1).refine (item => !/[\r\n\0]/.test (item))).min (1)
});

export interface RestoreDependencies {
    access: AccessControl;
    config: () => Config;
    restores: RestoreQueue;
    store: ManagementStore;
    trees: RestoreTrees;
}

export function restoreRoutes ({ access, config, restores, store, trees }: RestoreDependencies): express.Router {
    const router = express.Router ();
    router.post ('/restore/:backup', (req, res) => {
        const user = access.require (req, req.params.backup, 'restore');
        console.log (`* api/restore ${req.params.backup}`);
        const body = restoreRequest.safeParse (req.body);
        if (!body.success) return res.status (400).json ({ error: 'Expected an archive name and nonempty list of paths' });
        const { archive, list } = body.data;
        const entry = trees.get (req.params.backup);
        if (entry === undefined) return res.status (403).send (null);
        if (!entry.archives.includes (archive)) return res.status (404).send (null);

        const job: RestoreJob = { backup: req.params.backup, archive, list, user: user.id, short: (list[0] ?? '').substring (0, 20) + '...',
            handle: crypto.randomBytes (4).toString ('hex'), tschedule: Date.now (), texecute: null, tfinish: null, state: 'wait', info: 'queued' };
        const repository = entry.borg_repo ?? config ().borg_repo;
        const credential = store.snapshot ().credentials.find (item => item.id === entry.credentialId);
        // Keep credential/environment snapshots out of the job that status/log JSON serializes.
        restores.enqueue (job, { repository: repository ? normalizeRepository (repository) : undefined,
            directory: path.resolve (entry.restore), args: [...entry.borg_args ?? []], env: credentialEnvironment (credential) });
        return res.json (job.handle);
    });
    return router;
}
