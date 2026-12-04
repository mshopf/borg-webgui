// Backup runs and restores as one list of jobs: titles, one-line summaries, filters, stages and the
// duration history of a destination. No DOM.
import { bytes, count, day, duration, elapsed, time } from './format.js';
import type { BackupRun, JobStage, JobState, StatusEntry } from './types.js';

export type Tone = 'ok' | 'warn' | 'fail' | 'run' | 'idle';
export type JobKind = 'backup' | 'initialize' | 'restore';
export type JobFilter = 'all' | 'backups' | 'restores' | 'maintenance';

export interface JobItem {
    id: string;
    kind: JobKind;
    state: JobState;
    title: string;
    /** Start (or queue) time, epoch milliseconds. */
    at: number;
    run?: BackupRun;
    restore?: StatusEntry;
}

const restoreStates: Record<StatusEntry['state'], JobState> = { backup: 'done', wait: 'queued', run: 'running', done: 'done', err: 'error', cancelled: 'cancelled' };
export function restoreState (entry: StatusEntry): JobState {
    return entry.state === 'wait' && entry.twait ? 'waiting' : restoreStates[entry.state];
}
export function active (state: JobState): boolean { return state === 'queued' || state === 'waiting' || state === 'running'; }

/** "Web to Local array"; a destination without a separate source is named alone. */
export function runTitle (run: BackupRun): string {
    const destination = run.destinationName ?? run.backupId;
    if (run.action === 'initialize') return 'Initialize ' + destination;
    return run.sourceName && run.sourceName !== destination ? run.sourceName + ' to ' + destination : destination;
}
export function jobItems (runs: Iterable<BackupRun>, restores: Iterable<StatusEntry>): JobItem[] {
    const items: JobItem[] = [];
    for (const run of runs) {
        items.push ({ id: run.id, kind: run.action, state: run.state, title: runTitle (run), at: Date.parse (run.startedAt ?? run.queuedAt), run });
    }
    for (const restore of restores) {
        if (restore.id === null) continue;
        items.push ({ id: restore.id, kind: 'restore', state: restoreState (restore), title: 'Restore ' + (restore.handle ?? ''),
            at: restore.texecute ?? restore.tschedule ?? 0, restore });
    }
    // Active jobs first, then newest first.
    return items.sort ((a, b) => Number (active (b.state)) - Number (active (a.state)) || b.at - a.at);
}

/** Problems: failures, warnings, interruptions, missed or skipped slots and timeouts. */
export function problem (item: JobItem): boolean {
    if (['error', 'warning', 'interrupted', 'skipped'].includes (item.state)) return true;
    return item.state === 'cancelled' && (item.run?.message ?? item.restore?.info ?? '').startsWith ('Timed out');
}
export function matches (item: JobItem, filter: JobFilter, problemsOnly: boolean): boolean {
    if (problemsOnly && !problem (item)) return false;
    switch (filter) {
    case 'all': return true;
    case 'backups': return item.kind === 'backup';
    case 'restores': return item.kind === 'restore';
    case 'maintenance': return item.kind === 'initialize';
    }
}
/** Jobs under day headings ("Today", "Yesterday", "Mon 30 Nov"); active jobs come first under "Now". */
export function groupByDay (items: readonly JobItem[], now: Date = new Date ()): { label: string; items: JobItem[] }[] {
    const groups: { label: string; items: JobItem[] }[] = [];
    for (const item of items) {
        const label = active (item.state) ? 'Now' : day (new Date (item.at), now);
        const last = groups.at (-1);
        if (last?.label === label) last.items.push (item); else groups.push ({ label, items: [item] });
    }
    return groups;
}

const stateLabels: Record<JobState, string> = { queued: 'Queued', waiting: 'Waiting', running: 'Running', done: 'Succeeded', warning: 'Warnings',
    error: 'Failed', cancelled: 'Cancelled', interrupted: 'Interrupted', skipped: 'Skipped' };
export function tone (state: JobState): Tone {
    switch (state) {
    case 'done': return 'ok';
    case 'warning': case 'skipped': return 'warn';
    case 'error': case 'interrupted': return 'fail';
    case 'running': case 'waiting': return 'run';
    case 'queued': case 'cancelled': return 'idle';
    }
}
/** "Running 18 min", "Missed", "Succeeded". */
export function stateLabel (item: Pick<JobItem, 'state' | 'run'>, now: number = Date.now ()): string {
    if (item.state === 'skipped' && item.run?.message.startsWith ('Missed')) return 'Missed';
    if (item.state === 'running' && item.run?.startedAt) return 'Running ' + duration (elapsed (item.run.startedAt, undefined, now) ?? 0);
    return stateLabels[item.state];
}

/** The line under a job's title. */
export function summary (item: JobItem, now: number = Date.now ()): string {
    const run = item.run;
    if (run) {
        const what = run.action === 'initialize' ? 'Initialization' : 'Backup';
        const took = elapsed (run.startedAt, run.finishedAt, now);
        const created = run.statistics?.deduplicatedBytes;
        const size = created === undefined ? '' : ', ' + bytes (created) + ' new';
        switch (run.state) {
        case 'running': return what + ', running ' + duration (took ?? 0) + (run.progress?.percent !== undefined ? ', about ' + String (run.progress.percent) + '%'
            : run.progress ? ', ' + count (run.progress.files) + ' files' : '');
        case 'done': return what + (took === undefined ? '' : ', ' + duration (took)) + size;
        case 'warning': return what + ' with warnings' + (took === undefined ? '' : ', ' + duration (took)) + size;
        case 'error': return what + ' failed' + (took === undefined ? '' : ' after ' + duration (took)) + ': ' + run.message;
        default: return run.message;
        }
    }
    const restore = item.restore;
    if (!restore) return '';
    const took = restore.texecute !== null ? (restore.tfinish ?? now) - restore.texecute : undefined;
    const paths = restore.short;
    switch (item.state) {
    case 'done': return paths + (took === undefined ? '' : ', ' + duration (took));
    case 'running': return paths + ', running ' + duration (took ?? 0);
    default: return restore.info;
    }
}
/** The folder a finished restore wrote to. */
export function restoreTarget (entry: StatusEntry): string | undefined {
    return /\binto (\/.+)$/.exec (entry.info)?.[1];
}

const stageNames: Record<string, string> = { connect: 'Connect to source', create: 'Create archive', prune: 'Prune', compact: 'Compact',
    index: 'Update restore index', initialize: 'Initialize repository' };
export interface StageView { label: string; state: 'done' | 'warn' | 'fail' | 'now' | 'stopped'; took?: string }
export function stages (run: BackupRun, now: number = Date.now ()): StageView[] {
    return (run.stages ?? []).map ((stage: JobStage) => {
        const finished = stage.finishedAt !== undefined;
        const state = !finished ? (active (run.state) ? 'now' : 'stopped') : (stage.exitCode ?? 0) >= 2 ? 'fail' : stage.exitCode === 1 ? 'warn' : 'done';
        const took = finished || active (run.state) ? duration (elapsed (stage.startedAt, stage.finishedAt, now) ?? 0) : undefined;
        return { label: stageNames[stage.name] ?? stage.name, state, took };
    });
}

/** Log lines Borg marked as warnings or errors ("03:21:08 WARNING …"), and failures of the run itself. */
export function logLevel (line: string): 'warn' | 'error' | undefined {
    if (/^\d\d:\d\d:\d\d (ERROR|CRITICAL) /.test (line) || /^Operation failed: /.test (line)) return 'error';
    if (/^\d\d:\d\d:\d\d WARNING /.test (line)) return 'warn';
    return undefined;
}

export interface TrendBar { id: string; state: JobState; took: number; label: string }
/** The last `limit` finished runs of a destination, oldest first, with their medians. */
export function trend (runs: readonly BackupRun[], backupId: string, limit = 30): { bars: TrendBar[]; medianTook?: number; medianNew?: number } {
    const finished = runs.filter (run => run.backupId === backupId && run.action === 'backup' && ['done', 'warning', 'error'].includes (run.state) && run.startedAt && run.finishedAt)
        .sort ((a, b) => a.queuedAt < b.queuedAt ? -1 : 1).slice (-limit);
    const bars = finished.map (run => {
        const took = elapsed (run.startedAt, run.finishedAt) ?? 0;
        const started = new Date (Date.parse (run.startedAt ?? run.queuedAt));
        return { id: run.id, state: run.state, took, label: day (started) + ' ' + time (started) + ', ' + duration (took) + ', ' + stateLabels[run.state].toLowerCase () };
    });
    const median = (values: number[]): number | undefined => {
        if (!values.length) return undefined;
        const sorted = [...values].sort ((a, b) => a - b);
        const middle = Math.floor (sorted.length / 2);
        return sorted.length % 2 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
    };
    const succeeded = finished.filter (run => run.state !== 'error');
    return { bars, medianTook: median (succeeded.map (run => elapsed (run.startedAt, run.finishedAt) ?? 0)),
        medianNew: median (succeeded.flatMap (run => run.statistics?.deduplicatedBytes === undefined ? [] : [run.statistics.deduplicatedBytes])) };
}
/** "About 72%, estimated from the previous run: 1,680,000 files." */
export function progressNote (expectedFiles: number | undefined, percent: number | undefined): string | undefined {
    if (percent === undefined || expectedFiles === undefined) return undefined;
    return 'About ' + String (percent) + '%, estimated from the previous backup: ' + count (expectedFiles) + ' files.';
}

/** Run outcome of each of the last `days` days, newest last: o ok, w warning, f failed, m missed, r running, n none. */
export function dailyStrip (runs: readonly BackupRun[], backupId: string, days = 30, now: Date = new Date ()): { kind: string; title: string }[] {
    const strip: { kind: string; title: string }[] = [];
    const rank: Record<string, number> = { n: 0, o: 1, w: 2, m: 3, f: 4, r: 5 };
    const kinds: Partial<Record<JobState, string>> = { done: 'o', warning: 'w', error: 'f', interrupted: 'f', skipped: 'm', running: 'r', waiting: 'r' };
    const start = new Date (now.getFullYear (), now.getMonth (), now.getDate () - days + 1).getTime ();
    for (let i = 0; i < days; i++) strip.push ({ kind: 'n', title: '' });
    for (const run of runs) {
        if (run.backupId !== backupId || run.action !== 'backup') continue;
        const at = new Date (Date.parse (run.startedAt ?? run.queuedAt));
        const index = Math.round ((new Date (at.getFullYear (), at.getMonth (), at.getDate ()).getTime () - start) / 86400000);
        const cell = strip[index];
        const kind = kinds[run.state];
        if (!cell || !kind || (rank[kind] ?? 0) < (rank[cell.kind] ?? 0)) continue;
        cell.kind = kind;
        cell.title = day (at) + ': ' + stateLabels[run.state].toLowerCase ();
    }
    return strip;
}
