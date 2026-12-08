import express from 'express';
import path from 'node:path';
import type { AccessControl } from '../auth/access-control';
import type { StateStore } from '../state/state-store';

/**
 * Restore logs by handle (`/log/HANDLE.log`), for those who may see the restore. Authorization uses the
 * saved job, so it holds after a restart; logs without a job are admin-only.
 */
export function logRoutes ({ access, state }: { access: AccessControl; state: StateStore }): express.Router {
    const router = express.Router ();
    router.get ('/log/:filename', access.authenticate, (req: express.Request<{ filename: string }>, res: express.Response) => {
        const filename = req.params.filename;
        if (!/^[a-f0-9]{8}\.log$/.test (filename)) return res.status (404).end ();
        const user = access.principal (req);
        const job = state.jobByHandle (filename.slice (0, -4));
        if (!user.admin && (!job || !access.mayView (user, job))) return res.status (403).end ();
        return res.type ('text/plain').sendFile (filename, { root: path.resolve ('log') });
    });
    return router;
}
