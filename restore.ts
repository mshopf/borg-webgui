import fs from 'node:fs';
import { promises as fs_p } from 'node:fs';
import { promises as stream_p } from 'node:stream';
import cp from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import byline from 'byline';
import { normalizeRepository } from './backup-repository';
import { DEFAULT_LOCK_WAIT_SECONDS } from './backup-engine';
import { BORG_TERMINATION_GRACE_MS, sleep, terminate } from './backup-process';
import { describeHolders, externalLockHolder, isLockTimeout } from './repository-lock';
import type { RepositoryLocks } from './repository-lock';
import { permits } from './management-schema';
import type { ManagedUser } from './management-schema';
import type { Job, JobState, RestoreParams, StateStore } from './state-store';

/** Snapshot taken when a restore is accepted, so later edits cannot redirect it. Never persisted. */
export interface RestoreContext { repository?: string; args: string[]; env: NodeJS.ProcessEnv }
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
    lockWaitSeconds?: () => number;
    /** Delays before retrying after Borg reported a lock held outside this server. */
    retryDelaysMs?: readonly number[];
    /** Give up when the repository stays locked by another program for this long. */
    maxExternalWaitMs?: number;
    runner?: RestoreRunner;
}
const DEFAULT_RETRY_DELAYS_MS = [60000, 120000, 300000, 600000];

export function restoreJob (job: Job | undefined): RestoreJob | undefined {
    if (job?.kind !== 'restore' || !job.handle || !job.requestedBy || !job.params) return undefined;
    return { ...job, kind: 'restore', handle: job.handle, requestedBy: job.requestedBy, params: job.params };
}
/** Who may see a restore, read its log and cancel it: the requester, administrators, users with `restore` on its source. */
export function mayAccessRestore (user: ManagedUser, job: Job, sourceId: string | undefined): boolean {
    return user.enabled && (user.admin || job.requestedBy === user.id || permits (user, sourceId, 'restore'));
}
function queuedBehind (job: RestoreJob): string {
    return 'Queued until restore ' + job.handle + ' (' + job.requestedBy + ') has finished';
}
function now (): string { return new Date ().toISOString (); }

/**
 * Restores run one at a time per repository ("lane") and in parallel across repositories. Before Borg
 * starts, a restore takes a shared lock on its repository, so it waits for a backup's create/prune in
 * this server instead of failing in Borg. Every state change is saved; the job says why it waits.
 */
export class RestoreQueue {
    /** Only the credential snapshot and the abort handle stay in memory. */
    private active = new Map<string, { context: RestoreContext; controller: AbortController }> ();
    private pending = new Map<string, string[]> ();
    private current = new Map<string, RestoreJob> ();
    private lanes = new Map<string, Promise<void>> ();
    private stopping = false;
    constructor (private state: StateStore, private locks: RepositoryLocks, private options: RestoreQueueOptions = {}) {}

    enqueue (request: RestoreRequest, context: RestoreContext): RestoreJob {
        if (this.stopping) throw Object.assign (Error ('The server is stopping'), { status: 503 });
        let handle: string;
        do handle = randomBytes (4).toString ('hex'); while (this.state.jobByHandle (handle));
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
        this.start (lane);
        return job;
    }
    /**
     * A queued restore leaves its lane at once, one waiting for its repository leaves the lock queue,
     * and a running `borg extract` is terminated (it ends as cancelled when Borg has exited).
     */
    cancel (id: string): boolean {
        const entry = this.active.get (id);
        if (!entry) return false;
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
        for (const ids of this.pending.values ()) for (const id of ids.splice (0)) {
            this.active.delete (id);
            this.finish (id, 'interrupted', 'Server stopped before this restore finished');
        }
        for (const { controller } of this.active.values ()) controller.abort ();
        await this.idle ();
    }

    private finish (id: string, state: JobState, message: string): void {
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
                const result = await this.runOne (job, entry.context, entry.controller.signal)
                    .catch ((error: unknown) => ({ error: String (error), lines: 0, target: undefined }));
                this.active.delete (id);
                // A cancellation that arrives after Borg completed does not undo the restore.
                if (result.error === undefined) this.finish (id, 'done', 'finished restoring ' + String (result.lines) + ' entries into ' + String (result.target));
                else if (!entry.controller.signal.aborted) this.finish (id, 'error', 'error ' + result.error);
                else if (this.stopping) this.finish (id, 'interrupted', 'Server stopped before this restore finished');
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
        const runner = this.options.runner ?? extract;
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
                result = await runner (job, context, this.options.lockWaitSeconds?.() ?? DEFAULT_LOCK_WAIT_SECONDS, signal);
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
    /** Time between SIGTERM and SIGKILL after cancellation; Borg needs it to release its lock. */
    killGraceMs?: number;
}
export async function extract (q: RestoreJob, context: RestoreContext, lockWait = DEFAULT_LOCK_WAIT_SECONDS, signal = new AbortController ().signal, options: ExtractOptions = {}): Promise<RestoreResult> {
    signal.throwIfAborted ();
    await fs_p.mkdir ('log', { recursive: true });
    // Restore selections can be sensitive: keep the pattern file in a private directory.
    const workDirectory = await fs_p.mkdtemp (path.join (os.tmpdir (), 'borg-restore-'));
    const patternPath = path.join (workDirectory, 'borg-restore-' + q.handle + '.patterns');
    // Appends: a retried attempt (lock held outside this server) keeps the earlier output.
    const log = fs.createWriteStream ('log/'+q.handle+'.log', { flags: 'a', mode: 0o600 });
    // use absolute path for patterns, as borg runs in a directory somewhere else
    const logFinished = stream_p.finished (log);
    // Observe write errors immediately, including before Borg's pipelines exist.
    void logFinished.catch (() => {});
    let pat: fs_p.FileHandle | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
        pat = await fs_p.open (patternPath, 'wx', 0o600);
        // Make log data human readable
        const qlog = { handle: q.handle, backup: q.target, archive: q.params.archive, user: q.requestedBy, short: q.params.short, list: q.params.list,
            tschedule: new Date (q.queuedAt).toLocaleString (), texecute: new Date (q.startedAt ?? Date.now ()).toLocaleString () };
        log.write (JSON.stringify (qlog, null, 4));
        log.write ('\n***********\n\n');

        let lastpath = '';
        for (const e of q.params.list) {
            // get all paths elements
            let index = 0;
            for (; index >= 0 && index < e.length-1; index = e.indexOf ('/', index+1)) {
                if (lastpath.substring (0, index) !== e.substring (0, index)) {
                    break;      // found unwalked directory part
                }
            }
            // walk remaining directory parts
            for (; index >= 0 && index < e.length-1; index = e.indexOf ('/', index+1)) {
                log.write           ('dir  '+e.substring (0, index)+'\n');
                await pat.writeFile ('+pf:'+e.substring (0, index)+'\n');
            }
            if (index >= 0) {
                log.write           ('dir! '+e+'\n');
                await pat.writeFile ('+pf:'+e.substring (0, index)+'\n');
                await pat.writeFile ('+pp:'+e+'\n');
            } else {
                log.write           ('file '+e+'\n');
                await pat.writeFile ('+pf:'+e+'\n');
            }
            lastpath = e;
        }
        // don't extract ANYTHING we haven't specifically added to the pattern
        // that includes directories (so don't recurse here)
        await pat.writeFile ('!*\n');
        await pat.close();
        pat = undefined;

        const cwd = q.params.directory;
        log.write (`\n***********\n\nrestore path: ${cwd}\n`);
        await fs_p.mkdir (cwd, { recursive: true });

        const repo = context.repository;
        if (!repo) throw Error ('No Borg repository configured');
        const args = [ 'extract', '--list', '--lock-wait', String (lockWait),
                       ... context.args,
                       '--patterns-from', patternPath,
                        repo+'::'+q.target+'-'+q.params.archive];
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

        // pipe stdout and stderr of borg to log
        let lines = 0;
        const tail: string[] = [];
        const countit = (keepTail: boolean) => async function* (source: AsyncIterable<unknown>) {
            for await (const chunk of source) {
                lines++;
                if (typeof chunk !== 'string' && !Buffer.isBuffer (chunk)) throw Error ('Unexpected Borg output');
                const line = chunk.toString ();
                if (keepTail) { tail.push (line); if (tail.length > 20) tail.shift (); }
                yield line + '\n';
            }
        };
        const stdoutDone = stream_p.pipeline (borg.stdout, new byline.LineStream(), countit (false), log, { end: false });
        const stderrDone = stream_p.pipeline (borg.stderr, new byline.LineStream(), countit (true), log, { end: false });

        const [ { code, signal: exitSignal } ] = await Promise.all ( [ borg_promise, stdoutDone, stderrDone ] ).catch (async (error: unknown) => {
            terminate (borg);
            await Promise.allSettled ([borg_promise, stdoutDone, stderrDone]);
            throw error;
        });

        log.write ('\n\n***********\n');
        log.write (`Exit code ${code}, signal ${exitSignal}, lines ${lines}\n`);
        if (signal.aborted) log.write ('Cancelled\n');
        if (code !== 0 || exitSignal != null) {
            return { error: `Exit code ${code}, signal ${exitSignal}`, lines, target: cwd, lockTimeout: code === 2 && isLockTimeout (tail.join ('\n')) };
        }
        return { lines, target: cwd };
    } finally {
        if (abort) signal.removeEventListener ('abort', abort);
        if (killTimer) clearTimeout (killTimer);
        await pat?.close ();
        log.end ();
        try { await logFinished; }
        finally {
            log.destroy ();
            await fs_p.rm (workDirectory, { recursive: true, force: true });
        }
    }
}
