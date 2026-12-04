import path from 'node:path';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';
import { once } from 'node:events';
import type { BackupDefinition, BackupCredential } from './management-schema';
import { backupStatisticsSchema } from './state-store';
import type { BackupStatistics } from './state-store';
import type { BackupRun, ExecutionContext, StageName } from './backup-runtime';
import { BackupLog, BORG_TERMINATION_GRACE_MS, OutputTail, command, credentialEnvironment, privateRunDirectory, shellQuote, sleep, terminate } from './backup-process';
import { RepositoryLocks, describeHolders, externalLockHolder, isLockTimeout } from './repository-lock';
import { BorgLogFormatter } from './borg-log';
import type { LockMode } from './repository-lock';
import { effectiveExclusions } from './exclusion-templates';
import { treeFile, indexMatchesRepository, recordIndexRepository } from './backup-index';
export { treeFile } from './backup-index';

// This suffix works as both a Borg glob and a JavaScript regular expression.
const digit = '[0-9]';
const archiveSuffix = digit.repeat (4) + '-' + digit.repeat (2) + '-' + digit.repeat (2) + '-' + digit.repeat (6);

/** Seconds Borg itself waits for a lock held outside this server (our own jobs wait in RepositoryLocks). */
export const DEFAULT_LOCK_WAIT_SECONDS = 600;
export function createArguments (backup: BackupDefinition, archive: string, repository = backup.repository, repositories: readonly string[] = [], lockWait = DEFAULT_LOCK_WAIT_SECONDS): string[] {
    // --log-json: stderr becomes JSON lines (progress, warnings, msgid of errors); --json: statistics on stdout.
    return ['create', '--json', '--log-json', '--progress', '--show-rc', '--lock-wait', String (lockWait), '--compression', backup.compression,
        '--noatime', '--nobsdflags', '--numeric-ids', ...(backup.oneFileSystem ? ['--one-file-system'] : []),
        ...(backup.excludeCaches ? ['--exclude-caches'] : []),
        ...effectiveExclusions (backup, repositories).flatMap (pattern => ['--exclude', pattern]), '--', repository + '::' + archive, ...backup.sources];
}
export function pruneArguments (backup: BackupDefinition, lockWait = DEFAULT_LOCK_WAIT_SECONDS): string[] {
    return ['prune', '--list', '--show-rc', '--lock-wait', String (lockWait), '--glob-archives', backup.id + '-' + archiveSuffix,
        '--keep-daily', String (backup.retention.daily), '--keep-weekly', String (backup.retention.weekly),
        '--keep-monthly', String (backup.retention.monthly), '--keep-yearly', String (backup.retention.yearly), '--', backup.repository];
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

export function pullInvocation (backup: Extract<BackupDefinition, {mode: 'pull'}>, credential: BackupCredential | undefined, run: Pick<BackupRun, 'id'> & { archive: string }, localSocket: string, lockWait = DEFAULT_LOCK_WAIT_SECONDS): { args: string[]; input: string } {
    const remoteSocket = '/tmp/borg-webgui-' + run.id + '.sock';
    const rsh = 'sh -c ' + shellQuote ('exec socat STDIO UNIX-CONNECT:' + remoteSocket);
    const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'StreamLocalBindUnlink=yes',
        '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3', '-o', 'IPQoS=af11',
        '-p', String (backup.remote.port), ...(credential?.sshIdentityFile ? ['-i', credential.sshIdentityFile] : []),
        '-R', remoteSocket + ':' + localSocket, '--', backup.remote.user + '@' + backup.remote.host, 'sh -s'];
    // Deliver credentials and the quoted command via stdin, never process arguments.
    const input = ['set +x', 'set -eu', 'umask 077',
        'trap ' + shellQuote ('rm -f -- ' + shellQuote (remoteSocket)) + ' EXIT HUP INT TERM',
        'unset BORG_PASSCOMMAND BORG_PASSPHRASE_FD',
        'export LC_ALL=C',
        'export BORG_RSH=' + shellQuote (rsh),
        ...(credential?.passphrase !== undefined ? ['export BORG_PASSPHRASE=' + shellQuote (credential.passphrase)] : []),
        'borg ' + createArguments (backup, run.archive, 'ssh://borg@localhost' + backup.repository, [], lockWait).map (shellQuote).join (' '),
        ''].join ('\n');
    return { args, input };
}

function completeStatistics (stdout: Buffer[]): BackupStatistics | undefined {
    try {
        const result = JSON.parse (Buffer.concat (stdout).toString ()) as { archive?: { stats?: Record<string, unknown> } };
        const stats = result?.archive?.stats;
        if (!stats) return;
        const parsed = backupStatisticsSchema.safeParse ({
            originalBytes: stats.original_size, compressedBytes: stats.compressed_size,
            deduplicatedBytes: stats.deduplicated_size, files: stats.nfiles
        });
        if (parsed.success && Object.values (parsed.data).some (value => value !== undefined)) return parsed.data;
    } catch { /* Borg can exit without producing a JSON report. */ }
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
}
const DEFAULT_RETRY_DELAYS_MS = [60000, 120000, 300000, 600000];
function label (backup: BackupDefinition): string {
    return 'backup ' + (backup.sourceName ? backup.sourceName + ' to ' + backup.name : backup.name);
}
function time (milliseconds: number): string {
    return new Date (milliseconds).toISOString ();
}

export function createBackupExecutor (onIndexed: (backup: BackupDefinition) => Promise<void> = async () => {}, options: ExecutorOptions = {}) {
    const locks = options.locks ?? new RepositoryLocks ();
    const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    return async (backup: BackupDefinition, credential: BackupCredential | undefined, run: BackupRun & { archive: string }, signal: AbortSignal, context: ExecutionContext = {}) => {
        const lockWait = options.lockWaitSeconds?.() ?? DEFAULT_LOCK_WAIT_SECONDS;
        await fs.mkdir (path.resolve ('log/backups'), { recursive: true, mode: 0o700 });
        const log = new BackupLog (path.resolve ('log/backups', run.id + '.log'), credential?.passphrase);
        const env = credentialEnvironment (credential);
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
        }
        const stage = async (label: string, bin: string, args: string[], { name, input, onStdout, extraEnv, borgLog }: StageOptions = {}) => {
            signal.throwIfAborted ();
            log.write ('\n' + new Date ().toISOString () + ' ' + label + '\n');
            const stderr = new OutputTail ();
            const formatter = borgLog ? new BorgLogFormatter (text => { log.write (text); }, context.progress) : undefined;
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
         * Waits in this server's repository lock (reported to the UI as "waiting"), runs one stage, and
         * retries with a delay when Borg reports a lock held by another program. Scheduled runs stop
         * waiting when their next slot is due.
         */
        const withRepository = async (mode: LockMode, what: string, attempt: () => Promise<{ code: number; output: string; lockTimeout?: boolean }>): Promise<number> => {
            for (let retry = 0; ; retry++) {
                const waitSignal = context.waitUntil === undefined ? signal : AbortSignal.any ([signal, AbortSignal.timeout (Math.max (0, context.waitUntil - Date.now ()))]);
                let waited = false;
                let release: (() => void) | undefined;
                try {
                    release = await locks.acquire (backup.repository, mode, label (backup) + ' (' + what + ')', { signal: waitSignal, onWait: holders => {
                        waited = true;
                        const message = 'Waiting for the repository; in use by ' + describeHolders (holders);
                        log.write (new Date ().toISOString () + ' ' + message + '\n');
                        report ({ state: 'waiting', message, waitingSince: time (Date.now ()) });
                    } });
                } catch (error) {
                    if (!signal.aborted && waitSignal.aborted) throw new WaitExpired ('Skipped: the repository was still in use when the next scheduled run was due');
                    throw error;
                }
                try {
                    if (waited || retry > 0) report ({ state: 'running', message: 'Running: ' + what });
                    context.started?.();
                    const result = await attempt ();
                    // Borg exits 2 on a lock timeout; tree.js reports its failed `borg list` with 1. Plain-text output needs the text match.
                    if (result.code === 0 || !(result.lockTimeout || isLockTimeout (result.output))) return result.code;
                } finally { release?.(); }
                const delay = retryDelays[Math.min (retry, retryDelays.length - 1)] ?? 60000;
                if (context.waitUntil !== undefined && Date.now () + delay > context.waitUntil) {
                    throw new WaitExpired ('Skipped: the repository was locked by another program until the next scheduled run was due');
                }
                const holder = await externalLockHolder (backup.repository);
                const message = 'Waiting: the repository is locked by a program outside this server' + (holder ? ' (' + holder + ')' : '');
                const retryAt = time (Date.now () + delay);
                log.write (new Date ().toISOString () + ' ' + message + '; retrying at ' + retryAt + '\n');
                report ({ state: 'waiting', message, waitingSince: time (Date.now ()), retryAt });
                await sleep (delay, signal);
            }
        };
        try {
            log.write (JSON.stringify ({ backup: backup.id, archive: run.archive, action: run.action, mode: backup.mode }) + '\n');
            if (run.action === 'initialize') {
                if (backup.repository.startsWith ('/')) await fs.mkdir (path.dirname (backup.repository), { recursive: true, mode: 0o700 });
                // Encryption is always required for newly initialized repositories.
                if (!credential?.passphrase) throw Error ('Set a repository passphrase before initialization');
                return await withRepository ('exclusive', 'initialize repository', () => stage ('Initialize repository', 'borg', ['init', '--encryption', 'repokey-blake2', '--', backup.repository], { name: 'initialize' }));
            }
            const stdout: Buffer[] = [];
            let stdoutBytes = 0;
            const onStdout = (chunk: Buffer) => {
                stdoutBytes += chunk.length;
                if (stdoutBytes <= 1024 * 1024) stdout.push (chunk);
                else stdout.length = 0;
            };
            let createCode: number;
            if (backup.mode === 'pull') {
                // The local `borg serve` takes the repository lock, so wait before connecting to the source host.
                createCode = await withRepository ('exclusive', 'create archive', async () => {
                    stdout.length = 0; stdoutBytes = 0;
                    const directory = await privateRunDirectory (run.id);
                    try {
                        const socketPath = path.join (directory, 'repo.sock');
                        // AF_UNIX addresses have a small OS-specific size limit.
                        if (Buffer.byteLength (socketPath) > 100) throw Error ('Run directory path is too long for a Unix socket');
                        // Connecting lasts until the remote Borg opens the forwarded repository socket.
                        let connected = false;
                        const server = await serveRepository (socketPath, backup.repository, log.stream, () => {
                            if (connected) return;
                            connected = true;
                            mark ('connect', 0); mark ('create');
                        });
                        let code: number | null = null;
                        mark ('connect');
                        try {
                            const invocation = pullInvocation (backup, credential, run, socketPath, lockWait);
                            const result = await stage ('Remote Borg create', 'ssh', invocation.args, { input: invocation.input, onStdout, borgLog: true });
                            code = result.code;
                            return result;
                        } finally {
                            mark (connected ? 'create' : 'connect', code);
                            await server.close ();
                        }
                    } finally { await fs.rm (directory, { recursive: true, force: true }); }
                });
            } else {
                createCode = await withRepository ('exclusive', 'create archive', () => {
                    stdout.length = 0; stdoutBytes = 0;
                    return stage ('Borg create', 'borg', createArguments (backup, run.archive, backup.repository, context.repositories ?? [], lockWait), { name: 'create', onStdout, borgLog: true });
                });
            }
            if (createCode > 1) { log.write ('Create failed; skipping prune, compact, and indexing\n'); return createCode; }
            const statistics = completeStatistics (stdout);
            if (statistics) context.record?.(statistics);
            let result = createCode;
            if (backup.retention.enabled) result = Math.max (result, await withRepository ('exclusive', 'prune', () => stage ('Borg prune', 'borg', pruneArguments (backup, lockWait), { name: 'prune' })));
            if (backup.compact && result < 2) result = Math.max (result, await withRepository ('exclusive', 'compact', () => stage ('Borg compact', 'borg', ['compact', '--lock-wait', String (lockWait), '--', backup.repository], { name: 'compact' })));
            if (backup.index) {
                await fs.mkdir (path.dirname (treeFile (backup)), { recursive: true, mode: 0o700 });
                const filter = backup.id.replace (/[.*+?^${}()|[\]\\]/g, '\\$&');
                const reusable = await indexMatchesRepository (backup);
                const directory = reusable ? path.dirname (treeFile (backup)) : await fs.mkdtemp (path.join (path.dirname (treeFile (backup)), '.rebuild-'));
                const target = path.join (directory, path.basename (treeFile (backup)));
                try {
                    // `borg list` only needs a shared lock: restores of this repository may run meanwhile.
                    const code = await withRepository ('shared', 'refresh restore index', () => stage ('Tree index', process.execPath,
                        [path.resolve (__dirname, '../tree.js'), '-c', '-a', target, '/^' + filter + '-' + archiveSuffix + '$'],
                        { name: 'index', extraEnv: { BORG_WEBGUI_INDEX_REPO: backup.repository, BORG_WEBGUI_LOCK_WAIT: String (lockWait) } }));
                    result = Math.max (result, code);
                    if (code === 0) {
                        if (!reusable) await fs.rename (target, treeFile (backup));
                        await recordIndexRepository (backup); await onIndexed (backup);
                    }
                } finally { if (!reusable) await fs.rm (directory, { recursive: true, force: true }); }
            }
            return result;
        } catch (error) {
            log.write ('Operation failed: ' + (error instanceof Error ? error.message : 'unknown error') + '\n');
            throw error;
        } finally { await log.close (); }
    };
}
