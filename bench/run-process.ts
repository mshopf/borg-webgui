/**
 * Measured child processes for the benchmark harness (plan §8): wall time, the `--metrics` document the
 * index CLI prints (process.resourceUsage + /proc/self/io of itself and of tree.js), `/usr/bin/time -v`
 * where installed, and the peak size of a work directory sampled while the process runs (bOt `.new`
 * copies, SQLite WAL and temporary files).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** Allocated bytes of the files below `directory` (st_blocks × 512), 0 if it does not exist. */
export function directorySize (directory: string): number {
    let total = 0;
    const visit = (dir: string) => {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync (dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
            const full = path.join (dir, entry.name);
            if (entry.isDirectory ()) visit (full);
            else {
                try { total += fs.lstatSync (full).blocks * 512; } catch { /* removed meanwhile */ }
            }
        }
    };
    visit (directory);
    return total;
}

/** Fields of `/usr/bin/time -v` the report uses. */
export interface TimeVerbose { wallMs?: number; userMs?: number; systemMs?: number; maxRssKiB?: number; fsInputs?: number; fsOutputs?: number; majorFaults?: number; minorFaults?: number }

/** Parses the output of GNU `time -v`. */
export function parseTimeVerbose (text: string): TimeVerbose {
    const result: TimeVerbose = {};
    const value = (label: string) => new RegExp ('^\\s*' + label.replace (/[()]/g, '\\$&') + ':\\s*(.+)$', 'm').exec (text)?.[1]?.trim ();
    const number = (label: string) => { const text = value (label); return text === undefined ? undefined : Number (text); };
    const seconds = (label: string) => { const n = number (label); return n === undefined ? undefined : Math.round (n * 1000); };
    result.userMs = seconds ('User time (seconds)');
    result.systemMs = seconds ('System time (seconds)');
    result.maxRssKiB = number ('Maximum resident set size (kbytes)');
    result.fsInputs = number ('File system inputs');
    result.fsOutputs = number ('File system outputs');
    result.majorFaults = number ('Major (requiring I/O) page faults');
    result.minorFaults = number ('Minor (reclaiming a frame) page faults');
    const wall = value ('Elapsed (wall clock) time (h:mm:ss or m:ss)');
    if (wall !== undefined) result.wallMs = Math.round (wall.split (':').map (Number).reduce ((total, part) => total * 60 + part, 0) * 1000);
    for (const key of Object.keys (result) as (keyof TimeVerbose)[]) if (result[key] === undefined || Number.isNaN (result[key])) delete result[key];
    return result;
}

export const TIME_V = '/usr/bin/time';
let timeAvailable: boolean | undefined;
/** Whether GNU time is installed (`/usr/bin/time -v`). */
export function hasTimeVerbose (): boolean {
    if (timeAvailable === undefined) {
        try { fs.accessSync (TIME_V, fs.constants.X_OK); timeAvailable = true; } catch { timeAvailable = false; }
    }
    return timeAvailable;
}

export interface MeasureOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    /** Directory whose size is sampled while the process runs. */
    diskDirectory?: string;
    /** Sampling interval (default 200 ms). */
    intervalMs?: number;
    /** Kills the whole process group with SIGKILL after this many ms (crash tests). */
    killAfterMs?: number;
    /** Wrap in `/usr/bin/time -v` when available (default true). */
    timeVerbose?: boolean;
    /** Prefix, e.g. `systemd-run --scope -p MemoryMax=2G --quiet --`. */
    prefix?: string[];
}
export interface Measured {
    command: string[];
    code: number | null;
    signal: string | null;
    killed: boolean;
    ms: number;
    start: number;
    end: number;
    stdout: string;
    /** The last 4 KiB of stderr. */
    stderr: string;
    /** The last line of stdout parsed as JSON, if it is JSON. */
    json?: Record<string, unknown>;
    disk?: { before: number; peak: number; after: number; samples: number; intervalMs: number };
    time?: TimeVerbose;
}

/** Runs `command` (argv) in its own process group and measures it. */
export async function measure (command: string[], options: MeasureOptions = {}): Promise<Measured> {
    const useTime = (options.timeVerbose ?? true) && hasTimeVerbose ();
    const argv = [...options.prefix ?? [], ...useTime ? [TIME_V, '-v'] : [], ...command];
    const [file, ...args] = argv;
    if (file === undefined) throw Error ('empty command');
    const interval = options.intervalMs ?? 200;
    const sample = options.diskDirectory === undefined ? undefined : () => directorySize (options.diskDirectory ?? '');
    const before = sample?.() ?? 0;
    let peak = before, samples = 0;
    const start = Date.now ();
    const t = performance.now ();
    const child = spawn (file, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const out: Buffer[] = [], err: Buffer[] = [];
    let errBytes = 0;
    child.stdout.on ('data', (chunk: Buffer) => out.push (chunk));
    child.stderr.on ('data', (chunk: Buffer) => {
        err.push (chunk);
        errBytes += chunk.length;
        while (errBytes > 65536 && err.length > 1) errBytes -= err.shift ()?.length ?? 0;
    });
    const timer = sample ? setInterval (() => { peak = Math.max (peak, sample ()); samples++; }, interval) : undefined;
    let killed = false;
    const killer = options.killAfterMs === undefined ? undefined : setTimeout (() => {
        killed = true;
        try { process.kill (-(child.pid ?? 0), 'SIGKILL'); } catch { /* already gone */ }
    }, options.killAfterMs);
    const [code, signal] = await new Promise<[number | null, string | null]> ((resolve, reject) => {
        child.on ('error', reject);
        child.on ('close', (status, sig) => resolve ([status, sig]));
    });
    const ms = performance.now () - t;
    if (timer) clearInterval (timer);
    if (killer) clearTimeout (killer);
    const after = sample?.() ?? 0;
    peak = Math.max (peak, after);
    const stdout = Buffer.concat (out).toString ('utf8');
    let stderr = Buffer.concat (err).toString ('utf8');
    let time: TimeVerbose | undefined;
    if (useTime) {
        const marker = stderr.lastIndexOf ('\tCommand being timed:');
        if (marker >= 0) { time = parseTimeVerbose (stderr.slice (marker)); stderr = stderr.slice (0, marker); }
    }
    let json: Record<string, unknown> | undefined;
    const last = stdout.trimEnd ().split ('\n').at (-1);
    if (last?.startsWith ('{')) { try { json = JSON.parse (last) as Record<string, unknown>; } catch { /* not JSON */ } }
    return {
        command, code, signal, killed: killed && code === null, ms, start, end: Date.now (), stdout, stderr: stderr.slice (-4096), json,
        ...sample ? { disk: { before, peak, after, samples, intervalMs: interval } } : {}, ...time ? { time } : {}
    };
}
