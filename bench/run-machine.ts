/**
 * Stage 0 of the benchmark (plan §8): what the machine is (CPU, memory, disk, kernel, Node, SQLite,
 * privileges and the tools the later stages use) and a short disk test in place of fio: sequential
 * write and read and random 4 KiB reads of a scratch file, with the page cache emptied in between.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { distribution, round } from './report-stats';
import { evict, evictMethod } from './select-sim-target';
import { hasTimeVerbose } from './run-process';

function command (file: string, args: string[]): string | null {
    const result = spawnSync (file, args, { encoding: 'utf8', timeout: 10000 });
    return result.status === 0 ? result.stdout.trim () : null;
}
function meminfo (): Record<string, number> {
    const values: Record<string, number> = {};
    try {
        for (const line of fs.readFileSync ('/proc/meminfo', 'utf8').split ('\n')) {
            const match = /^(\w+):\s+(\d+) kB/.exec (line);
            if (match?.[1] && match[2]) values[match[1]] = Number (match[2]) * 1024;
        }
    } catch { /* not Linux */ }
    return values;
}

/** Whether `systemd-run --scope -p MemoryMax=…` works here (stage 5), and why not. */
export function memoryLimitSupport (): { available: boolean; reason?: string } {
    if (command ('sh', ['-c', 'command -v systemd-run']) === null) {
        let cgroup: string;
        try { fs.accessSync ('/sys/fs/cgroup/cgroup.procs', fs.constants.W_OK); cgroup = 'cgroup v2 writable (not used)'; } catch { cgroup = '/sys/fs/cgroup is not writable'; }
        return { available: false, reason: 'systemd-run not found; ' + cgroup };
    }
    const probe = spawnSync ('systemd-run', ['--scope', '-p', 'MemoryMax=64M', '--quiet', '--', 'true'], { encoding: 'utf8', timeout: 20000 });
    return probe.status === 0 ? { available: true } : { available: false, reason: 'systemd-run --scope failed: ' + (probe.stderr || String (probe.status)).trim ().slice (0, 200) };
}

/** Machine data for the report. `directory`: where the work files live. */
export function machineInfo (directory: string): Record<string, unknown> {
    const cpus = os.cpus ();
    const memory = meminfo ();
    const fsStat = fs.statfsSync (directory);
    let sqlite: string | null = null;
    try {
        const db = new DatabaseSync (':memory:');
        sqlite = (db.prepare ('SELECT sqlite_version () AS v').get () as { v: string }).v;
        db.close ();
    } catch { /* no node:sqlite */ }
    const df = command ('df', ['-P', directory])?.split ('\n').at (-1)?.split (/\s+/)[0] ?? null;
    return {
        host: os.hostname (), cpu: cpus[0]?.model ?? null, cores: cpus.length, memoryBytes: os.totalmem (), memAvailableBytes: memory.MemAvailable ?? null,
        swapBytes: memory.SwapTotal ?? null, kernel: os.release (), platform: process.platform, node: process.version, sqlite,
        uid: process.getuid?.() ?? null, loadAverage: os.loadavg ().map (value => round (value, 2)),
        workDirectory: directory, device: df, freeBytes: Number (fsStat.bavail) * Number (fsStat.bsize), totalBytes: Number (fsStat.blocks) * Number (fsStat.bsize),
        blockDevices: command ('lsblk', ['-d', '-o', 'NAME,MODEL,ROTA,SIZE,TYPE']),
        raid: (() => { try { return fs.readFileSync ('/proc/mdstat', 'utf8').split ('\n').filter (line => line.startsWith ('md')).join ('\n') || null; } catch { return null; } }) (),
        tools: { timeVerbose: hasTimeVerbose (), evict: evictMethod (), memoryLimit: memoryLimitSupport (), borg: command ('borg', ['--version']) }
    };
}

/**
 * Sequential write (1 MiB blocks, fsync), cold sequential read, and `reads` random 4 KiB reads of a cold
 * `megabytes` file in `directory`. Without a way to empty the page cache the reads are warm (`evict: none`).
 */
export function diskTest (directory: string, megabytes = 1024, reads = 4000): Record<string, unknown> {
    const file = path.join (directory, '.disk-test-' + String (process.pid));
    const block = Buffer.alloc (1 << 20);
    for (let i = 0; i < block.length; i += 4096) block.writeUInt32LE ((i * 2654435761) >>> 0, i);
    try {
        let start = performance.now ();
        const fd = fs.openSync (file, 'w', 0o600);
        for (let i = 0; i < megabytes; i++) fs.writeSync (fd, block);
        fs.fsyncSync (fd);
        fs.closeSync (fd);
        const writeMBps = megabytes / ((performance.now () - start) / 1000);
        const how = evict ([file]);
        start = performance.now ();
        const read = fs.openSync (file, 'r');
        while (fs.readSync (read, block, 0, block.length, null) > 0) { /* sequential */ }
        const readMBps = megabytes / ((performance.now () - start) / 1000);
        evict ([file]);
        const small = Buffer.alloc (4096);
        const latencies: number[] = [];
        const pages = megabytes * 256;
        let state = 12345;
        start = performance.now ();
        for (let i = 0; i < reads; i++) {
            state = (Math.imul (state, 1103515245) + 12345) >>> 0;
            const t = performance.now ();
            fs.readSync (read, small, 0, 4096, (state % pages) * 4096);
            latencies.push (performance.now () - t);
        }
        const randomMs = performance.now () - start;
        fs.closeSync (read);
        const d = distribution (latencies);
        return { megabytes, evict: how, sequentialWriteMBps: round (writeMBps, 1), sequentialReadMBps: round (readMBps, 1),
            random4k: { reads, iops: Math.round (reads / (randomMs / 1000)), p50Ms: round (d.p50, 3), p99Ms: round (d.p99, 3), maxMs: round (d.max, 3) } };
    } finally {
        fs.rmSync (file, { force: true });
    }
}
