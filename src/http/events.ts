import express from 'express';
import path from 'node:path';
import { openLog } from './logs';
import { StringDecoder } from 'node:string_decoder';
import { permits } from '../config/management-schema';
import { activeJob } from '../state/state-store';
import { statusEntry } from './status';
import type { AccessControl } from '../auth/access-control';
import type { BackupService } from '../backup/backup-runtime';
import type { BusEvent, EventBus } from '../state/events';
import type { JobView } from '../state/job-view';
import type { ManagedUser } from '../config/management-schema';
import type { ManagementStore } from '../config/management-store';
import type { Job, StateStore } from '../state/state-store';

const TAIL_BYTES = 64 * 1024;
/** Larger appends are sent in pieces of this size. */
const CHUNK_BYTES = 256 * 1024;

export interface EventDependencies {
    access: AccessControl;
    events: EventBus;
    service: BackupService;
    state: StateStore;
    store: ManagementStore;
    /** Comment lines keep proxies from closing idle streams (default 25 s). */
    heartbeatMs?: number;
    /** How often a followed log is checked for growth (default 500 ms). */
    logPollMs?: number;
}
interface Stream { send: (type: string, data: unknown) => void; close: () => void; readonly closed: boolean }

/** Starts a Server-Sent-Events response. Heartbeats also re-check the authentication (`valid`). */
function openStream (res: express.Response, heartbeatMs: number, valid: () => boolean, onClose: () => void): Stream {
    res.writeHead (200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    // Sends the headers now, so the client sees the stream as open.
    res.write (': connected\n\n');
    let closed = false;
    const heartbeat = setInterval (() => { if (valid ()) res.write (': heartbeat\n\n'); else stream.close (); }, heartbeatMs);
    const stream: Stream = {
        // JSON has no raw line breaks, so one `data:` line carries the whole event.
        send: (type, data) => { if (!closed) res.write ('event: ' + type + '\ndata: ' + JSON.stringify (data) + '\n\n'); },
        close: () => {
            if (closed) return;
            closed = true;
            clearInterval (heartbeat);
            onClose ();
            res.end ();
        },
        get closed () { return closed; }
    };
    res.once ('close', stream.close);
    return stream;
}
async function readRange (filename: string, start: number, end: number): Promise<Buffer> {
    const handle = await openLog (filename);
    if (!handle) throw Error ('Log disappeared');
    try {
        const buffer = Buffer.alloc (end - start);
        const { bytesRead } = await handle.read (buffer, 0, buffer.length, start);
        return buffer.subarray (0, bytesRead);
    } finally { await handle.close (); }
}
async function fileSize (filename: string): Promise<number | undefined> {
    const handle = await openLog (filename);
    if (!handle) return undefined;
    try { return (await handle.stat ()).size; }
    finally { await handle.close (); }
}

/** The log file of a job: `log/HANDLE.log` for restores, `log/backups/ID.log` for the others. */
export function jobLogFile (job: Job): string {
    return job.kind === 'restore' && job.handle !== undefined ? path.resolve ('log', job.handle + '.log') : path.resolve ('log/backups', job.id + '.log');
}

/**
 * `GET /events`: one stream of job, progress, schedule and configuration changes, each filtered and
 * shaped like the REST endpoint that shows it. `GET /jobs/:id/log/stream`: a job's log, the last 64 KiB
 * and then what is appended, until the job has finished.
 */
export function eventRoutes ({ access, events, service, state, store, heartbeatMs = 25000, logPollMs = 500 }: EventDependencies): express.Router {
    const router = express.Router ();
    // One presentation per job event, shared by all streams.
    const presented = new WeakMap<Job, JobView> ();
    const shape = (event: BusEvent, user: ManagedUser): [string, unknown] | undefined => {
        switch (event.type) {
        case 'job': {
            const { job } = event;
            if (!access.mayView (user, job)) return undefined;
            let view = presented.get (job);
            if (!view) { view = service.present (job); presented.set (job, view); }
            // Restore events also carry their `/api/status` row, for scripts.
            return ['job', job.kind === 'restore' ? { kind: 'restore', job: view, restore: statusEntry (job, access.mayOperate (user, job)) } : { kind: job.kind, job: view }];
        }
        case 'progress': return permits (user, access.sourceOf (event.target), 'browse') ? ['progress', { id: event.id, destinationId: event.target, progress: event.progress }] : undefined;
        case 'schedule': return ['schedule', { nextRuns: Object.fromEntries (Object.entries (event.nextRuns).filter (([id]) => permits (user, access.sourceOf (id), 'browse'))) }];
        case 'config': return ['config', { changes: event.changes.filter (change => user.admin ||
            (change.collection === 'sources' && permits (user, change.id, 'browse')) || (change.collection === 'users' && change.id === user.id)) }];
        case 'revoked': return undefined;
        }
    };
    router.get ('/events', (req, res) => {
        const userId = access.principal (req).id;
        const session = access.session (req);
        let unsubscribe = () => {};
        const stream = openStream (res, heartbeatMs, () => access.stillValid (req), () => { unsubscribe (); });
        unsubscribe = events.subscribe (event => {
            if (event.type === 'revoked') {
                if ((session !== undefined && event.session === session) || (event.user === userId && (session === undefined || session !== event.keep))) stream.close ();
                return;
            }
            // Permissions are those of now, not of when the stream opened; an expired session or a new password ends the stream.
            const user = store.user (userId);
            if (!user || !access.stillValid (req)) { stream.close (); return; }
            const message = shape (event, user);
            if (message) stream.send (...message);
        });
    });
    router.get ('/jobs/:id/log/stream', (req, res) => {
        const user = access.principal (req);
        const userId = user.id;
        const run = state.job (req.params.id);
        // Jobs the user may not see do not exist for them.
        if (!run || !access.mayView (user, run)) return res.status (404).json ({ error: 'Unknown job' });
        if (!access.mayOperate (user, run)) return res.status (403).json ({ error: 'Access denied' });
        const filename = jobLogFile (run);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stream = openStream (res, heartbeatMs, () => access.stillValid (req), () => { clearTimeout (timer); });
        const decoder = new StringDecoder ('utf8');
        let position: number | undefined;
        const poll = async (): Promise<void> => {
            if (stream.closed) return;
            // Checked before reading: a finished run has closed its log, so this read gets all of it.
            const job = state.job (run.id);
            const finished = !job || !activeJob (job);
            // Access is checked again before every piece: a downgraded user stops reading at once.
            const current = store.user (userId);
            if (!current || !access.stillValid (req) || !access.mayOperate (current, job ?? run)) { stream.close (); return; }
            const size = await fileSize (filename);
            if (position === undefined) {
                const start = Math.max (0, (size ?? 0) - TAIL_BYTES);
                const tail = size === undefined ? Buffer.alloc (0) : await readRange (filename, start, size);
                // Start at a character boundary.
                let skip = 0;
                while (start > 0 && skip < tail.length && ((tail[skip] ?? 0) & 0xc0) === 0x80) skip++;
                position = start + tail.length;
                stream.send ('output', { text: decoder.write (tail.subarray (skip)), truncated: start > 0, available: size !== undefined });
            } else if (size !== undefined && size > position) {
                const chunk = await readRange (filename, position, Math.min (size, position + CHUNK_BYTES));
                position += chunk.length;
                const text = decoder.write (chunk);
                if (text) stream.send ('append', { text });
            }
            if (size !== undefined && position < size) { timer = setTimeout (follow, 0); return; }
            if (finished) {
                const rest = decoder.end ();
                if (rest) stream.send ('append', { text: rest });
                stream.send ('end', { state: job?.state });
                stream.close ();
                return;
            }
            timer = setTimeout (follow, logPollMs);
        };
        const follow = () => {
            void poll ().catch ((error: unknown) => {
                console.error ('Log stream', error instanceof Error ? error.message : error);
                stream.close ();
            });
        };
        follow ();
        return undefined;
    });
    return router;
}
