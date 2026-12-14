import express from 'express';
import { z } from 'zod';
import { credentialEnvironment } from '../backup-process';
import { destinationPlan, withSecrets } from '../destinations';
import type { AccessControl } from '../access-control';
import type { ManagementStore } from '../management-store';
import type { RestoreQueue } from '../restore';
import type { StateStore } from '../state-store';
import type { RestoreTrees } from '../trees';

// Paths become Borg pattern lines: a line break would inject another pattern.
const restoreRequest = z.object ({
    archive: z.string (),
    list: z.array (z.string ().min (1).refine (item => !/[\r\n\0]/.test (item))).min (1)
});

export interface RestoreDependencies {
    access: AccessControl;
    restores: RestoreQueue;
    state: StateStore;
    store: ManagementStore;
    trees: RestoreTrees;
}

/** `POST /restore/:destination`: extract paths of one archive with the destination's repository, credential and restore settings. */
export function restoreRoutes ({ access, restores, state, store, trees }: RestoreDependencies): express.Router {
    const router = express.Router ();
    router.post ('/restore/:backup', (req, res) => {
        const user = access.require (req, req.params.backup, 'restore');
        const body = restoreRequest.safeParse (req.body);
        if (!body.success) return res.status (400).json ({ error: 'Expected an archive name and nonempty list of paths' });
        const { archive, list } = body.data;
        const entry = trees.get (req.params.backup);
        const found = destinationPlan (store.snapshot (), req.params.backup);
        if (entry === undefined || found === undefined) return res.status (404).json ({ error: 'Unknown destination' });
        if (!entry.archives.includes (archive)) return res.status (404).json ({ error: 'Unknown archive' });
        // Repository, arguments and credential environment are fixed now; later edits cannot redirect the restore.
        const plan = withSecrets (found, id => store.passphrase (id));
        const job = restores.enqueue ({ backup: plan.id, sourceId: plan.sourceId, archive, list, user: user.id, directory: plan.restoreRoot },
            { repository: plan.repository.location, args: [...plan.extractArgs], env: credentialEnvironment (plan.repository.credential) });
        state.audit (user.id, 'restore.request', req.params.backup, { job: job.id, handle: job.handle, archive, paths: list.length, firstPath: list[0] });
        return res.json (job.handle);
    });
    return router;
}
