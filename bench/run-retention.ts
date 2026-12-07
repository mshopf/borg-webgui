/**
 * Daily pruning for the append stage (plan §8 stage 4): `borg prune --keep-daily 14 --keep-weekly 8
 * --keep-monthly 24` applied to the archive names (`[PREFIX-]YYYY-MM-DD-HHMMSS`, UTC) with Borg 1.2's
 * rules: per rule, newest first, the newest archive of each period not kept by an earlier rule counts;
 * if a rule keeps fewer than asked, it also keeps the oldest archive.
 */

export interface Retention { daily: number; weekly: number; monthly: number }
export const DEFAULT_RETENTION: Retention = { daily: 14, weekly: 8, monthly: 24 };

/** Epoch ms of an archive name's timestamp (UTC), or NaN. */
export function archiveTime (name: string): number {
    const match = /(\d{4})-(\d\d)-(\d\d)-(\d\d)(\d\d)(\d\d)$/.exec (name);
    if (!match) return NaN;
    const [, y, mo, d, h, mi, s] = match.map (Number);
    return Date.UTC (y ?? 0, (mo ?? 1) - 1, d ?? 1, h ?? 0, mi ?? 0, s ?? 0);
}

/** ISO 8601 week-numbering year and week (`%G-%V`) of a UTC time. */
export function isoWeek (time: number): string {
    const date = new Date (time);
    const day = (date.getUTCDay () + 6) % 7;
    // The Thursday of this week decides the year.
    const thursday = Date.UTC (date.getUTCFullYear (), date.getUTCMonth (), date.getUTCDate () - day + 3);
    const year = new Date (thursday).getUTCFullYear ();
    const week = 1 + Math.floor ((thursday - Date.UTC (year, 0, 1)) / (7 * 86400000));
    return String (year) + '-' + String (week).padStart (2, '0');
}

const PERIODS: [keyof Retention, (time: number) => string][] = [
    ['daily', time => new Date (time).toISOString ().slice (0, 10)],
    ['weekly', isoWeek],
    ['monthly', time => new Date (time).toISOString ().slice (0, 7)]
];

/** The archives Borg 1.2 keeps, with the rule that keeps each. */
export function retained (names: readonly string[], rule: Retention = DEFAULT_RETENTION): Map<string, string> {
    const sorted = names.map (name => ({ name, time: archiveTime (name) })).filter (item => !Number.isNaN (item.time)).sort ((a, b) => b.time - a.time);
    const kept = new Map<string, string> ();
    for (const [period, key] of PERIODS) {
        const wanted = rule[period];
        if (wanted <= 0) continue;
        let last: string | undefined, count = 0;
        for (const item of sorted) {
            const current = key (item.time);
            if (current === last) continue;
            last = current;
            if (kept.has (item.name)) continue;
            kept.set (item.name, period);
            if (++count === wanted) break;
        }
        const oldest = sorted.at (-1);
        if (count < wanted && oldest && !kept.has (oldest.name)) kept.set (oldest.name, period + '[oldest]');
    }
    return kept;
}

/** Archives to remove, oldest first (names without a timestamp are never removed). */
export function pruneList (names: readonly string[], rule: Retention = DEFAULT_RETENTION): string[] {
    const kept = retained (names, rule);
    return names.filter (name => !Number.isNaN (archiveTime (name)) && !kept.has (name)).sort ((a, b) => archiveTime (a) - archiveTime (b));
}
