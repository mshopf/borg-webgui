import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import { finished } from 'node:stream/promises';
import { Transform } from 'node:stream';
import type { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import os from 'node:os';
import type { CredentialPlan } from '../config/destinations';

export function shellQuote (value: string): string { return "'" + value.replaceAll ("'", "'\\''") + "'"; }
export function credentialEnvironment (credential?: CredentialPlan): NodeJS.ProcessEnv {
    // Lets Borg remove locks left by dead processes of this host (it never breaks another host's locks).
    const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', BORG_HOSTNAME_IS_UNIQUE: 'yes' };
    if (credential?.passphrase !== undefined) { env.BORG_PASSPHRASE = credential.passphrase; delete env.BORG_PASSCOMMAND; delete env.BORG_PASSPHRASE_FD; }
    if (credential?.sshIdentityFile) env.BORG_RSH = 'ssh -o BatchMode=yes -o IPQoS=af11 -i ' + shellQuote (credential.sshIdentityFile);
    return env;
}
/** Redact complete secrets even when stdout/stderr split them across chunks. */
export class RedactingStream extends Transform {
    private carry = '';
    private decoder = new StringDecoder ('utf8');
    constructor (private secret?: string) { super (); }
    override _transform (chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        this.carry += this.decoder.write (chunk);
        this.emitSafe (false); callback ();
    }
    override _flush (callback: (error?: Error | null) => void): void {
        this.carry += this.decoder.end (); this.emitSafe (true); callback ();
    }
    private emitSafe (final: boolean): void {
        // Keep a possible prefix of the secret until the next chunk arrives.
        let safe = final ? this.carry.length : Math.max (0, this.carry.length - (this.secret?.length ?? 1) + 1);
        if (this.secret) {
            let match = this.carry.indexOf (this.secret);
            while (match >= 0 && match < safe) {
                this.push (this.carry.slice (0, match)); this.push ('[redacted]');
                this.carry = this.carry.slice (match + this.secret.length);
                safe = final ? this.carry.length : Math.max (0, this.carry.length - this.secret.length + 1);
                match = this.carry.indexOf (this.secret);
            }
        }
        if (safe > 0 && safe < this.carry.length &&
            this.carry.charCodeAt (safe - 1) >= 0xd800 && this.carry.charCodeAt (safe - 1) <= 0xdbff &&
            this.carry.charCodeAt (safe) >= 0xdc00 && this.carry.charCodeAt (safe) <= 0xdfff) safe--;
        this.push (this.carry.slice (0, safe)); this.carry = this.carry.slice (safe);
    }
}
export class BackupLog {
    readonly stream: RedactingStream;
    private done: Promise<void>;
    private output;
    constructor (filename: string, secret?: string) {
        this.output = createWriteStream (filename, { flags: 'a', mode: 0o600 });
        this.stream = new RedactingStream (secret);
        this.stream.pipe (this.output);
        this.stream.on ('error', error => this.output.destroy (error));
        this.output.on ('error', error => this.stream.destroy (error));
        this.done = Promise.all ([finished (this.stream), finished (this.output)]).then (() => {});
        void this.done.catch (() => {});
    }
    write (message: string): void { this.stream.write (message); }
    async close (): Promise<void> { this.stream.end (); await this.done; }
}
export function terminate (child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
    try {
        // The group can outlive its leader while descendants retain output pipes.
        if (process.platform !== 'win32' && child.pid) process.kill (-child.pid, signal);
        else if (child.exitCode === null && child.signalCode === null) child.kill (signal);
    } catch (error) { if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error; }
}
/** Borg needs time after SIGTERM to write a checkpoint and release its repository lock. */
export const BORG_TERMINATION_GRACE_MS = 60000;
export interface CommandOptions {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    signal: AbortSignal;
    input?: string;
    onStdout?: (chunk: Buffer) => void;
    onStderr?: (chunk: Buffer) => void;
    /** Copy stderr to `output` (default); false when `onStderr` writes it itself. */
    pipeStderr?: boolean;
    /** Time between SIGTERM and SIGKILL after cancellation (default 5 s). */
    killGraceMs?: number;
}
/** Keeps the last few KiB of a stream, e.g. to recognize Borg's lock timeout message. */
export class OutputTail {
    private chunks: Buffer[] = [];
    private size = 0;
    constructor (private limit = 8192) {}
    readonly push = (chunk: Buffer): void => {
        this.chunks.push (chunk); this.size += chunk.length;
        while (this.size - (this.chunks[0]?.length ?? 0) >= this.limit) this.size -= this.chunks.shift ()?.length ?? 0;
    };
    get text (): string { return Buffer.concat (this.chunks).toString ('utf8'); }
}
export async function command (bin: string, args: string[], output: Writable, options: CommandOptions): Promise<number> {
    options.signal.throwIfAborted ();
    if (output.destroyed) throw output.errored ?? Error ('Backup log is closed');
    const child = spawn (bin, args, { env: options.env, cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let outputFailure: Error | undefined;
    const abort = () => {
        terminate (child);
        if (killTimer) return;
        killTimer = setTimeout (() => { terminate (child, 'SIGKILL'); }, options.killGraceMs ?? 5000); killTimer.unref ();
    };
    const failedOutput = (error: Error) => { outputFailure = error; abort (); };
    output.once ('error', failedOutput);
    options.signal.addEventListener ('abort', abort, { once: true });
    if (options.signal.aborted) abort ();
    const completed = new Promise<number> ((resolve, reject) => {
        child.once ('error', reject);
        child.once ('close', (code, signal) => { resolve (signal ? 2 : code ?? 2); });
    });
    if (options.onStdout) child.stdout.on ('data', options.onStdout);
    if (options.onStderr) child.stderr.on ('data', options.onStderr);
    child.stdout.pipe (output, { end: false });
    if (options.pipeStderr !== false) child.stderr.pipe (output, { end: false });
    // EPIPE means the remote command exited before consuming its script.
    child.stdin.on ('error', error => { if (!('code' in error) || error.code !== 'EPIPE') terminate (child); });
    child.stdin.end (options.input);
    try {
        const code = await completed;
        if (outputFailure) throw outputFailure;
        return options.signal.aborted ? 2 : code;
    }
    finally {
        options.signal.removeEventListener ('abort', abort);
        output.removeListener ('error', failedOutput);
        // After a cancellation the leader is gone, but descendants that ignore SIGTERM and closed their
        // pipes may still run in its process group: they get SIGKILL now instead of surviving the grace time.
        if (killTimer) { clearTimeout (killTimer); terminate (child, 'SIGKILL'); }
        child.stdout.unpipe (output); child.stderr.unpipe (output);
    }
}
/** Waits, unless the signal aborts first (then rejects with its reason). */
export async function sleep (milliseconds: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted ();
    await new Promise<void> ((resolve, reject) => {
        const done = () => { signal.removeEventListener ('abort', abort); resolve (); };
        const timer = setTimeout (done, milliseconds);
        const abort = () => { clearTimeout (timer); reject (signal.reason instanceof Error ? signal.reason : Error ('Aborted')); };
        signal.addEventListener ('abort', abort, { once: true });
    });
}
export async function privateRunDirectory (id: string): Promise<string> {
    return fs.mkdtemp (path.join (os.tmpdir (), 'borg-webgui-' + id.slice (0, 8) + '-'));
}
