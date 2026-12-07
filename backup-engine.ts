import path from 'node:path';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';
import { once } from 'node:events';
import { DEFAULT_RETENTION } from './management-schema';
import type { Hook } from './management-schema';
import type { DestinationPlan, RepositoryPlan } from './destinations';
import { indexFormatsOf } from './destinations';
import { removeRestoreFolders } from './restore-cleanup';
import type { CleanupPlan } from './restore-cleanup';
import { backupStatisticsSchema } from './state-store';
import type { BackupStatistics, IndexCost } from './state-store';
import type { ExecutionContext, RunRef, StageName } from './backup-runtime';
import { BackupLog, BORG_TERMINATION_GRACE_MS, OutputTail, command, credentialEnvironment, privateRunDirectory, shellQuote, sleep, terminate } from './backup-process';
import { RepositoryLocks, describeHolders, externalLockHolder, isLockTimeout } from './repository-lock';
import { BorgLogFormatter } from './borg-log';
import type { StageMarker } from './borg-log';
import type { LockMode } from './repository-lock';
import { effectiveExclusions } from './exclusion-templates';
import { treeFile, indexMatchesRepository, recordIndexRepository, forgetIndexRepository, sqliteFile } from './backup-index';
import { openTreeEntry } from './index/bot-reader';
import { SqliteReader } from './index/sqlite-reader';
import type { ResourceMetrics } from './index/types';
export { treeFile } from './backup-index';

// This suffix works as both a Borg glob and a JavaScript regular expression.
const digit = '[0-9]';
const archiveSuffix = digit.repeat (4) + '-' + digit.repeat (2) + '-' + digit.repeat (2) + '-' + digit.repeat (6);

/** Runs tree.js and writes its resource use to a file (shadow mode measures bOt with it). */
const METERED = path.resolve (__dirname, 'index/run-metered.js');
/** The restore-index CLI: converts and syncs the SQLite index in shadow mode. */
const INDEX_CLI = path.resolve (__dirname, 'index-cli.js');

/** Both index files can be read and have the same archive table. */
async function sameArchives (botFile: string, sqlite: string): Promise<boolean> {
    try {
        const entry = await openTreeEntry (botFile);
        let archives: (string | null)[];
        try { archives = entry.archives; } finally { await entry.db.close (); }
        const reader = SqliteReader.open (sqlite);
        try { return JSON.stringify (reader.archives ()) === JSON.stringify (archives); } finally { await reader.close (); }
    } catch { return false; }
}
/** Size of an index file plus its companions (SQLite: `-wal`); null when the file does not exist. */
async function indexSize (file: string, companions: readonly string[] = []): Promise<number | null> {
    let size: number;
    try {
        const stat = await fs.stat (file);
        if (!stat.isFile ()) return null;
        size = stat.size;
    } catch { return null; }
    for (const suffix of companions) {
        try { size += (await fs.stat (file + suffix)).size; } catch { /* none */ }
    }
    return size;
}
/** What the index CLI prints with `--metrics` (only the fields used here). */
interface IndexCliResult { added?: unknown; removed?: unknown; metrics?: { self?: Partial<ResourceMetrics> } }
function writtenBytes (usage: Partial<ResourceMetrics> | undefined): number | null {
    const bytes = usage?.writeBytes;
    return typeof bytes === 'number' && Number.isSafeInteger (bytes) && bytes >= 0 ? bytes : null;
}

/** Seconds Borg itself waits for a lock held outside this server (our own jobs wait in RepositoryLocks). */
export const DEFAULT_LOCK_WAIT_SECONDS = 600;
export function createArguments (plan: DestinationPlan, archive: string, repository = plan.repository.location, repositories: readonly string[] = [], lockWait = DEFAULT_LOCK_WAIT_SECONDS): string[] {
    // --log-json: stderr becomes JSON lines (progress, warnings, msgid of errors); --json: statistics on stdout.
    return ['create', '--json', '--log-json', '--progress', '--show-rc', '--lock-wait', String (lockWait), '--compression', plan.compression ?? 'lz4',
        '--noatime', '--nobsdflags', '--numeric-ids', ...(plan.oneFileSystem ? ['--one-file-system'] : []),
        ...(plan.excludeCaches ? ['--exclude-caches'] : []),
        ...effectiveExclusions (plan, repositories).flatMap (pattern => ['--exclude', pattern]), '--', repository + '::' + archive, ...plan.paths];
}
export function pruneArguments (plan: DestinationPlan, lockWait = DEFAULT_LOCK_WAIT_SECONDS): string[] {
    const retention = plan.retention ?? DEFAULT_RETENTION;
    return ['prune', '--list', '--show-rc', '--lock-wait', String (lockWait), '--glob-archives', plan.id + '-' + archiveSuffix,
        '--keep-daily', String (retention.daily), '--keep-weekly', String (retention.weekly),
        '--keep-monthly', String (retention.monthly), '--keep-yearly', String (retention.yearly), '--', plan.repository.location];
}
/** Each forwarded connection gets a constrained Borg server; the peer never gets shell access locally. */
export async function serveRepository (socketPath: string, repository: string, output: Writable, onConnection: () => void = () => {}): Promise<{ close: () => Promise<void> }> {
    const children = new Set<ChildProcess> ();
    const sockets = new Set<net.Socket> ();
    const server = net.createServer (socket => {
        onConnection ();
        sockets.add (socket); socket.once ('close', () => { sockets.delete (socket); });
        const child = spawn ('borg', ['serve', '--append-only', '--restrict-to-repository', repository], {
            stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', env: { ...process.env, SSH_ORIGINAL_COMMAND: '' }
        });
        children.add (child);
        child.on ('error', error => { output.write ('Borg serve failed: ' + error.message + '\n'); socket.destroy (); });
        child.once ('close', () => { children.delete (child); socket.destroy (); });
        socket.on ('error', () => { terminate (child); });
        socket.once ('close', () => { terminate (child); });
        child.stdin.on ('error', () => { socket.destroy (); });
        child.stdout.on ('error', () => { socket.destroy (); });
        socket.pipe (child.stdin); child.stdout.pipe (socket); child.stderr.pipe (output, { end: false });
    });
    server.listen (socketPath);
    try { await once (server, 'listening'); }
    catch (error) { server.close (); throw error; }
    await fs.chmod (socketPath, 0o600);
    // Observe later listener errors rather than taking down the web server.
    server.on ('error', error => { output.write ('Repository socket error: ' + error.message + '\n'); });
    return { close: async () => {
        const closed = new Promise<void> ((resolve, reject) => { server.close (error => { if (error) reject (error); else resolve (); }); });
        for (const socket of sockets) socket.destroy ();
        const waits = [...children].map (child => once (child, 'close').catch (() => {}));
        for (const child of children) terminate (child);
        // `borg serve` holds the repository lock for the remote client: give it time to release it.
        const force = setTimeout (() => { for (const child of children) terminate (child, 'SIGKILL'); }, BORG_TERMINATION_GRACE_MS); force.unref ();
        try { await Promise.all ([closed, ...waits]); }
        finally { clearTimeout (force); await fs.rm (socketPath, { force: true }); }
    } };
}

/** Variables every hook gets; hooks never see repository secrets. */
function hookVariables (plan: DestinationPlan, archive: string): Record<string, string> {
    return { BORG_WEBGUI_SOURCE: plan.sourceId, BORG_WEBGUI_DESTINATION: plan.id, BORG_WEBGUI_ARCHIVE: archive };
}
/** GNU and BSD `timeout` exit with 124 when the time limit ended the command, 137 when it had to be killed. */
const TIMEOUT_EXITS = [124, 137];

/**
 * The SSH identity comes from the source's credential, the passphrase from the repository's. Hooks run in
 * the same remote shell, before and after `borg create`, with `timeout` and without the passphrase; their
 * stdin is /dev/null (it carries this script) and their output goes to stderr. Stage markers on stderr
 * tell the server when each starts and ends.
 */
export function pullInvocation (plan: DestinationPlan, run: { id: string; archive: string }, localSocket: string, lockWait = DEFAULT_LOCK_WAIT_SECONDS, minuteMs = 60000): { args: string[]; input: string } {
    if (plan.origin.type !== 'ssh-pull') throw Error ('Not a pull source: ' + plan.sourceId);
    const remote = plan.origin;
    const identity = plan.originCredential?.sshIdentityFile;
    const passphrase = plan.repository.credential?.passphrase;
    const remoteSocket = '/tmp/borg-webgui-' + run.id + '.sock';
    const rsh = 'sh -c ' + shellQuote ('exec socat STDIO UNIX-CONNECT:' + remoteSocket);
    const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'StreamLocalBindUnlink=yes',
        '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-o', 'IPQoS=af11',
        '-p', String (remote.port), ...(identity ? ['-i', identity] : []),
        '-R', remoteSocket + ':' + localSocket, '--', remote.user + '@' + remote.host, 'sh -s'];
    const { before, after } = plan.hooks;
    const hook = (which: 'before' | 'after', value: Hook, variables: string) => 'rc=0; BORG_WEBGUI_HOOK=' + which + variables + ' timeout -k 10 ' +
        String (value.timeoutMinutes * minuteMs / 1000) + ' sh -c ' + shellQuote (value.command) + ' </dev/null 1>&2 || rc=$?';
    const create = 'borg ' + createArguments (plan, run.archive, 'ssh://borg@localhost' + plan.repository.location, [], lockWait).map (shellQuote).join (' ');
    // Deliver credentials and the quoted command via stdin, never process arguments.
    const input = ['set +x', 'set -eu', 'umask 077',
        'trap ' + shellQuote ('rm -f -- ' + shellQuote (remoteSocket)) + ' EXIT HUP INT TERM',
        'unset BORG_PASSCOMMAND BORG_PASSPHRASE_FD BORG_PASSPHRASE',
        'export LC_ALL=C',
        ...(before || after ? [
            'export ' + Object.entries (hookVariables (plan, run.archive)).map (([key, value]) => key + '=' + shellQuote (value)).join (' '),
            'mark () { printf \'\\n{"type":"borg_webgui_stage","run":"%s","name":"%s","event":"%s","exitCode":%s}\\n\' ' + shellQuote (run.id) + ' "$1" "$2" "${3:-null}" >&2; }'] : []),
        ...(before ? ['mark before-hook start', hook ('before', before, ''), 'mark before-hook end "$rc"', '[ "$rc" -eq 0 ] || exit "$rc"'] : []),
        'export BORG_RSH=' + shellQuote (rsh),
        ...(passphrase !== undefined ? ['export BORG_PASSPHRASE=' + shellQuote (passphrase)] : []),
        ...(after ? ['created=0', create + ' || created=$?', 'unset BORG_PASSPHRASE', 'mark after-hook start "$created"',
            hook ('after', after, ' BORG_WEBGUI_CREATE_EXIT="$created"'), 'mark after-hook end "$rc"', 'exit "$created"'] : [create]),
        ''].join ('\n');
    return { args, input };
}

export function checkArguments (location: string, verifyData: boolean, lockWait = DEFAULT_LOCK_WAIT_SECONDS): string[] {
    return ['check', '--info', '--show-rc', '--lock-wait', String (lockWait), ...(verifyData ? ['--verify-data'] : []), '--', location];
}
export function compactArguments (location: string, lockWait = DEFAULT_LOCK_WAIT_SECONDS): string[] {
    return ['compact', '--lock-wait', String (lockWait), '--', location];
}

interface CreateReport { statistics?: BackupStatistics; repositoryId?: string; repositoryBytes?: number }
/** Statistics, the repository ID and the repository's deduplicated size from the JSON report of `borg create --json`. */
function createReport (stdout: Buffer[]): CreateReport {
    try {
        const result = JSON.parse (Buffer.concat (stdout).toString ()) as { archive?: { stats?: Record<string, unknown> }; repository?: { id?: unknown };
            cache?: { stats?: { unique_csize?: unknown } } };
        const report: CreateReport = {};
        if (typeof result?.repository?.id === 'string' && /^[0-9a-f]{64}$/.test (result.repository.id)) report.repositoryId = result.repository.id;
        const unique = result?.cache?.stats?.unique_csize;
        if (typeof unique === 'number' && Number.isSafeInteger (unique) && unique >= 0) report.repositoryBytes = unique;
        const stats = result?.archive?.stats;
        if (!stats) return report;
        const parsed = backupStatisticsSchema.safeParse ({
            originalBytes: stats.original_size, compressedBytes: stats.compressed_size,
            deduplicatedBytes: stats.deduplicated_size, files: stats.nfiles
        });
        if (parsed.success && Object.values (parsed.data).some (value => value !== undefined)) report.statistics = parsed.data;
        return report;
    } catch { return {}; /* Borg can exit without producing a JSON report. */ }
}

/** Thrown when a scheduled run is still waiting for its repository when its next slot is due. */
export class WaitExpired extends Error {
    constructor (message: string) { super (message); this.name = 'WaitExpired'; }
}
export interface ExecutorOptions {
    /** Shared with restores and index refreshes; a private instance only coordinates this executor. */
    locks?: RepositoryLocks;
    lockWaitSeconds?: () => number;
    /** Delays before retrying after Borg reported a lock held outside this server. */
    retryDelaysMs?: readonly number[];
    /** Length of a minute of a hook's time limit; tests shorten it. */
    minuteMs?: number;
}
/** How a hook ended. */
interface HookResult { code: number; timedOut: boolean }
function hookProblem (which: 'before' | 'after', result: HookResult, hook: Hook): string {
    const limit = String (hook.timeoutMinutes) + (hook.timeoutMinutes === 1 ? ' minute' : ' minutes');
    return which + ' hook ' + (result.timedOut ? 'timed out after ' + limit : 'failed with exit code ' + String (result.code));
}
const DEFAULT_RETRY_DELAYS_MS = [60000, 120000, 300000, 600000];
/** Timers hold at most 2^31-1 ms (24.8 days); a monthly schedule's next slot is further away. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/**
 * Aborts at `until` (epoch milliseconds), however far away; `clear` stops its timer. A deadline that has
 * passed aborts on the next turn of the event loop, so a lock that is free right now is still taken.
 */
export function deadlineSignal (until: number): { signal: AbortSignal; clear: () => void } {
    const controller = new AbortController ();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
        const left = until - Date.now ();
        timer = left <= 0 ? setTimeout (() => { controller.abort (new DOMException ('The deadline passed', 'TimeoutError')); }, 0)
            : setTimeout (arm, Math.min (left, MAX_TIMER_MS));
    };
    arm ();
    return { signal: controller.signal, clear: () => { clearTimeout (timer); } };
}
/** What a job does: back up or index a destination, initialize, check or compact a repository, or remove old restore folders of a source. */
export type ExecutionPlan = { kind: 'backup'; destination: DestinationPlan } | { kind: 'index'; destination: DestinationPlan }
    | { kind: 'initialize'; repository: RepositoryPlan } | { kind: 'compact'; repository: RepositoryPlan }
    | { kind: 'check'; repository: RepositoryPlan; verifyData: boolean } | CleanupPlan;
/** The repository a job works on; a cleanup has none. */
export function planRepository (plan: ExecutionPlan): RepositoryPlan | undefined {
    return 'destination' in plan ? plan.destination.repository : 'repository' in plan ? plan.repository : undefined;
}
function label (plan: Exclude<ExecutionPlan, CleanupPlan>): string {
    if ('destination' in plan) return plan.kind + ' ' + plan.destination.sourceName + ' to ' + plan.destination.name;
    return plan.kind + ' ' + plan.repository.name;
}
export function repositoryMismatch (location: string, reported: string, expected: string): string {
    return 'The repository at ' + location + ' is not the one this definition was created for: Borg reports ID ' + reported.slice (0, 12) +
        '…, recorded was ' + expected.slice (0, 12) + '…. Prune and indexing were skipped. If the repository was replaced on purpose, clear its Borg ID in the repository settings.';
}
function time (milliseconds: number): string {
    return new Date (milliseconds).toISOString ();
}

export function createBackupExecutor (onIndexed: (plan: DestinationPlan) => Promise<void> = async () => {}, options: ExecutorOptions = {}) {
    const locks = options.locks ?? new RepositoryLocks ();
    const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    const minuteMs = options.minuteMs ?? 60000;
    return async (plan: ExecutionPlan, run: RunRef, signal: AbortSignal, context: ExecutionContext = {}): Promise<number> => {
        if (plan.kind === 'cleanup') return removeRestoreFolders (plan, path.resolve ('log/backups', run.id + '.log'), signal, (folder, outcome) => { context.cleaned?.(folder, outcome); });
        const configuredLockWait = options.lockWaitSeconds?.() ?? DEFAULT_LOCK_WAIT_SECONDS;
        /** A scheduled run gives up at its next slot, but only before it writes anything: prune and index always follow a create. */
        let waitUntil = context.waitUntil;
        /** Borg's own wait for a lock held outside this server ends at the deadline, too. */
        const borgLockWait = () => waitUntil === undefined ? configuredLockWait
            : Math.max (1, Math.min (configuredLockWait, Math.floor ((waitUntil - Date.now ()) / 1000)));
        const repository = 'destination' in plan ? plan.destination.repository : plan.repository;
        await fs.mkdir (path.resolve ('log/backups'), { recursive: true, mode: 0o700 });
        const log = new BackupLog (path.resolve ('log/backups', run.id + '.log'), repository.credential?.passphrase);
        const env = credentialEnvironment (repository.credential);
        const report = context.report ?? (() => {});
        const mark = (name: StageName, exitCode?: number | null) => {
            context.stage?.(exitCode === undefined ? { name, at: time (Date.now ()) } : { name, at: time (Date.now ()), finished: true, ...exitCode === null ? {} : { exitCode } });
        };
        interface StageOptions {
            /** Recorded as a stage of the job; pull mode records its connect and create stages itself. */
            name?: StageName;
            input?: string;
            onStdout?: (chunk: Buffer) => void;
            extraEnv?: NodeJS.ProcessEnv;
            /** Stderr is Borg's --log-json output: write it readably and report progress. */
            borgLog?: boolean;
            /** Stage markers of the remote script (pull mode). */
            onMarker?: (marker: StageMarker) => void;
        }
        const stage = async (label: string, bin: string, args: string[], { name, input, onStdout, extraEnv, borgLog, onMarker }: StageOptions = {}) => {
            signal.throwIfAborted ();
            log.write ('\n' + new Date ().toISOString () + ' ' + label + '\n');
            const stderr = new OutputTail ();
            const formatter = borgLog ? new BorgLogFormatter (text => { log.write (text); }, context.progress, undefined,
                onMarker && { run: run.id, handle: onMarker }) : undefined;
            if (name) mark (name);
            let code: number | null = null;
            try {
                code = await command (bin, args, log.stream, { env: { ...env, ...extraEnv }, signal, input, onStdout, killGraceMs: BORG_TERMINATION_GRACE_MS,
                    onStderr: chunk => { stderr.push (chunk); formatter?.push (chunk); }, pipeStderr: !formatter });
            } finally {
                formatter?.end ();
                if (name) mark (name, code);
            }
            log.write (label + ' exit code: ' + code + '\n');
            return { code, output: stderr.text, lockTimeout: formatter?.lockTimeout ?? false };
        };
        /**
         * A hook on this server: `sh -c` in a private directory, without repository secrets, output in the log.
         * The after hook also runs when the job was cancelled, as it undoes what the before hook did.
         */
        const runHook = async (which: 'before' | 'after', hook: Hook, env: NodeJS.ProcessEnv, cwd: string): Promise<HookResult> => {
            const name = which === 'before' ? 'before-hook' : 'after-hook';
            const title = which === 'before' ? 'Before hook' : 'After hook';
            log.write ('\n' + new Date ().toISOString () + ' ' + title + ' (time limit ' + String (hook.timeoutMinutes) + ' minutes)\n');
            const limit = AbortSignal.timeout (hook.timeoutMinutes * minuteMs);
            mark (name);
            let code: number | null = null;
            try {
                code = await command ('sh', ['-c', hook.command], log.stream, { env: { ...env, BORG_WEBGUI_HOOK: which }, cwd, input: '',
                    signal: which === 'before' ? AbortSignal.any ([signal, limit]) : limit });
            } finally { mark (name, code); }
            log.write (title + (limit.aborted ? ' timed out' : ' exit code: ' + String (code)) + '\n');
            return { code, timedOut: limit.aborted };
        };
        /** The result of the after hook of the latest attempt to create the archive. */
        let afterHook: HookResult | undefined;
        const withLocalHooks = async (destination: DestinationPlan, archive: string, create: () => Promise<{ code: number; output: string; lockTimeout: boolean }>) => {
            const { before, after } = destination.hooks;
            afterHook = undefined;
            if (!before && !after) return create ();
            const directory = await privateRunDirectory (run.id);
            try {
                const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', ...hookVariables (destination, archive) };
                for (const key of ['BORG_PASSPHRASE', 'BORG_PASSCOMMAND', 'BORG_PASSPHRASE_FD']) delete env[key];
                if (before) {
                    const result = await runHook ('before', before, env, directory);
                    if (result.code !== 0) throw Error ('The ' + hookProblem ('before', result, before) + '; nothing was backed up');
                }
                let created: number | undefined;
                try {
                    const result = await create ();
                    created = result.code;
                    return result;
                } finally {
                    if (after) afterHook = await runHook ('after', after, { ...env, BORG_WEBGUI_CREATE_EXIT: String (created ?? 2) }, directory);
                }
            } finally { await fs.rm (directory, { recursive: true, force: true }); }
        };
        /**
         * Waits in this server's repository lock (reported to the UI as "waiting"), runs one stage, and
         * retries with a delay when Borg reports a lock held by another program. Scheduled runs stop
         * waiting when their next slot is due.
         */
        const withRepository = async (mode: LockMode, what: string, attempt: () => Promise<{ code: number; output: string; lockTimeout?: boolean }>): Promise<number> => {
            for (let retry = 0; ; retry++) {
                const deadline = waitUntil === undefined ? undefined : deadlineSignal (waitUntil);
                const waitSignal = deadline ? AbortSignal.any ([signal, deadline.signal]) : signal;
                let waited = false;
                let release: (() => void) | undefined;
                try {
                    release = await locks.acquire (repository.location, mode, label (plan) + ' (' + what + ')', { signal: waitSignal, onWait: holders => {
                        waited = true;
                        const message = 'Waiting for the repository; in use by ' + describeHolders (holders);
                        log.write (new Date ().toISOString () + ' ' + message + '\n');
                        report ({ state: 'waiting', message, waitingSince: time (Date.now ()) });
                    } });
                } catch (error) {
                    if (!signal.aborted && waitSignal.aborted) throw new WaitExpired ('Skipped: the repository was still in use when the next scheduled run was due');
                    throw error;
                } finally { deadline?.clear (); }
                try {
                    if (waited || retry > 0) report ({ state: 'running', message: 'Running: ' + what });
                    context.started?.();
                    const result = await attempt ();
                    // Borg exits 2 on a lock timeout; tree.js reports its failed `borg list` with 1. Plain-text output needs the text match.
                    if (result.code === 0 || !(result.lockTimeout || isLockTimeout (result.output))) return result.code;
                } finally { release?.(); }
                const delay = retryDelays[Math.min (retry, retryDelays.length - 1)] ?? 60000;
                if (waitUntil !== undefined && Date.now () + delay > waitUntil) {
                    throw new WaitExpired ('Skipped: the repository was locked by another program until the next scheduled run was due');
                }
                const holder = await externalLockHolder (repository.location);
                const message = 'Waiting: the repository is locked by a program outside this server' + (holder ? ' (' + holder + ')' : '');
                const retryAt = time (Date.now () + delay);
                log.write (new Date ().toISOString () + ' ' + message + '; retrying at ' + retryAt + '\n');
                report ({ state: 'waiting', message, waitingSince: time (Date.now ()), retryAt });
                await sleep (delay, signal);
            }
        };
        /** Runs the index CLI with `--metrics` inside the current stage of the log; returns its exit code, result and wall time. */
        const indexCli = async (label: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
            const chunks: Buffer[] = [];
            let bytes = 0;
            const start = performance.now ();
            const outcome = await stage (label, process.execPath, [INDEX_CLI, ...args, '--metrics'], { extraEnv, onStdout: chunk => {
                bytes += chunk.length;
                if (bytes <= 1024 * 1024) chunks.push (chunk);
            } });
            const ms = performance.now () - start;
            let result: IndexCliResult | undefined;
            try { if (outcome.code === 0) result = JSON.parse (Buffer.concat (chunks).toString ('utf8')) as IndexCliResult; } catch { /* checked by the caller */ }
            return { code: outcome.code, result, ms };
        };
        /**
         * Shadow mode, after bOt was refreshed: the SQLite index follows it. From the same archive table
         * (`inStep`) it is synced with the repository like tree.js does (one transaction per archive);
         * otherwise (new, foreign, unreadable, or behind after a failure) it is converted from the fresh bOt
         * file, which yields exactly bOt's state. Failures are logged and recorded as a warning stage; they
         * never change the result of the run.
         */
        const refreshSqlite = async (destination: DestinationPlan, botFile: string, match: string, inStep: boolean): Promise<void> => {
            const file = sqliteFile (destination);
            const cost: IndexCost = { ms: 0, writeBytes: null, fileSize: null };
            let temporary: string | undefined;
            let exitCode = 0;
            mark ('index-sqlite');
            try {
                if (!inStep || !await indexMatchesRepository (destination, file)) {
                    // Unbound first: nobody opens the old file while the new one is built next to it.
                    await forgetIndexRepository (file);
                    temporary = await fs.mkdtemp (path.join (path.dirname (file), '.rebuild-sqlite-'));
                    const target = path.join (temporary, path.basename (file));
                    const converted = await indexCli ('Convert restore index to SQLite', ['convert', '--from-index', botFile, '--index', target]);
                    cost.ms = Math.round (converted.ms);
                    if (converted.code !== 0) throw Error ('converting the bOt file failed with exit code ' + String (converted.code));
                    cost.writeBytes = writtenBytes (converted.result?.metrics?.self);
                    for (const suffix of ['', '-wal', '-shm']) await fs.rm (file + suffix, { force: true });
                    await fs.rename (target, file);
                    cost.converted = true;
                } else {
                    let synced: Awaited<ReturnType<typeof indexCli>> | undefined;
                    // `borg list` only needs a shared lock, as for bOt.
                    const code = await withRepository ('shared', 'refresh SQLite index', async () => {
                        synced = await indexCli ('SQLite index', ['sync', '--format', 'sqlite', '--index', file, '--match', match, '--lock-wait', String (borgLockWait ())],
                            { BORG_WEBGUI_INDEX_REPO: repository.location });
                        // A shadow index does not wait for an outside lock once more.
                        return { code: synced.code, output: '', lockTimeout: false };
                    });
                    cost.ms = Math.round (synced?.ms ?? 0);
                    if (code !== 0) throw Error ('the SQLite sync failed with exit code ' + String (code));
                    const result = synced?.result;
                    cost.writeBytes = writtenBytes (result?.metrics?.self);
                    if (Array.isArray (result?.added)) cost.added = result.added.length;
                    if (Array.isArray (result?.removed)) cost.removed = result.removed.length;
                }
                await recordIndexRepository (destination, file);
            } catch (error) {
                exitCode = 1;
                cost.error = error instanceof Error ? error.message : 'unknown error';
                log.write ('Warning: the SQLite restore index (shadow mode) was not updated: ' + cost.error + '\n');
            } finally {
                if (temporary) await fs.rm (temporary, { recursive: true, force: true });
                mark ('index-sqlite', exitCode);
            }
            cost.fileSize = await indexSize (file, ['-wal']);
            context.indexCost?.('sqlite', cost);
        };
        /**
         * Rebuilds or extends the restore index from `borg list`; a repository change starts a new index file.
         * With the SQLite index in shadow mode, tree.js runs metered and the SQLite index follows bOt.
         */
        const refreshIndex = async (destination: DestinationPlan): Promise<number> => {
            const file = treeFile (destination);
            await fs.mkdir (path.dirname (file), { recursive: true, mode: 0o700 });
            const filter = destination.id.replace (/[.*+?^${}()|[\]\\]/g, '\\$&');
            const match = '^' + filter + '-' + archiveSuffix + '$';
            const reusable = await indexMatchesRepository (destination);
            const shadow = indexFormatsOf (destination).includes ('sqlite');
            // Read before tree.js changes bOt: may the SQLite index follow incrementally?
            const inStep = shadow && reusable && await sameArchives (file, sqliteFile (destination));
            const directory = reusable ? path.dirname (file) : await fs.mkdtemp (path.join (path.dirname (file), '.rebuild-'));
            const target = path.join (directory, path.basename (file));
            const metrics = shadow ? await privateRunDirectory (run.id) : undefined;
            const tree = [path.resolve (__dirname, '../tree.js'), '-c', '-a', target, '/' + match];
            let code: number;
            try {
                let ms = 0;
                // `borg list` only needs a shared lock: restores of this repository may run meanwhile.
                code = await withRepository ('shared', 'refresh restore index', async () => {
                    const start = performance.now ();
                    try {
                        return await stage ('Tree index', process.execPath, metrics ? [METERED, path.join (metrics, 'tree.json'), ...tree] : tree,
                            { name: 'index', extraEnv: { BORG_WEBGUI_INDEX_REPO: repository.location, BORG_WEBGUI_LOCK_WAIT: String (borgLockWait ()) } });
                    } finally { ms = performance.now () - start; }
                });
                if (code === 0) {
                    if (!reusable) await fs.rename (target, file);
                    await recordIndexRepository (destination); await onIndexed (destination);
                }
                if (metrics) {
                    let usage: Partial<ResourceMetrics> | undefined;
                    try { usage = JSON.parse (await fs.readFile (path.join (metrics, 'tree.json'), 'utf8')) as Partial<ResourceMetrics>; } catch { /* killed */ }
                    context.indexCost?.('bot', { ms: Math.round (ms), writeBytes: writtenBytes (usage), fileSize: await indexSize (file),
                        ...code === 0 ? {} : { error: 'tree.js failed with exit code ' + String (code) } });
                }
            } finally {
                if (!reusable) await fs.rm (directory, { recursive: true, force: true });
                if (metrics) await fs.rm (metrics, { recursive: true, force: true });
            }
            if (code === 0 && shadow) {
                // bOt is current: a timeout during the shadow index only stops that.
                context.optional?.();
                await refreshSqlite (destination, file, match, inStep);
                await onIndexed (destination);
            }
            return code;
        };
        try {
            if (plan.kind === 'initialize') {
                log.write (JSON.stringify ({ repository: plan.repository.id, action: 'initialize' }) + '\n');
                if (repository.location.startsWith ('/')) await fs.mkdir (path.dirname (repository.location), { recursive: true, mode: 0o700 });
                // Encryption is always required for newly initialized repositories.
                if (!repository.credential?.passphrase) throw Error ('Set a repository passphrase before initialization');
                return await withRepository ('exclusive', 'initialize repository', () => stage ('Initialize repository', 'borg', ['init', '--encryption', 'repokey-blake2', '--', repository.location], { name: 'initialize' }));
            }
            if (plan.kind === 'check') {
                log.write (JSON.stringify ({ repository: plan.repository.id, action: 'check', verifyData: plan.verifyData }) + '\n');
                return await withRepository ('exclusive', 'check', () => stage ('Borg check', 'borg', checkArguments (repository.location, plan.verifyData, borgLockWait ()), { name: 'check' }));
            }
            if (plan.kind === 'compact') {
                log.write (JSON.stringify ({ repository: plan.repository.id, action: 'compact' }) + '\n');
                return await withRepository ('exclusive', 'compact', () => stage ('Borg compact', 'borg', compactArguments (repository.location, borgLockWait ()), { name: 'compact' }));
            }
            const destination = plan.destination;
            log.write (JSON.stringify ({ destination: destination.id, archive: run.archive, action: plan.kind, origin: destination.origin.type }) + '\n');
            // tree.js exits 1 for any failure: for an index job that is an error, not a Borg warning.
            if (plan.kind === 'index') return await refreshIndex (destination) === 0 ? 0 : 2;
            const archive = run.archive;
            if (archive === undefined) throw Error ('A backup needs an archive name');
            const stdout: Buffer[] = [];
            let stdoutBytes = 0;
            const onStdout = (chunk: Buffer) => {
                stdoutBytes += chunk.length;
                if (stdoutBytes <= 1024 * 1024) stdout.push (chunk);
                else stdout.length = 0;
            };
            let createCode: number;
            if (destination.origin.type === 'ssh-pull') {
                const host = destination.origin.host;
                // The local `borg serve` takes the repository lock, so wait before connecting to the source host.
                createCode = await withRepository ('exclusive', 'create archive', async () => {
                    stdout.length = 0; stdoutBytes = 0; afterHook = undefined;
                    const directory = await privateRunDirectory (run.id);
                    try {
                        const socketPath = path.join (directory, 'repo.sock');
                        // AF_UNIX addresses have a small OS-specific size limit.
                        if (Buffer.byteLength (socketPath) > 100) throw Error ('Run directory path is too long for a Unix socket');
                        // Connecting lasts until the remote script starts a hook or its Borg opens the forwarded repository socket.
                        let current: StageName | undefined = 'connect';
                        const enter = (name: StageName, previousExit: number | null) => {
                            if (current) mark (current, previousExit);
                            current = name; mark (name);
                        };
                        let before: HookResult | undefined;
                        let connected = false;
                        const server = await serveRepository (socketPath, repository.location, log.stream, () => {
                            connected = true;
                            if (current === 'connect') enter ('create', 0);
                            else if (current === undefined) { current = 'create'; mark ('create'); }
                        });
                        const onMarker = (marker: StageMarker) => {
                            // The after hook starts when Borg ended: its marker carries Borg's exit code.
                            if (marker.event === 'start') { enter (marker.name, marker.name === 'after-hook' ? marker.exitCode : 0); return; }
                            if (current === marker.name) { mark (marker.name, marker.exitCode); current = undefined; }
                            const result = { code: marker.exitCode ?? 2, timedOut: TIMEOUT_EXITS.includes (marker.exitCode ?? 0) };
                            if (marker.name === 'before-hook') before = result; else afterHook = result;
                        };
                        let code: number | null = null;
                        mark ('connect');
                        try {
                            const invocation = pullInvocation (destination, { id: run.id, archive }, socketPath, borgLockWait (), minuteMs);
                            const result = await stage ('Remote Borg create', 'ssh', invocation.args, { input: invocation.input, onStdout, borgLog: true, onMarker });
                            code = result.code;
                            const hook = destination.hooks.before;
                            if (before && before.code !== 0 && hook) throw Error ('The ' + hookProblem ('before', before, hook) + '; nothing was backed up');
                            // Without its Borg reaching the repository, exit code 1 is no Borg warning: nothing was backed up.
                            if (!connected && result.code !== 0) {
                                throw Error ((hook ? 'The before hook or the connection to ' : 'The connection to ') + host +
                                    ' failed (exit code ' + String (result.code) + '); nothing was backed up');
                            }
                            return result;
                        } finally {
                            if (current) mark (current, code);
                            await server.close ();
                        }
                    } finally { await fs.rm (directory, { recursive: true, force: true }); }
                });
            } else {
                createCode = await withRepository ('exclusive', 'create archive', () => withLocalHooks (destination, archive, () => {
                    stdout.length = 0; stdoutBytes = 0;
                    return stage ('Borg create', 'borg', createArguments (destination, archive, repository.location, context.repositories ?? [], borgLockWait ()), { name: 'create', onStdout, borgLog: true });
                }));
            }
            // A failed after hook may have left a snapshot or mount behind: the run ends with a warning.
            const after = destination.hooks.after;
            if (afterHook && afterHook.code !== 0 && after) {
                const problem = hookProblem ('after', afterHook, after);
                log.write ('Warning: the ' + problem + '\n');
                if (createCode <= 1) context.note?.('Backup operation finished, but the ' + problem);
                createCode = Math.max (createCode, 1);
            }
            waitUntil = undefined;
            if (createCode > 1) { log.write ('Create failed; skipping prune, compact, and indexing\n'); return createCode; }
            const { statistics, repositoryId, repositoryBytes } = createReport (stdout);
            if (repositoryId === undefined && repository.borgId !== undefined) {
                const problem = 'Borg did not report the repository ID, so prune, compaction and indexing were skipped';
                log.write ('Warning: ' + problem + '\n');
                context.note?.('Backup operation finished, but ' + problem);
                if (statistics) context.record?.(statistics);
                return Math.max (createCode, 1);
            }
            // Pruning a different repository with this prefix could delete another installation's archives.
            if (repositoryId !== undefined && repository.borgId !== undefined && repositoryId !== repository.borgId) {
                throw Error (repositoryMismatch (repository.location, repositoryId, repository.borgId));
            }
            if (repositoryId !== undefined && repository.borgId === undefined) context.recordBorgId?.(repositoryId);
            if (statistics) context.record?.(statistics);
            if (repositoryBytes !== undefined) context.recordSize?.(repositoryBytes);
            let result = createCode;
            if (destination.retention?.enabled !== false) result = Math.max (result, await withRepository ('exclusive', 'prune', () => stage ('Borg prune', 'borg', pruneArguments (destination, borgLockWait ()), { name: 'prune' })));
            if (repository.compact && result < 2) result = Math.max (result, await withRepository ('exclusive', 'compact', () => stage ('Borg compact', 'borg', compactArguments (repository.location, borgLockWait ()), { name: 'compact' })));
            if (destination.index) result = Math.max (result, await refreshIndex (destination));
            return result;
        } catch (error) {
            log.write ('Operation failed: ' + (error instanceof Error ? error.message : 'unknown error') + '\n');
            throw error;
        } finally { await log.close (); }
    };
}
