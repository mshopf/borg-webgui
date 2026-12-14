import { closeSync, mkdirSync, openSync, promises as fs_p } from 'node:fs';
import type { Config } from '../types';
import type { Readable } from 'node:stream';
import { borg1 } from '../bot/borg';
import type { Borg } from '../bot/borg';
import cp from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { normalizeRepository } from '../backup/backup-repository';
import { DEFAULT_LOCK_WAIT_SECONDS } from '../backup/backup-engine';
import { BORG_TERMINATION_GRACE_MS, BackupLog, OutputTail, RedactingStream, sleep, terminate } from '../backup/backup-process';
import { describeHolders, externalLockHolder, isLockTimeout } from '../backup/repository-lock';
import type { RepositoryLocks } from '../backup/repository-lock';
import { permits } from '../config/management-schema';
import type { ManagedUser } from '../config/management-schema';
import { INTERRUPTED } from '../state/state-store';
import type { Job, JobState, RestoreParams, StateStore } from '../state/state-store';
import { restorePatterns } from './restore-patterns';
import { plainBelow, sanitizeRestore } from './restore-folder';
import { Downloads } from './download';
import type { DownloadOptions } from './download';

/** Snapshot taken when a restore is accepted, so later edits cannot redirect it; `root` is the restore folder of its destination. Never persisted. */
export interface RestoreContext { repository?: string; root: string; args: string[]; env: NodeJS.ProcessEnv }
export interface RestoreRequest {
    /** Destination ID. */
    backup: string;
    sourceId: string;
    archive: string;
    list: string[];
    /** Requesting account; part of the per-request restore folder name. */
    user: string;
    /** Restore directory of the backup; the request gets its own folder below it. */
    directory: string;
}
export type RestoreJob = Job & { kind: 'restore'; handle: string; requestedBy: string; params: RestoreParams };
export interface RestoreResult { error?: string; lines: number; target: string; lockTimeout?: boolean }
export type RestoreRunner = (job: RestoreJob, context: RestoreContext, lockWait: number, signal: AbortSignal) => Promise<RestoreResult>;

export interface RestoreQueueOptions {
    borg?: Borg;
    limits?: () => Pick<Config, 'max_restore_jobs' | 'restore_queue_timeout_ms' | 'restore_timeout_ms' | 'restore_kill_grace_ms' | 'max_job_log_bytes'>;
    lockWaitSeconds?: () => number;
    /** Delays before retrying after Borg reported a lock held outside this server. */
    retryDelaysMs?: readonly number[];
    /** Give up when the repository stays locked by another program for this long. */
    maxExternalWaitMs?: number;
    runner?: RestoreRunner;
    downloads?: DownloadOptions;
}
class QueueExpired extends Error {}
const DEFAULT_RETRY_DELAYS_MS = [60000, 120000, 300000, 600000];

export function restoreJob (job: Job | undefined): RestoreJob | undefined {
    if (job?.kind !== 'restore' || !job.handle || !job.requestedBy || !job.params) return undefined;
    return { ...job, kind: 'restore', handle: job.handle, requestedBy: job.requestedBy, params: job.params };
}
/**
 * Who may see a restore, read its log and cancel it: the requester, administrators, users with `restore`
 * on its source. A requester is only the account that existed then, not a later one of the same name.
 */
export function mayAccessRestore (user: ManagedUser, job: Job, sourceId: string | undefined): boolean {
    const requester = job.requestedBy === user.id && (user.createdAt === undefined || Date.parse (job.queuedAt) >= Date.parse (user.createdAt));
    return user.enabled && (user.admin || requester || permits (user, sourceId, 'restore'));
}
function queuedBehind (job: RestoreJob): string {
    return 'Queued until restore ' + job.handle + ' (' + job.requestedBy + ') has finished';
}
function now (): string { return new Date ().toISOString (); }
function redact (text: string, secret: string | undefined): string { return secret ? text.replaceAll (secret, '[redacted]') : text; }
/**
 * A handle no job has, whose log file is created now (exclusively): a handle of a pruned job may come
 * again, and its new requester must not read the old log.
 */
function newHandle (state: StateStore): string {
    mkdirSync ('log', { recursive: true });
    for (;;) {
        const handle = randomBytes (16).toString ('hex');
        if (state.jobByHandle (handle)) continue;
        try { closeSync (openSync (path.join ('log', handle + '.log'), 'wx', 0o600)); return handle; }
        catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
    }
}

/**
 * Restores run one at a time per repository ("lane") and in parallel across repositories. Before Borg
 * starts, a restore takes a shared lock on its repository, so it waits for a backup's create/prune in
 * this server instead of failing in Borg. Every state change is saved; the job says why it waits.
 */
export class RestoreQueue {
    /** Only the credential snapshot and the abort handle stay in memory. */
    private active = new Map<string, { context: RestoreContext; controller: AbortController }> ();
    private expirations = new Map<string, NodeJS.Timeout> ();
    private pending = new Map<string, string[]> ();
    private current = new Map<string, RestoreJob> ();
    private lanes = new Map<string, Promise<void>> ();
    private stopping = false;
    /** Selections sent as tar files; they are cancelled and stopped with the restores. */
    readonly downloads: Downloads;
    constructor (private state: StateStore, private locks: RepositoryLocks, private options: RestoreQueueOptions = {}) {
        this.downloads = new Downloads (state, locks, { borg: options.borg, ...options.downloads });
    }

    enqueue (request: RestoreRequest, context: RestoreContext): RestoreJob {
        if (this.stopping) throw Object.assign (Error ('The server is stopping'), { status: 503 });
        const limits = this.options.limits?.();
        if (this.active.size >= (limits?.max_restore_jobs ?? 100)) throw Object.assign (Error ('Restore queue is full'), { status: 429 });
        const handle = newHandle (this.state);
        const lane = context.repository ? normalizeRepository (context.repository) : '';
        const ahead = this.current.get (lane);
        const job: RestoreJob = { id: randomUUID (), kind: 'restore', target: request.backup, sourceId: request.sourceId, origin: 'manual', requestedBy: request.user,
            state: 'queued', queuedAt: now (), message: ahead ? queuedBehind (ahead) : 'queued', handle,
            params: { archive: request.archive, list: request.list, short: (request.list[0] ?? '').substring (0, 20) + '...',
                // Every request gets its own folder, so concurrent restores of one backup never mix.
                directory: path.join (request.directory, request.archive, request.user + '-' + handle) } };
        this.state.putJob (job);
        this.active.set (job.id, { context, controller: new AbortController () });
        this.pending.set (lane, [...this.pending.get (lane) ?? [], job.id]);
        const timer = setTimeout (() => {
            const ids = this.pending.get (lane);
            const index = ids?.indexOf (job.id) ?? -1;
            if (index >= 0) {
                ids?.splice (index, 1);
                this.active.delete (job.id);
                this.finish (job.id, 'error', 'Restore expired while waiting in the queue');
            } else this.active.get (job.id)?.controller.abort (new QueueExpired ('Restore expired while waiting for the repository'));
        }, limits?.restore_queue_timeout_ms ?? 7 * 86400000);
        this.expirations.set (job.id, timer.unref ());
        this.start (lane);
        return job;
    }
    /**
     * A queued restore leaves its lane at once, one waiting for its repository leaves the lock queue,
     * and a running `borg extract` is terminated (it ends as cancelled when Borg has exited). A download
     * ends its connection.
     */
    cancel (id: string): boolean {
        const entry = this.active.get (id);
        if (!entry) return this.downloads.cancel (id);
        for (const ids of this.pending.values ()) {
            const index = ids.indexOf (id);
            if (index < 0) continue;
            ids.splice (index, 1);
            this.active.delete (id);
            this.finish (id, 'cancelled', 'Cancelled before starting');
            return true;
        }
        entry.controller.abort ();
        return true;
    }
    /** Resolves when no restore is waiting or running (tests, shutdown). */
    async idle (): Promise<void> {
        while (this.lanes.size) await Promise.all (this.lanes.values ());
    }
    /** Ends every restore; they are recorded as interrupted. */
    async stop (): Promise<void> {
        this.stopping = true;
        const downloads = this.downloads.stop ();
        for (const ids of this.pending.values ()) for (const id of ids.splice (0)) {
            this.active.delete (id);
            this.finish (id, 'interrupted', INTERRUPTED.restore);
        }
        for (const { controller } of this.active.values ()) controller.abort ();
        await Promise.all ([this.idle (), downloads]);
    }

    private clearExpiration (id: string): void {
        clearTimeout (this.expirations.get (id));
        this.expirations.delete (id);
    }
    private finish (id: string, state: JobState, message: string): void {
        this.clearExpiration (id);
        this.state.updateJob (id, job => {
            job.state = state; job.message = message; job.finishedAt = now ();
            delete job.waitingSince; delete job.retryAt;
        });
    }
    private start (lane: string): void {
        if (this.lanes.has (lane)) return;
        const worker = (async () => {
            for (let id = this.pending.get (lane)?.shift (); id; id = this.pending.get (lane)?.shift ()) {
                const job = restoreJob (this.state.job (id));
                const entry = this.active.get (id);
                if (!job || !entry) continue;
                this.current.set (lane, job);
                for (const other of this.pending.get (lane) ?? []) this.state.updateJob (other, item => { item.message = queuedBehind (job); });
                console.log ('Starting restore process ' + job.handle);
                const outcome = await this.runOne (job, entry.context, entry.controller.signal)
                    .catch ((error: unknown) => ({ error: String (error), lines: 0, target: undefined }));
                const result = outcome.error === undefined ? outcome : { ...outcome, error: redact (outcome.error, entry.context.env.BORG_PASSPHRASE) };
                this.active.delete (id);
                // A cancellation that arrives after Borg completed does not undo the restore.
                if (result.error === undefined) this.finish (id, 'done', 'finished restoring ' + String (result.lines) + ' entries into ' + String (result.target));
                else if (!entry.controller.signal.aborted || entry.controller.signal.reason instanceof QueueExpired) this.finish (id, 'error', 'error ' + result.error);
                else if (this.stopping) this.finish (id, 'interrupted', INTERRUPTED.restore);
                else this.finish (id, 'cancelled', 'Cancelled');
                console.log ('Finished restore process ' + job.handle + ' - ' + JSON.stringify (result));
            }
        }) ().finally (() => {
            this.lanes.delete (lane);
            this.current.delete (lane);
            if (this.pending.get (lane)?.length) this.start (lane);
            else this.pending.delete (lane);
        });
        this.lanes.set (lane, worker);
        void worker.catch ((error: unknown) => { console.error (error); });
    }
    private update (id: string, fields: Partial<Pick<Job, 'state' | 'message' | 'waitingSince' | 'retryAt'>>): void {
        this.state.updateJob (id, job => { Object.assign (job, fields); });
    }
    private async runOne (job: RestoreJob, context: RestoreContext, signal: AbortSignal): Promise<RestoreResult> {
        const limits = this.options.limits?.();
        const runner: RestoreRunner = this.options.runner ?? ((job, context, wait, signal) =>
            extract (job, context, wait, signal, { borg: this.options.borg, killGraceMs: limits?.restore_kill_grace_ms, logBytes: limits?.max_job_log_bytes }));
        const delays = this.options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
        const deadline = Date.now () + (this.options.maxExternalWaitMs ?? 12 * 3600000);
        for (let retry = 0; ; retry++) {
            let waitingSince: string | undefined;
            const release = context.repository === undefined ? undefined :
                await this.locks.acquire (context.repository, 'shared', 'restore for ' + job.requestedBy + ' (' + job.handle + ')', { signal, onWait: holders => {
                    waitingSince ??= now ();
                    this.update (job.id, { state: 'waiting', waitingSince, message: 'Waiting for the repository; in use by ' + describeHolders (holders) });
                } });
            let result: RestoreResult;
            try {
                signal.throwIfAborted ();
                this.state.updateJob (job.id, item => {
                    item.state = 'running'; item.message = 'running'; item.startedAt ??= now ();
                    delete item.waitingSince; delete item.retryAt;
                });
                this.clearExpiration (job.id);
                const timeout = AbortSignal.timeout (limits?.restore_timeout_ms ?? 72 * 3600000);
                result = await runner (job, context, this.options.lockWaitSeconds?.() ?? DEFAULT_LOCK_WAIT_SECONDS, AbortSignal.any ([signal, timeout]));
                if (timeout.aborted) return { ...result, error: 'Borg extraction exceeded its configured timeout.' };
            } finally { release?.(); }
            if (!result.lockTimeout || signal.aborted) return result;
            const delay = delays[Math.min (retry, delays.length - 1)] ?? 60000;
            if (Date.now () + delay > deadline) return { ...result, error: 'the repository stayed locked by another program; ' + String (result.error) };
            const holder = context.repository ? await externalLockHolder (context.repository) : undefined;
            this.update (job.id, { state: 'waiting', waitingSince: now (), retryAt: new Date (Date.now () + delay).toISOString (),
                message: 'Waiting: the repository is locked by a program outside this server' + (holder ? ' (' + holder + ')' : '') });
            await sleep (delay, signal);
        }
    }
}

export interface ExtractOptions {
    borg?: Borg;
    /** Time between SIGTERM and SIGKILL after cancellation; Borg needs it to release its lock. */
    killGraceMs?: number;
    logBytes?: number;
}
export async function extract (q: RestoreJob, context: RestoreContext, lockWait = DEFAULT_LOCK_WAIT_SECONDS, signal = new AbortController ().signal, options: ExtractOptions = {}): Promise<RestoreResult> {
    signal.throwIfAborted ();
    await fs_p.mkdir ('log', { recursive: true });
    // Restore selections can be sensitive: keep the pattern file in a private directory.
    const workDirectory = await fs_p.mkdtemp (path.join (os.tmpdir (), 'borg-restore-'));
    const patternPath = path.join (workDirectory, 'borg-restore-' + q.handle + '.patterns');
    // Appends: a retried attempt (lock held outside this server) keeps the earlier output. Borg's
    // output passes the same passphrase redaction as backup logs.
    const log = new BackupLog ('log/' + q.handle + '.log', context.env.BORG_PASSPHRASE);
    let pat: fs_p.FileHandle | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    /** Checks the extracted files and opens the folder again; set once the folder is closed. */
    let release: (() => Promise<string | undefined>) | undefined;
    try {
        pat = await fs_p.open (patternPath, 'wx', 0o600);
        // Make log data human readable
        const qlog = { handle: q.handle, backup: q.target, archive: q.params.archive, user: q.requestedBy, short: q.params.short, list: q.params.list,
            tschedule: new Date (q.queuedAt).toLocaleString (), texecute: new Date (q.startedAt ?? Date.now ()).toLocaleString () };
        log.write (JSON.stringify (qlog, null, 4));
        log.write ('\n***********\n\n');

        const selection = restorePatterns (q.params.list);
        log.write (selection.log);
        await pat.writeFile (selection.patterns);
        await pat.close();
        pat = undefined;

        const cwd = q.params.directory;
        log.write (`\n***********\n\nrestore path: ${cwd}\n`);
        await fs_p.mkdir (context.root, { recursive: true });
        if (!(await plainBelow (context.root, cwd, { create: true }))) throw Error ('the restore folder is not a plain directory below ' + context.root);
        // Nobody else may enter the folder until what Borg extracted is checked.
        const mode = 0o777 & ~process.umask ();
        release = async () => {
            release = undefined;
            try {
                await sanitizeRestore (cwd, change => { log.write (change + '\n'); });
                await fs_p.chmod (cwd, mode);
                return undefined;
            } catch (error) {
                const problem = 'cannot check the restored files (the folder stays closed): ' + (error instanceof Error ? error.message : String (error));
                log.write (problem + '\n');
                return problem;
            }
        };

        const repo = context.repository;
        if (!repo) throw Error ('No Borg repository configured');
        const args = (options.borg ?? borg1).selectionArgs (repo, q.target, q.params.archive,
            ['extract', '--list', '--lock-wait', String (lockWait), ...context.args, '--patterns-from', patternPath]);
        log.write ('borg '+args.join(' ')+'\n');
        log.write ('\n***********\n\n');

        signal.throwIfAborted ();
        // Its own process group, so cancellation reaches every Borg process.
        const borg         = cp.spawn ('borg', args, {stdio: ['ignore', 'pipe', 'pipe'], cwd, env: context.env, detached: process.platform !== 'win32' });
        const borg_promise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }> ((resolve, reject) => {
            borg.once ('error', reject);
            borg.once ('close', (code, signal) => resolve ({ code, signal }));
        });
        abort = () => {
            terminate (borg);
            killTimer ??= setTimeout (() => { terminate (borg, 'SIGKILL'); }, options.killGraceMs ?? BORG_TERMINATION_GRACE_MS);
            killTimer.unref ();
        };
        signal.addEventListener ('abort', abort, { once: true });
        if (signal.aborted) abort ();

        // Count nonempty lines without buffering an unterminated line. Keep draining both
        // pipes after the shared output budget is spent, including the tail for lock diagnostics.
        const tail = new OutputTail ();
        let lines = 0, remaining = options.logBytes ?? 256 * 1024 * 1024;
        const write = async (text: string) => {
            if (remaining < 0 || !text) return;
            const bytes = Buffer.from (text);
            const part = bytes.subarray (0, remaining);
            remaining -= bytes.length;
            const truncated = remaining < 0;
            await new Promise<void> ((resolve, reject) => {
                log.stream.write (part, error => { if (error) reject (error); else resolve (); });
            });
            if (truncated) log.write ('\n[Borg output log limit reached; extraction continues.]\n');
        };
        const consume = async (input: Readable, stderr: boolean) => {
            // Keep each stream's partial UTF-8 characters and secrets together before multiplexing.
            const safe = new RedactingStream (context.env.BORG_PASSPHRASE);
            input.on ('error', error => safe.destroy (error));
            // A failed spawn closes the pipes without an end event.
            input.once ('close', () => { if (!safe.writableEnded) safe.end (); });
            input.pipe (safe).setEncoding ('utf8');
            let partial = '', content = false;
            for await (const text of safe as AsyncIterable<string>) {
                if (stderr) tail.push (Buffer.from (text));
                const parts = text.split (/[\r\n]/);
                const rest = parts.pop () ?? '';
                for (const part of parts) {
                    if (content || part) lines++;
                    content = false;
                }
                content ||= rest.length > 0;
                if (remaining < 0) continue;
                if (parts.length) {
                    await write (partial + parts.join ('\n') + '\n');
                    partial = '';
                }
                partial += rest;
                if (partial.length >= 65536) { await write (partial); partial = ''; }
            }
            if (content) { lines++; await write (partial + '\n'); }
        };
        const stdoutDone = consume (borg.stdout, false);
        const stderrDone = consume (borg.stderr, true);
        const [ { code, signal: exitSignal } ] = await Promise.all ([borg_promise, stdoutDone, stderrDone]).catch (async (error: unknown) => {
            terminate (borg, 'SIGKILL');
            borg.stdout.destroy ();
            borg.stderr.destroy ();
            await Promise.allSettled ([borg_promise, stdoutDone, stderrDone]);
            throw error;
        });

        log.write ('\n\n***********\n');
        log.write (`Exit code ${code}, signal ${exitSignal}, lines ${lines}\n`);
        if (signal.aborted) log.write ('Cancelled\n');
        // Also after a failure or a cancellation: a partial restore may contain such files, too.
        const problem = await release ();
        if (code !== 0 || exitSignal != null) {
            const lockTimeout = isLockTimeout (tail.text);
            // A retry gets a fresh leaf too. Never discard an extraction that wrote files.
            if (lockTimeout) await fs_p.rmdir (cwd);
            return { error: `Exit code ${code}, signal ${exitSignal}`, lines, target: cwd, lockTimeout };
        }
        if (problem !== undefined) return { error: problem, lines, target: cwd };
        return { lines, target: cwd };
    } finally {
        if (abort) signal.removeEventListener ('abort', abort);
        if (killTimer) clearTimeout (killTimer);
        await release?.();
        await pat?.close ();
        try { await log.close (); }
        finally { await fs_p.rm (workDirectory, { recursive: true, force: true }); }
    }
}
