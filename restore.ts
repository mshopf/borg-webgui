import fs from 'node:fs';
import { promises as fs_p } from 'node:fs';
import { promises as stream_p } from 'node:stream';
import cp from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import byline from 'byline';
import { normalizeRepository } from './backup-repository';
import { DEFAULT_LOCK_WAIT_SECONDS } from './backup-engine';
import { describeHolders, externalLockHolder, isLockTimeout } from './repository-lock';
import type { RepositoryLocks } from './repository-lock';
import type { RestoreJob, StatusEntry } from './types';

/** Snapshot taken when a restore is accepted, so later edits cannot redirect it. Never serialized. */
export interface RestoreContext { repository?: string; directory: string; args: string[]; env: NodeJS.ProcessEnv }
export interface RestoreResult { error?: string; lines: number; target: string; lockTimeout?: boolean }
export type RestoreRunner = (job: RestoreJob, context: RestoreContext, lockWait: number) => Promise<RestoreResult>;

export interface RestoreQueueOptions {
    lockWaitSeconds?: () => number;
    /** Delays before retrying after Borg reported a lock held outside this server. */
    retryDelaysMs?: readonly number[];
    /** Give up when the repository stays locked by another program for this long. */
    maxExternalWaitMs?: number;
    runner?: RestoreRunner;
    onSettled?: () => void;
}
const DEFAULT_RETRY_DELAYS_MS = [60000, 120000, 300000, 600000];

/**
 * Restores run one at a time per repository ("lane") and in parallel across repositories. Before Borg
 * starts, a restore takes a shared lock on its repository, so it waits for a backup's create/prune in
 * this server instead of failing in Borg. The status entry says why it waits.
 */
export class RestoreQueue {
    private contexts = new WeakMap<RestoreJob, RestoreContext> ();
    private lanes = new Map<string, Promise<void>> ();
    /** The job each lane works on, including while it waits for its repository. */
    private current = new Map<string, RestoreJob> ();
    constructor (private jobs: (StatusEntry | RestoreJob)[], private locks: RepositoryLocks, private options: RestoreQueueOptions = {}) {}

    enqueue (job: RestoreJob, context: RestoreContext): void {
        this.contexts.set (job, context);
        const lane = this.laneOf (job);
        const ahead = this.current.get (lane);
        if (ahead) job.info = 'Queued until restore ' + ahead.handle + ' (' + ahead.user + ') has finished';
        this.jobs.push (job);
        this.start (lane);
    }
    /** Resolves when no restore is waiting or running (tests, shutdown). */
    async idle (): Promise<void> {
        while (this.lanes.size) await Promise.all (this.lanes.values ());
    }
    private laneOf (job: RestoreJob): string {
        const repository = this.contexts.get (job)?.repository;
        return repository ? normalizeRepository (repository) : '';
    }
    private next (lane: string): RestoreJob | undefined {
        return this.jobs.find ((item): item is RestoreJob => 'backup' in item && item.state === 'wait' && !item.texecute && this.laneOf (item) === lane);
    }
    private start (lane: string): void {
        if (this.lanes.has (lane)) return;
        const worker = (async () => {
            // Look for the next waiting job each time: the status list may change while Borg runs.
            for (let job = this.next (lane); job; job = this.next (lane)) {
                this.current.set (lane, job);
                for (const other of this.jobs) {
                    if (other !== job && 'backup' in other && other.state === 'wait' && !other.texecute && this.laneOf (other) === lane) {
                        other.info = 'Queued until restore ' + job.handle + ' (' + job.user + ') has finished';
                    }
                }
                console.log ('Starting restore process ' + job.handle);
                const result = await this.runOne (job).catch ((error: unknown) => ({ error: String (error), lines: 0, target: undefined }));
                this.contexts.delete (job);
                job.twait = null; job.tretry = null;
                if (result.error !== undefined) {
                    job.state = 'err';
                    job.info = 'error ' + result.error;
                } else {
                    job.state = 'done';
                    job.info = 'finished restoring ' + String (result.lines) + ' entries into ' + String (result.target);
                }
                job.tfinish = Date.now ();
                console.log ('Finished restore process ' + job.handle + ' - ' + JSON.stringify (result));
            }
        }) ().finally (() => {
            this.lanes.delete (lane);
            this.current.delete (lane);
            this.options.onSettled?.();
            if (this.next (lane)) this.start (lane);
        });
        this.lanes.set (lane, worker);
        void worker.catch ((error: unknown) => { console.error (error); });
    }
    private async runOne (job: RestoreJob): Promise<RestoreResult> {
        const context = this.contexts.get (job);
        if (!context) throw Error ('Restore context is missing');
        const runner = this.options.runner ?? extract;
        const delays = this.options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
        const deadline = Date.now () + (this.options.maxExternalWaitMs ?? 12 * 3600000);
        for (let retry = 0; ; retry++) {
            const release = context.repository === undefined ? undefined :
                await this.locks.acquire (context.repository, 'shared', 'restore for ' + job.user + ' (' + job.handle + ')', { onWait: holders => {
                    job.twait ??= Date.now ();
                    job.info = 'Waiting for the repository; in use by ' + describeHolders (holders);
                } });
            let result: RestoreResult;
            try {
                job.state = 'run';
                job.info = 'running';
                job.twait = null; job.tretry = null;
                job.texecute ??= Date.now ();
                result = await runner (job, context, this.options.lockWaitSeconds?.() ?? DEFAULT_LOCK_WAIT_SECONDS);
            } finally { release?.(); }
            if (!result.lockTimeout) return result;
            const delay = delays[Math.min (retry, delays.length - 1)] ?? 60000;
            if (Date.now () + delay > deadline) return { ...result, error: 'the repository stayed locked by another program; ' + String (result.error) };
            const holder = context.repository ? await externalLockHolder (context.repository) : undefined;
            job.state = 'wait';
            job.twait = Date.now ();
            job.tretry = Date.now () + delay;
            job.info = 'Waiting: the repository is locked by a program outside this server' + (holder ? ' (' + holder + ')' : '');
            await new Promise (resolve => { setTimeout (resolve, delay); });
        }
    }
}

export async function extract (q: RestoreJob, context: RestoreContext, lockWait = DEFAULT_LOCK_WAIT_SECONDS): Promise<RestoreResult> {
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
    try {
        pat = await fs_p.open (patternPath, 'wx', 0o600);
        // Make log data human readable
        const qlog = { ... q, texecute: new Date (q.texecute ?? Date.now ()) .toLocaleString(), tschedule: new Date (q.tschedule) .toLocaleString() };
        log.write (JSON.stringify (qlog, null, 4));
        log.write ('\n***********\n\n');

        let lastpath = '';
        for (const e of q.list) {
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

        // Every request gets its own folder, so concurrent restores of one backup never mix.
        const cwd = path.join (context.directory, q.archive, q.user + '-' + q.handle);
        log.write (`\n***********\n\nrestore path: ${cwd}\n`);
        await fs_p.mkdir (cwd, { recursive: true });

        const repo = context.repository;
        if (!repo) throw Error ('No Borg repository configured');
        const args = [ 'extract', '--list', '--lock-wait', String (lockWait),
                       ... context.args,
                       '--patterns-from', patternPath,
                        repo+'::'+q.backup+'-'+q.archive];
        log.write ('borg '+args.join(' ')+'\n');
        log.write ('\n***********\n\n');

        const borg         = cp.spawn ('borg', args, {stdio: ['ignore', 'pipe', 'pipe'], cwd, env: context.env });
        const borg_promise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }> ((resolve, reject) => {
            borg.once ('error', reject);
            borg.once ('close', (code, signal) => resolve ({ code, signal }));
        });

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

        const [ { code, signal } ] = await Promise.all ( [ borg_promise, stdoutDone, stderrDone ] ).catch (async (error: unknown) => {
            borg.kill ();
            await Promise.allSettled ([borg_promise, stdoutDone, stderrDone]);
            throw error;
        });

        log.write ('\n\n***********\n');
        log.write (`Exit code ${code}, signal ${signal}, lines ${lines}\n`);
        if (code !== 0 || signal != null) {
            return { error: `Exit code ${code}, signal ${signal}`, lines, target: cwd, lockTimeout: code === 2 && isLockTimeout (tail.join ('\n')) };
        }
        return { lines, target: cwd };
    } finally {
        await pat?.close ();
        log.end ();
        try { await logFinished; }
        finally {
            log.destroy ();
            await fs_p.rm (workDirectory, { recursive: true, force: true });
        }
    }
}
