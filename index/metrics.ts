/** Resource use of the current process for `--metrics` (plan §5). */
import fs from 'node:fs';
import type { ResourceMetrics } from './types';

/** `/proc/<pid>/io` counters: storage reads/writes and all read/written bytes; `null` where unavailable. */
export function processIo (pid: number | 'self' = 'self'): { readBytes: number | null; writeBytes: number | null; readChars: number | null; writeChars: number | null } {
    try {
        const values = new Map<string, number> ();
        for (const line of fs.readFileSync (`/proc/${pid}/io`, 'utf8').split ('\n')) {
            const [key, value] = line.split (':');
            if (key && value) values.set (key.trim (), Number (value.trim ()));
        }
        return { readBytes: values.get ('read_bytes') ?? null, writeBytes: values.get ('write_bytes') ?? null,
            readChars: values.get ('rchar') ?? null, writeChars: values.get ('wchar') ?? null };
    } catch {
        return { readBytes: null, writeBytes: null, readChars: null, writeChars: null };
    }
}

/** Metrics of this process since `startMs` (a `performance.now ()` value). */
export function processMetrics (startMs: number): ResourceMetrics & { readChars: number | null; writeChars: number | null } {
    const usage = process.resourceUsage ();
    return { ms: Math.round (performance.now () - startMs), cpuUserMs: Math.round (usage.userCPUTime / 1000), cpuSystemMs: Math.round (usage.systemCPUTime / 1000),
        maxRssKiB: usage.maxRSS, ...processIo () };
}

/** Adds a child's metrics to this process's: CPU and I/O summed, the larger RSS. */
export function combineMetrics (self: ResourceMetrics, child: ResourceMetrics | undefined): ResourceMetrics {
    if (!child) return self;
    const sum = (a: number | null, b: number | null) => a === null || b === null ? a ?? b : a + b;
    return { ms: self.ms, cpuUserMs: self.cpuUserMs + child.cpuUserMs, cpuSystemMs: self.cpuSystemMs + child.cpuSystemMs,
        maxRssKiB: Math.max (self.maxRssKiB, child.maxRssKiB), readBytes: sum (self.readBytes, child.readBytes), writeBytes: sum (self.writeBytes, child.writeBytes) };
}
