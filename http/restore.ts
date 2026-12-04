import express from 'express';
import path from 'node:path';
import { z } from 'zod';
import { credentialEnvironment } from '../backup-process';
import { normalizeRepository } from '../backup-repository';
import { mayAccessRestore, restoreJob } from '../restore';
import type { AccessControl } from '../access-control';
import type { ManagementStore } from '../management-store';
import type { RestoreQueue } from '../restore';
import type { StateStore } from '../state-store';
import type { RestoreTrees } from '../trees';
import type { Config } from '../types';

// Paths become Borg pattern lines: a line break would inject another pattern.
const restoreRequest = z.object ({
    archive: z.string (),
    list: z.array (z.string ().min (1).refine (item => !/[\r\n\0]/.test (item))).min (1)
});

export interface RestoreDependencies {
    access: AccessControl;
    config: () => Config;
    restores: RestoreQueue;
    state: StateStore;
    store: ManagementStore;
    trees: RestoreTrees;
}

export function restoreRoutes ({ access, config, restores, state, store, trees }: RestoreDependencies): express.Router {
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

        const repository = entry.borg_repo ?? config ().borg_repo;
        const credential = store.snapshot ().credentials.find (item => item.id === entry.credentialId);
        // Repository, arguments and credential environment are fixed now; later edits cannot redirect the restore.
        const job = restores.enqueue ({ backup: req.params.backup, archive, list, user: user.id, directory: path.resolve (entry.restore) },
            { repository: repository ? normalizeRepository (repository) : undefined, args: [...entry.borg_args ?? []], env: credentialEnvironment (credential) });
        state.audit (user.id, 'restore.request', req.params.backup, { job: job.id, handle: job.handle, archive, paths: list.length, firstPath: list[0] });
        return res.json (job.handle);
    });
    router.post ('/restores/:id/cancel', (req, res) => {
        const user = access.principal (req);
        z.strictObject ({}).parse (req.body);
        const job = restoreJob (state.job (req.params.id));
        if (!job) return res.status (404).json ({ error: 'Unknown restore' });
        if (!mayAccessRestore (user, job)) return res.status (403).json ({ error: 'Access denied' });
        if (!restores.cancel (job.id)) return res.status (409).json ({ error: 'Restore is not active' });
        state.audit (user.id, 'restore.cancel', job.target, { job: job.id, handle: job.handle });
        return res.json ({ cancelled: true });
    });
    return router;
}
