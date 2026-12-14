// Backups (archives) of a restore tree: dates, day labels and the ordinal ruler that the timeline draws.
import { dateTime, month, shortDay } from './format.js';

/** Backups made before 06:00 (local wall-clock time) count as the previous day: people think of the day they worked on the files. */
const DAY_STARTS_AT = 6;
const DAY_MS = 24 * 3600000;

export interface Archive {
    /** Position in the tree's archive table; histories (`a` arrays) refer to it. */
    index: number;
    name: string;
    /** Epoch milliseconds, when the name carries a timestamp. */
    time?: number;
    /** The working day it belongs to (6 a.m. rule), e.g. "25 Nov". */
    day: string;
    /** True date and time, e.g. "Tue 25 Nov 2026, 03:00". */
    title: string;
}

/** Archive table of a tree (index 0 is always empty) to archives by index. A UTC timestamp may carry a Borg 2 archive ID. */
export function parseArchives (names: readonly (string | null)[], now: Date = new Date ()): Archive[] {
    const archives: Archive[] = [];
    names.forEach ((name, index) => {
        if (index === 0 || name === null) return;
        const match = /(\d{4})-(\d\d)-(\d\d)-(\d\d)(\d\d)(\d\d)(?:@([a-f0-9]{64}))?$/.exec (name);
        const time = match ? Date.UTC (Number (match[1]), Number (match[2]) - 1, Number (match[3]), Number (match[4]), Number (match[5]), Number (match[6])) : undefined;
        archives.push (time === undefined || Number.isNaN (time) ? { index, name, day: name, title: name }
            : { index, name, time, day: workingDay (time, now), title: dateTime (new Date (time)) + (match?.[7] ? ' · ' + match[7].slice (0, 8) : '') });
    });
    return archives;
}
/** "25 Nov" for a backup made on 26 Nov at 03:00. Calendar days, so a change to or from summer time moves no backup. */
export function workingDay (time: number, now: Date = new Date ()): string {
    const date = new Date (time);
    if (date.getHours () < DAY_STARTS_AT) date.setDate (date.getDate () - 1);
    return shortDay (date, now);
}

export type Density = 'daily' | 'weekly' | 'monthly' | 'sparse';
export interface Band { from: number; to: number; density: Density }
export interface RulerLabel { position: number; text: string; end?: boolean }

const densityNames: Record<Density, string> = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', sparse: 'Sparse' };
export function densityName (density: Density): string { return densityNames[density]; }
function densityOf (gapDays: number): Density {
    return gapDays <= 2.5 ? 'daily' : gapDays <= 10 ? 'weekly' : gapDays <= 45 ? 'monthly' : 'sparse';
}
/**
 * Runs of archives with similar spacing (positions are 0-based into `archives`). Retention thins old
 * backups out, so these usually read monthly, weekly, daily from left to right. Single outliers (one
 * missed day) join the run before them.
 */
export function densityBands (archives: readonly Archive[]): Band[] {
    const bands: Band[] = [];
    archives.forEach ((archive, position) => {
        // The spacing to the next backup; the newest one continues the spacing before it.
        const neighbour = archives[position === archives.length - 1 ? position - 1 : position + 1];
        const gap = archive.time !== undefined && neighbour?.time !== undefined ? Math.abs (archive.time - neighbour.time) / DAY_MS : 1;
        const density = densityOf (gap);
        const last = bands.at (-1);
        if (last?.density === density) last.to = position;
        else bands.push ({ from: position, to: position, density });
    });
    for (let i = 1; i < bands.length; i++) {
        const band = bands[i], before = bands[i - 1];
        if (band && before && band.to === band.from && i < bands.length - 1) {
            before.to = band.to;
            bands.splice (i, 1);
            i--;
        }
    }
    for (let i = 1; i < bands.length; i++) {
        const band = bands[i], before = bands[i - 1];
        if (band && before && band.density === before.density) { before.to = band.to; bands.splice (i, 1); i--; }
    }
    return bands;
}

/** Approximate width of a 11 px label. */
function labelWidth (text: string): number { return text.length * 6.2 + 10; }
/**
 * Labels for a ruler `width` pixels wide: first and last backup, the starts of density bands, years,
 * then months, as many as fit without overlapping. Positions are 0-based into `archives`.
 */
export function rulerLabels (archives: readonly Archive[], bands: readonly Band[], width: number, now: Date = new Date ()): RulerLabel[] {
    const count = archives.length;
    if (!count) return [];
    const x = (position: number) => (position + 0.5) / count * width;
    const candidates: RulerLabel[] = [];
    const first = archives[0], last = archives[count - 1];
    if (first?.time !== undefined) candidates.push ({ position: 0, text: month (new Date (first.time), true) });
    if (last && count > 1) candidates.push ({ position: count - 1, text: last.time === undefined ? last.day : workingDay (last.time, now), end: true });
    for (const band of bands.slice (1)) if (band.to - band.from >= 2) candidates.push ({ position: band.from, text: densityName (band.density) });
    const months: RulerLabel[] = [];
    for (let position = 1; position < count; position++) {
        const time = archives[position]?.time, previous = archives[position - 1]?.time;
        if (time === undefined || previous === undefined) continue;
        const date = new Date (time), before = new Date (previous);
        if (date.getFullYear () !== before.getFullYear ()) candidates.push ({ position, text: month (date, true) });
        else if (date.getMonth () !== before.getMonth ()) months.push ({ position, text: month (date, false) });
    }
    candidates.push (...months);
    const placed: { left: number; right: number; label: RulerLabel }[] = [];
    for (const label of candidates) {
        const size = labelWidth (label.text);
        const left = label.end ? width - size : Math.max (0, x (label.position) - 2);
        const right = left + size;
        if (right > width + 1 || placed.some (item => left < item.right + 6 && right + 6 > item.left)) continue;
        placed.push ({ left, right, label });
    }
    return placed.map (item => item.label).sort ((a, b) => a.position - b.position);
}

/** Position (0-based) of the archive under a horizontal fraction (0..1) of the ruler. */
export function positionAt (fraction: number, count: number): number {
    return Math.min (count - 1, Math.max (0, Math.floor (fraction * count)));
}
