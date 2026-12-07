/** Percentiles and small helpers shared by select-sim, the harness and the report. */

export interface Distribution { n: number; mean: number; p50: number; p95: number; p99: number; max: number }

/** Nearest-rank percentile of ascending `sorted` values (`p` in 0…100); NaN for no values. */
export function percentile (sorted: readonly number[], p: number): number {
    if (sorted.length === 0) return NaN;
    const rank = Math.ceil (p / 100 * sorted.length);
    return sorted[Math.min (sorted.length - 1, Math.max (0, rank - 1))] ?? NaN;
}

/** Count, mean and p50/p95/p99/max of `values` (any order). */
export function distribution (values: readonly number[]): Distribution {
    const sorted = [...values].sort ((a, b) => a - b);
    const sum = sorted.reduce ((total, value) => total + value, 0);
    return { n: sorted.length, mean: sorted.length ? sum / sorted.length : NaN, p50: percentile (sorted, 50), p95: percentile (sorted, 95), p99: percentile (sorted, 99), max: sorted.at (-1) ?? NaN };
}

/** Median of `values`; NaN for none. */
export function median (values: readonly number[]): number { return percentile ([...values].sort ((a, b) => a - b), 50); }

/** Rounds to `digits` decimals for JSON output. */
export function round (value: number, digits = 2): number {
    const factor = 10 ** digits;
    return Math.round (value * factor) / factor;
}
