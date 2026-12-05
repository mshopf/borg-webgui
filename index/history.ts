/**
 * Entry histories over stable archive ordinals and their mapping to the positional `a` arrays of the API.
 *
 * A history is a list of presence runs plus the version starts (the negative entries of `a`). Runs refer to
 * ordinals; ordinals of removed archives inside a run are skipped when mapping to positions. The builders keep
 * these invariants: run bounds are live ordinals, runs are disjoint and ascending, only the last run may be
 * open (present up to the latest archive), and an entry has an open run exactly when it is in the latest
 * archive. Starts are live ordinals inside a run; `null` starts mean "every present archive" (directories).
 */

/** Presence in the archives `first … last` (ordinals); `last === null`: up to the latest archive. */
export interface Run { first: number; last: number | null }

export interface History {
    runs: Run[];
    /** Version starts in ascending order, or `null` when every present archive starts one (directories). */
    starts: number[] | null;
}

/** Live ordinals in ascending order, and their positions (archive number = index + 1). */
export class LiveOrdinals {
    constructor (readonly ordinals: number[]) {}

    get latest (): number | null { return this.ordinals[this.ordinals.length - 1] ?? null; }

    /** Index of the first live ordinal ≥ `ordinal` (may be `length`). */
    lowerBound (ordinal: number): number {
        const list = this.ordinals;
        let lo = 0, hi = list.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if ((list[mid] ?? 0) < ordinal) lo = mid + 1; else hi = mid;
        }
        return lo;
    }
    /** Archive number of a live ordinal, or 0 if it is not live. */
    position (ordinal: number): number {
        const index = this.lowerBound (ordinal);
        return this.ordinals[index] === ordinal ? index + 1 : 0;
    }
    /** Ordinal of archive number `position`, or `null`. */
    ordinal (position: number): number | null {
        return Number.isInteger (position) && position >= 1 ? this.ordinals[position - 1] ?? null : null;
    }
    /** Smallest live ordinal in `from … to` (`to === null`: unbounded), or `null`. */
    firstIn (from: number, to: number | null): number | null {
        const value = this.ordinals[this.lowerBound (from)];
        return value !== undefined && (to === null || value <= to) ? value : null;
    }
    /** Largest live ordinal in `from … to`, or `null`. */
    lastIn (from: number, to: number): number | null {
        const value = this.ordinals[this.lowerBound (to + 1) - 1];
        return value !== undefined && value >= from ? value : null;
    }
}

/** True when the history covers the latest archive. */
export function isOpen (history: History): boolean {
    return history.runs[history.runs.length - 1]?.last === null;
}

/** True when `ordinal` (live) lies in one of the runs. */
export function covers (runs: readonly Run[], ordinal: number): boolean {
    for (const run of runs) {
        if (run.first > ordinal) return false;
        if (run.last === null || run.last >= ordinal) return true;
    }
    return false;
}

/** The `a` array of the API: positional archive numbers, negative where a version starts. */
export function positions (runs: readonly Run[], starts: readonly number[] | null, live: LiveOrdinals): number[] {
    const result: number[] = [];
    const list = live.ordinals;
    let s = 0;
    for (const run of runs) {
        const end = run.last === null ? list.length : live.lowerBound (run.last + 1);
        for (let i = live.lowerBound (run.first); i < end; i++) {
            const ordinal = list[i] ?? 0;
            let negative = starts === null;
            if (starts !== null) {
                while (s < starts.length && (starts[s] ?? 0) < ordinal) s++;
                negative = starts[s] === ordinal;
            }
            result.push (negative ? -(i + 1) : i + 1);
        }
    }
    return result;
}

/** Smallest live ordinal after `ordinal` covered by the runs, or `null`. */
export function nextPresent (runs: readonly Run[], ordinal: number, live: LiveOrdinals): number | null {
    for (const run of runs) {
        if (run.last !== null && run.last <= ordinal) continue;
        const found = live.firstIn (Math.max (run.first, ordinal + 1), run.last);
        if (found !== null) return found;
    }
    return null;
}

/**
 * Applies the removal of archive `removed` (already dead in `live`) to the runs: run bounds move to the
 * nearest live ordinal inside the run, empty runs disappear. When the removed archive was the latest,
 * runs that ended at the new latest archive are open again. Returns the new first/last ordinals that
 * moved (for change tracking) and whether anything changed.
 */
export function removeFromRuns (runs: Run[], removed: number, live: LiveOrdinals, wasLatest: boolean): { changed: boolean; moved: number[] } {
    let changed = false;
    const moved: number[] = [];
    const latest = live.latest;
    for (let i = 0; i < runs.length; i++) {
        const run = runs[i];
        if (!run) continue;
        if (run.first === removed) {
            const first = live.firstIn (removed + 1, run.last);
            changed = true;
            if (first === null) { runs.splice (i--, 1); continue; }
            run.first = first;
            moved.push (first);
        }
        if (run.last === removed) {
            const last = live.lastIn (run.first, removed - 1);
            changed = true;
            if (last === null) { runs.splice (i--, 1); continue; }
            run.last = last;
            moved.push (last);
        }
    }
    if (wasLatest && latest !== null) {
        const run = runs[runs.length - 1];
        if (run && run.last === latest) { run.last = null; changed = true; }
    }
    return { changed, moved };
}

// Packed encoding of V2 (`node.hist`): LEB128 unsigned varints.
//   header = runCount * 4 + startsMode   (0: implicit, every present archive; 1: explicit list; 2: one start at the first run)
//   per run: first - previousEnd, lastCode (0: open, else last - first + 1)
//   explicit starts: count, first absolute, then deltas.

function writeVarint (out: number[], value: number): void {
    while (value >= 0x80) {
        out.push ((value % 0x80) | 0x80);
        value = Math.floor (value / 0x80);
    }
    out.push (value);
}

/** Encodes a history for `node.hist`. A file that never changed costs 3 bytes (ordinals < 128). */
export function encodeHistory (history: History): Uint8Array {
    const out: number[] = [];
    const { runs, starts } = history;
    const single = starts !== null && starts.length === 1 && runs.length > 0 && starts[0] === runs[0]?.first;
    writeVarint (out, runs.length * 4 + (starts === null ? 0 : single ? 2 : 1));
    let previous = 0;
    for (const run of runs) {
        writeVarint (out, run.first - previous);
        writeVarint (out, run.last === null ? 0 : run.last - run.first + 1);
        previous = run.last ?? run.first;
    }
    if (starts !== null && !single) {
        writeVarint (out, starts.length);
        let last = 0;
        for (const start of starts) { writeVarint (out, start - last); last = start; }
    }
    return Uint8Array.from (out);
}

/** Decodes `node.hist`. */
export function decodeHistory (bytes: Uint8Array): History {
    let pos = 0;
    const read = (): number => {
        let value = 0, scale = 1, byte: number;
        do {
            byte = bytes[pos++] ?? 0;
            value += (byte & 0x7f) * scale;
            scale *= 0x80;
        } while (byte & 0x80);
        return value;
    };
    const header = read ();
    const count = Math.floor (header / 4);
    const mode = header % 4;
    const runs: Run[] = [];
    let previous = 0;
    for (let i = 0; i < count; i++) {
        const first = previous + read ();
        const code = read ();
        const last = code === 0 ? null : first + code - 1;
        runs.push ({ first, last });
        previous = last ?? first;
    }
    if (mode === 0) return { runs, starts: null };
    if (mode === 2) return { runs, starts: [runs[0]?.first ?? 0] };
    const starts: number[] = [];
    let last = 0;
    for (let i = read (); i > 0; i--) { last += read (); starts.push (last); }
    return { runs, starts };
}
