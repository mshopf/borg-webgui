import type { AccessControl } from '../auth/access-control';
import type { StateStore } from '../state/state-store';
import express from 'express';
import path from 'node:path';
import { constants, promises as fs } from 'node:fs';
import { pipeline } from 'node:stream/promises';

/** Check the descriptor that is read, even if a log was replaced after authorization. */
export async function openLog (filename: string): Promise<fs.FileHandle | undefined> {
    let file: fs.FileHandle | undefined;
    try {
        file = await fs.open (filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const info = await file.stat ();
        if (info.isFile () && info.nlink === 1) return file;
    } catch (error) {
        await file?.close ();
        if (error instanceof Error && 'code' in error && ['ENOENT', 'ELOOP', 'ENOTDIR'].includes (String (error.code))) return undefined;
        throw error;
    }
    await file?.close ();
    return undefined;
}
export async function sendLog (filename: string, res: express.Response): Promise<void> {
    const file = await openLog (filename);
    if (!file) { res.status (404).json ({ error: 'This job has no log' }); return; }
    res.type ('text/plain').set ('Cache-Control', 'no-store');
    try { await pipeline (file.createReadStream (), res); }
    finally { await file.close (); }
}

/**
 * Restore logs by handle (`/log/HANDLE.log`), for those who may see the restore. Authorization uses the
 * saved job, so it holds after a restart; logs without a job are admin-only.
 */
export function logRoutes ({ access, state }: { access: AccessControl; state: StateStore }): express.Router {
    const router = express.Router ();
    router.get ('/log/:filename', access.authenticate, (req: express.Request<{ filename: string }>, res: express.Response) => {
        const filename = req.params.filename;
        if (!/^(?:[a-f0-9]{8}|[a-f0-9]{32})\.log$/.test (filename)) return res.status (404).end ();
        const user = access.principal (req);
        const job = state.jobByHandle (filename.slice (0, -4));
        if (!user.admin && (!job || !access.mayView (user, job))) return res.status (403).end ();
        return sendLog (path.resolve ('log', filename), res);
    });
    return router;
}
