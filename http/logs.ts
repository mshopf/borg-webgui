import express from 'express';
import path from 'node:path';
import { allowed } from '../management-schema';
import type { AccessControl } from '../access-control';
import type { LegacyLog } from '../legacy-log';

/** Restore logs (`log/HANDLE.log`) for administrators and users who may restore from that backup. */
export function logRoutes ({ access, legacyLog }: { access: AccessControl; legacyLog: LegacyLog }): express.Router {
    const router = express.Router ();
    router.get ('/log/:filename', access.authenticate, (req: express.Request<{ filename: string }>, res: express.Response) => {
        const filename = req.params.filename;
        if (!/^[a-f0-9]{8}\.log$/.test (filename)) return res.status (404).end ();
        const user = access.principal (req);
        const item = legacyLog.entries.find (entry => entry.handle === filename.slice (0, -4));
        if (!user.admin && (!item || !('backup' in item) || !allowed (user, item.backup, 'restore'))) return res.status (403).end ();
        return res.type ('text/plain').sendFile (filename, { root: path.resolve ('log') });
    });
    return router;
}
