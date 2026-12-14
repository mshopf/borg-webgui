import express from 'express';
import { z } from 'zod';
import { credentialEnvironment } from '../backup/backup-process';
import { destinationPlan, withSecrets } from '../config/destinations';
import { DownloadTickets } from '../restore/download';
import type { AccessControl } from '../auth/access-control';
import type { ManagementStore } from '../config/management-store';
import type { RestoreQueue } from '../restore/restore';
import type { StateStore } from '../state/state-store';
import type { RestoreTrees } from '../restore/trees';
import type { Config } from '../types';

// Paths become Borg pattern lines: a line break would inject another pattern.
const restoreRequest = z.object ({
    archive: z.string ().min (1).max (255).regex (/^[^/\\\0\r\n]+$/).refine (name => name !== '.' && name !== '..'),
    list: z.array (z.string ().min (1).max (4096).refine (item => !/[\r\n\0]/.test (item) &&
        !item.startsWith ('/') && !item.split ('/').some (part => part === '.' || part === '..'))).min (1).max (10000)
});
/** A download may say how large the client expects it to be: over `download_max_bytes`, it is refused at once. */
const downloadRequest = restoreRequest.extend ({ estimatedBytes: z.number ().int ().min (0).optional () });
const ticketParameter = z.string ().regex (/^[A-Za-z0-9_-]{43}$/);

export interface RestoreDependencies {
    access: AccessControl;
    config: () => Config;
    restores: RestoreQueue;
    state: StateStore;
    store: ManagementStore;
    trees: RestoreTrees;
    /** Download tickets; tests pass their own clock. */
    tickets?: DownloadTickets;
}
function status (error: unknown): number {
    return error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : 500;
}

/** `POST /restore/:destination`: extract paths of one archive with the destination's repository, credential and restore settings. */
export function restoreRoutes ({ access, config, restores, state, store, trees, tickets = new DownloadTickets () }: RestoreDependencies): express.Router {
    const router = express.Router ();
    /** Why a download of `archive` from `destination` cannot start now (status and message), checked at both steps. */
    const downloadProblem = (destination: string, archive: string, estimatedBytes: number | undefined): [number, string] | undefined => {
        const entry = trees.get (destination);
        if (entry === undefined || destinationPlan (store.snapshot (), destination) === undefined) return [404, 'Unknown destination'];
        if (!entry.archives.includes (archive)) return [404, 'Unknown archive'];
        const limit = config ().download_max_bytes;
        if (limit === 0) return [403, 'Downloads are disabled; request a restore instead'];
        // Without an estimate (unknown sizes), the limit applies to the bytes sent.
        if (limit !== undefined && estimatedBytes !== undefined && estimatedBytes > limit) {
            return [413, 'The selection is larger than downloads may be (' + String (limit) + ' bytes); request a restore instead'];
        }
        return undefined;
    };
    /**
     * `POST /restore/:destination/tar`: checks a download (access, selection, limit, a busy repository)
     * and answers `{ url }`, a one-time link for the browser, valid for 60 seconds, for this user and session.
     */
    router.post ('/restore/:backup/tar', async (req, res) => {
        const user = access.require (req, req.params.backup, 'restore');
        const body = downloadRequest.safeParse (req.body);
        if (!body.success) return res.status (400).json ({ error: 'Expected an archive name, a nonempty list of paths and an optional estimatedBytes' });
        const { archive, list, estimatedBytes } = body.data;
        const problem = downloadProblem (req.params.backup, archive, estimatedBytes);
        if (problem) return res.status (problem[0]).json ({ error: problem[1] });
        const found = destinationPlan (store.snapshot (), req.params.backup);
        if (found) await restores.downloads.available ({ plan: found, archive, user: user.id });
        const session = access.session (req);
        const token = tickets.issue ({ user: user.id, destination: req.params.backup, archive, list, ...session === undefined ? {} : { session },
            ...estimatedBytes === undefined ? {} : { estimatedBytes } });
        return res.json ({ url: '/api/restore/tar/' + token });
    });
    /**
     * `GET /restore/tar/:ticket`: the selection as `DESTINATION-ARCHIVE.tar`, streamed by `borg export-tar`.
     * The browser opens it itself, so failures before the first byte are short texts.
     */
    router.get ('/restore/tar/:ticket', async (req, res) => {
        const fail = (code: number, message: string) => { res.status (code).type ('text/plain; charset=utf-8').send (message + '\n'); };
        const token = ticketParameter.safeParse (req.params.ticket);
        const user = access.principal (req);
        const ticket = token.success ? tickets.redeem (token.data, user.id, access.session (req)) : undefined;
        if (!ticket) { fail (404, 'This download link is unknown or has expired; start the download again'); return; }
        try {
            access.require (req, ticket.destination, 'restore');
            const problem = downloadProblem (ticket.destination, ticket.archive, ticket.estimatedBytes);
            const found = destinationPlan (store.snapshot (), ticket.destination);
            if (problem || !found) { fail (...problem ?? [404, 'Unknown destination']); return; }
            const limit = config ().download_max_bytes;
            await restores.downloads.serve (res, { plan: withSecrets (found, id => store.passphrase (id)), archive: ticket.archive, list: ticket.list, user: user.id,
                ...limit === undefined ? {} : { maxBytes: limit } });
        } catch (error) {
            if (res.headersSent || res.destroyed) return;
            const code = status (error);
            fail (code, code < 500 && error instanceof Error ? error.message : 'The download failed; see the job log');
        }
    });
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
            { repository: plan.repository.location, root: plan.restoreRoot, args: [...plan.extractArgs], env: credentialEnvironment (plan.repository.credential) });
        state.audit (user.id, 'restore.request', req.params.backup, { job: job.id, handle: job.handle, archive, paths: list.length, firstPath: list[0] });
        return res.json (job.handle);
    });
    return router;
}
