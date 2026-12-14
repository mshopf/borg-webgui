import { borg1 } from '../bot/borg';
import type { Borg } from '../bot/borg';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type express from 'express';
import { BORG_TERMINATION_GRACE_MS, BackupLog, OutputTail, credentialEnvironment, terminate } from '../backup/backup-process';
import { formatBytes } from '../backup/borg-log';
import { describeHolders, isLockTimeout } from '../backup/repository-lock';
import { restorePatterns } from './restore-patterns';
import type { DestinationPlan } from '../config/destinations';
import type { LockParty, RepositoryLocks } from '../backup/repository-lock';
import { INTERRUPTED } from '../state/state-store';
import type { Job, JobState, StateStore } from '../state/state-store';

/** A selection to send as a tar file; the plan carries the passphrase of now. `maxBytes`: `download_max_bytes`. */
export interface DownloadRequest { plan: DestinationPlan; archive: string; list: string[]; user: string; maxBytes?: number }
export interface DownloadOptions {
    borg?: Borg;
    /** How long a download waits for a busy repository (and Borg for a lock held elsewhere) before it is refused (default 30 s). */
    busyMs?: number;
    /** Time between SIGTERM and SIGKILL after cancellation. */
    killGraceMs?: number;
}
const BUSY_MS = 30000;
export const OVER_LIMIT = 'Over the download limit; request a restore';
/** What clients see of a failed download; Borg's own words are in the job log. */
const FAILED = 'Borg could not export the selection; see log';

function refused (message: string, status = 409): Error { return Object.assign (Error (message), { status }); }
interface Outcome { state: JobState; message: string; bytes: number; status?: number }
/** `borg export-tar` knows `--strip-components`, not the other extract arguments. */
export function exportArguments (extractArgs: readonly string[]): string[] {
    const result: string[] = [];
    for (let index = 0; index < extractArgs.length; index++) {
        const arg = extractArgs[index] ?? '';
        if (arg.startsWith ('--strip-components=')) result.push (arg);
        else if (arg === '--strip-components') result.push (arg, extractArgs[++index] ?? '0');
    }
    return result;
}

/** A download the browser may start once: what to send and to whom (and which session). */
export interface DownloadTicket { user: string; session?: string; destination: string; archive: string; list: string[]; estimatedBytes?: number }
const TICKET_MS = 60000;
const MAX_TICKETS = 1000;
/**
 * One-time tickets for downloads: the UI asks for one with its checks done (`POST`), then lets the
 * browser fetch and save the file itself (`GET`), instead of holding the whole tar in memory.
 */
export class DownloadTickets {
    private tickets = new Map<string, { ticket: DownloadTicket; expires: number }> ();
    constructor (private now: () => number = Date.now) {}

    issue (ticket: DownloadTicket): string {
        const now = this.now ();
        for (const [token, item] of this.tickets) if (item.expires <= now || this.tickets.size >= MAX_TICKETS) this.tickets.delete (token);
        const token = randomBytes (32).toString ('base64url');
        this.tickets.set (token, { ticket, expires: now + TICKET_MS });
        return token;
    }
    /** The ticket, once, if it is still valid for this user and session. */
    redeem (token: string, user: string, session: string | undefined): DownloadTicket | undefined {
        const entry = this.tickets.get (token);
        this.tickets.delete (token);
        if (!entry || entry.expires <= this.now () || entry.ticket.user !== user || entry.ticket.session !== session) return undefined;
        return entry.ticket;
    }
}

/**
 * Downloads of a selection as a tar file, streamed from `borg export-tar` while the request lasts. Each is
 * a `download` job with the bytes sent; it holds a shared lock on its repository, and is refused (`409`)
 * when the repository stays busy for 30 seconds, so that the user can request a restore instead.
 */
export class Downloads {
    private active = new Map<string, AbortController> ();
    constructor (private state: StateStore, private locks: RepositoryLocks, private options: DownloadOptions = {}) {}

    cancel (id: string): boolean {
        const controller = this.active.get (id);
        controller?.abort ();
        return controller !== undefined;
    }
    private running = new Set<Promise<void>> ();
    private stopping = false;
    /** Ends running downloads (as interrupted) and waits until their Borg processes ended and their jobs are recorded. */
    async stop (): Promise<void> {
        this.stopping = true;
        for (const controller of this.active.values ()) controller.abort ();
        await Promise.all (this.running);
    }

    /** Waits for a shared lock on the repository, at most 30 seconds (then `409` with the holders). */
    private async lock (location: string, owner: string, client: AbortSignal): Promise<() => void> {
        let holders: LockParty[] = [];
        try {
            return await this.locks.acquire (location, 'shared', owner,
                { signal: AbortSignal.any ([client, AbortSignal.timeout (this.options.busyMs ?? BUSY_MS)]), onWait: current => { holders = current; } });
        } catch (error) {
            if (!client.aborted && error instanceof Error && error.name === 'TimeoutError') throw refused ('The repository is in use by ' + describeHolders (holders) + '; request a restore instead');
            throw error;
        }
    }
    /** Refuses (`409`) when the repository stays busy, as a download would; the lock is not kept. */
    async available (request: Pick<DownloadRequest, 'plan' | 'archive' | 'user'>): Promise<void> {
        const release = await this.lock (request.plan.repository.location, 'download for ' + request.user + ' (' + request.archive + ')', new AbortController ().signal);
        release ();
    }

    async serve (res: express.Response, request: DownloadRequest): Promise<void> {
        const { plan, archive, list, user } = request;
        const client = new AbortController ();
        const closed = () => { if (!res.writableFinished) client.abort (); };
        res.on ('close', closed);
        let release: () => void;
        try {
            release = await this.lock (plan.repository.location, 'download for ' + user + ' (' + archive + ')', client.signal);
        } catch (error) {
            res.off ('close', closed);
            if (client.signal.aborted) return;
            throw error;
        }
        const now = new Date ().toISOString ();
        const job: Job = { id: randomUUID (), kind: 'download', target: plan.id, sourceId: plan.sourceId, sourceName: plan.sourceName, destinationName: plan.name,
            origin: 'manual', requestedBy: user, state: 'running', queuedAt: now, startedAt: now, message: 'Sending',
            details: { archive, paths: list.length, firstPath: list[0] ?? '', bytes: 0 } };
        const controller = new AbortController ();
        const finish = (state: JobState, message: string, bytes: number) => {
            this.state.updateJob (job.id, current => {
                Object.assign (current, { state, message, finishedAt: new Date ().toISOString () });
                current.details = { ...current.details, bytes };
            });
        };
        let done = () => {};
        const running = new Promise<void> (resolve => { done = () => { this.running.delete (running); resolve (); }; });
        this.running.add (running);
        // Everything after the lock is taken releases it again, also when the job cannot be recorded.
        try {
            this.active.set (job.id, controller);
            this.state.putJob (job);
            this.state.audit (user, 'restore.download', plan.id, { job: job.id, archive, paths: list.length, firstPath: list[0] });
            let outcome: Outcome;
            try {
                outcome = await this.send (res, job, request, controller.signal, client.signal);
            } catch (error) {
                // Refusals (a lock held elsewhere) explain themselves; everything else is in the log.
                const status = error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : undefined;
                finish ('error', status !== undefined && error instanceof Error ? error.message : FAILED, 0);
                if (res.headersSent) { res.destroy (); return; }
                throw status === undefined ? refused (FAILED, 500) : error;
            }
            finish (outcome.state, outcome.message, outcome.bytes);
            // Ended before the first byte (cancelled, over the limit): the request still needs its answer.
            if (!res.headersSent && !client.signal.aborted) throw refused (outcome.message, outcome.status ?? 409);
        } finally {
            release ();
            this.active.delete (job.id);
            res.off ('close', closed);
            done ();
        }
    }

    /** A download ended early: by the server's shutdown, the browser, or a user's cancellation. */
    private stopped (client: AbortSignal, bytes: number): Outcome {
        if (this.stopping) return { state: 'interrupted', message: INTERRUPTED.download, bytes };
        return { state: 'cancelled', message: client.aborted ? 'The download was interrupted' : 'Cancelled', bytes };
    }
    /**
     * Runs `borg export-tar`; its first bytes decide between an error response and the file. Only
     * `maxBytes` are sent: a larger tar stops Borg and breaks the connection.
     */
    private async send (res: express.Response, job: Job, request: DownloadRequest, cancel: AbortSignal, client: AbortSignal): Promise<Outcome> {
        const { plan, archive, list, maxBytes } = request;
        const directory = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-download-'));
        await fs.mkdir (path.resolve ('log/backups'), { recursive: true, mode: 0o700 });
        const log = new BackupLog (path.resolve ('log/backups', job.id + '.log'), plan.repository.credential?.passphrase);
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        const signal = AbortSignal.any ([cancel, client]);
        let abort = () => {};
        try {
            const patternFile = path.join (directory, 'patterns');
            const selection = restorePatterns (list);
            await fs.writeFile (patternFile, selection.patterns, { mode: 0o600, flag: 'wx' });
            const args = [...(this.options.borg ?? borg1).selectionArgs (plan.repository.location, plan.id, archive,
                ['export-tar', '--lock-wait', String (Math.ceil ((this.options.busyMs ?? BUSY_MS) / 1000)), ...exportArguments (plan.extractArgs),
                '--patterns-from', patternFile]), '-'];
            log.write (JSON.stringify ({ destination: plan.id, archive, user: request.user, action: 'download', paths: list.length }) + '\n' + selection.log + 'borg ' + args.join (' ') + '\n');
            signal.throwIfAborted ();
            const child = spawn ('borg', args, { env: credentialEnvironment (plan.repository.credential), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
            const exited = new Promise<number> ((resolve, reject) => {
                child.once ('error', reject);
                child.once ('close', (code, exitSignal) => { resolve (exitSignal ? 2 : code ?? 2); });
            });
            abort = () => {
                terminate (child);
                killTimer ??= setTimeout (() => { terminate (child, 'SIGKILL'); }, this.options.killGraceMs ?? BORG_TERMINATION_GRACE_MS);
                killTimer.unref ();
                // Output still arriving is dropped; a paused pipe would keep Borg from exiting.
                child.stdout.resume ();
            };
            signal.addEventListener ('abort', abort, { once: true });
            const stderr = new OutputTail ();
            child.stderr.on ('data', (chunk: Buffer) => { stderr.push (chunk); log.stream.write (chunk); });
            const first = await Promise.race ([new Promise<Buffer> (resolve => { child.stdout.once ('data', (chunk: Buffer) => { child.stdout.pause (); resolve (chunk); }); }),
                exited.then (() => undefined)]);
            if (first === undefined) {
                const code = await exited;
                log.write ('Exit code ' + String (code) + ' before any output\n');
                if (signal.aborted) return this.stopped (client, 0);
                if (isLockTimeout (stderr.text)) throw refused ('The repository is locked by a program outside this server; request a restore instead');
                throw Error (FAILED);
            }
            if (maxBytes !== undefined && first.length > maxBytes) {
                abort ();
                await exited;
                log.write (OVER_LIMIT + ' (' + String (maxBytes) + ' bytes)\n');
                return { state: 'error', message: OVER_LIMIT, bytes: 0, status: 413 };
            }
            res.status (200);
            res.setHeader ('Content-Type', 'application/x-tar');
            res.setHeader ('Content-Disposition', 'attachment; filename="' + plan.id + '-' + archive + '.tar"');
            res.setHeader ('Cache-Control', 'no-store');
            res.setHeader ('X-Content-Type-Options', 'nosniff');
            let bytes = first.length;
            let over = false;
            res.write (first);
            child.stdout.on ('data', (chunk: Buffer) => {
                if (over || signal.aborted) return;
                if (maxBytes !== undefined && bytes + chunk.length > maxBytes) { over = true; abort (); return; }
                bytes += chunk.length;
                if (!res.write (chunk)) { child.stdout.pause (); res.once ('drain', () => { child.stdout.resume (); }); }
            });
            child.stdout.resume ();
            const code = await exited;
            log.write ('Exit code ' + String (code) + ', ' + String (bytes) + ' bytes\n');
            // A tar that Borg did not finish must not look complete: the connection is closed instead.
            if (over) {
                log.write (OVER_LIMIT + ' (' + String (maxBytes) + ' bytes)\n');
                res.destroy ();
                return { state: 'error', message: OVER_LIMIT, bytes };
            }
            if (code !== 0 || signal.aborted) {
                res.destroy ();
                if (signal.aborted) return this.stopped (client, bytes);
                return { state: 'error', message: 'Borg failed after ' + formatBytes (bytes) + '; see log', bytes };
            }
            res.end ();
            return { state: 'done', message: 'Sent ' + formatBytes (bytes), bytes };
        } catch (error) {
            log.write ('Download failed: ' + (error instanceof Error ? error.message : String (error)) + '\n');
            throw error;
        } finally {
            signal.removeEventListener ('abort', abort);
            if (killTimer) clearTimeout (killTimer);
            await log.close ();
            await fs.rm (directory, { recursive: true, force: true });
        }
    }
}
