// Jobs of every kind as one list: titles, one-line summaries, filters, stages and the duration history
// of a destination. No DOM.
import { bytes, count, day, duration, elapsed, time } from './format.js';
import type { Job, JobKind, JobStage, JobState } from './types.js';

export type Tone = 'ok' | 'warn' | 'fail' | 'run' | 'idle';
export type JobFilter = 'all' | 'backups' | 'restores' | 'maintenance';
/** Display names of a job's source and destination (or repository, for initializations, checks and compactions). */
export interface JobNames { source?: string; destination?: string }

export interface JobItem {
    id: string;
    kind: JobKind;
    state: JobState;
    title: string;
    /** Start (or queue) time, epoch milliseconds. */
    at: number;
    job: Job;
}

export function active (state: JobState): boolean { return state === 'queued' || state === 'waiting' || state === 'running'; }

/** The end of a log, at most `limit` characters: from the first line that starts within them, else cut inside a line. */
export function capLog (text: string, limit: number): { text: string; truncated: boolean } {
    if (text.length <= limit) return { text, truncated: false };
    const start = text.length - limit;
    const newline = text.indexOf ('\n', start);
    return { text: text.slice (newline === -1 ? start : newline + 1), truncated: true };
}

/** "Web to Local array"; a destination named like its source is named alone. */
export function jobTitle (job: Job, names: JobNames): string {
    const destination = names.destination ?? job.destinationId ?? job.repositoryId ?? '';
    const both = names.source && names.source !== destination ? names.source + ', ' + destination : destination;
    switch (job.kind) {
    case 'initialize': return 'Initialize ' + destination;
    case 'check': return 'Check ' + destination;
    case 'compact': return 'Compact ' + destination;
    case 'restore': return 'Restore from ' + both;
    case 'download': return 'Download from ' + both;
    case 'cleanup': return 'Remove old restores of ' + (names.source ?? job.sourceId ?? '');
    case 'index': return 'Index of ' + both;
    case 'backup': return names.source && names.source !== destination ? names.source + ' to ' + destination : destination;
    }
}
export function jobItems (jobs: Iterable<Job>, names: (job: Job) => JobNames = job => ({ source: job.sourceName, destination: job.destinationName })): JobItem[] {
    const items: JobItem[] = [];
    for (const job of jobs) items.push ({ id: job.id, kind: job.kind, state: job.state, title: jobTitle (job, names (job)), at: Date.parse (job.startedAt ?? job.queuedAt), job });
    // Active jobs first, then newest first.
    return items.sort ((a, b) => Number (active (b.state)) - Number (active (a.state)) || b.at - a.at);
}

/** Problems: failures, warnings, interruptions, missed or skipped slots and timeouts. */
export function problem (item: JobItem): boolean {
    if (['error', 'warning', 'interrupted', 'skipped'].includes (item.state)) return true;
    return item.state === 'cancelled' && item.job.message.startsWith ('Timed out');
}
export function matches (item: JobItem, filter: JobFilter, problemsOnly: boolean): boolean {
    if (problemsOnly && !problem (item)) return false;
    switch (filter) {
    case 'all': return true;
    case 'backups': return item.kind === 'backup';
    case 'restores': return item.kind === 'restore' || item.kind === 'download';
    case 'maintenance': return item.kind === 'index' || item.kind === 'initialize' || item.kind === 'check' || item.kind === 'compact' || item.kind === 'cleanup';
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
/** "Running 18 min", "Missed", "Indexed", "Passed", "Succeeded". */
export function stateLabel (job: Pick<Job, 'state' | 'kind' | 'message' | 'startedAt'>, now: number = Date.now ()): string {
    if (job.state === 'skipped' && job.message.startsWith ('Missed')) return 'Missed';
    if (job.state === 'running' && job.startedAt) return 'Running ' + duration (elapsed (job.startedAt, undefined, now) ?? 0);
    if (job.state === 'done' && job.kind === 'index') return 'Indexed';
    if (job.state === 'done' && job.kind === 'check') return 'Passed';
    return stateLabels[job.state];
}

/** "thesis/chapter-3.tex", "projects/cad/ +1": what a restore or download selected. */
export function selection (job: Job): string {
    const picked = job.restore ?? (job.kind === 'download' ? job.details : undefined);
    if (picked?.firstPath === undefined) return '';
    const paths = picked.paths ?? 1;
    return picked.firstPath + (paths > 1 ? ' +' + count (paths - 1) : '');
}
const what: Record<JobKind, string> = { backup: 'Backup', index: 'Index refresh', initialize: 'Initialization', check: 'Check', compact: 'Compaction',
    restore: 'Restore', download: 'Download', cleanup: 'Cleanup' };
/** "Check", "Check with data verification", "Backup". */
function kindText (job: Job): string {
    return job.kind === 'check' && job.details?.verifyData ? 'Check with data verification' : what[job.kind];
}
/** "3 folders removed", "1 folder removed, 2 gone already". */
export function removedText (details: Job['details']): string {
    const removed = details?.removed?.length ?? 0, missing = details?.missing ?? 0;
    return (removed === 1 ? '1 folder' : count (removed) + ' folders') + ' removed' + (missing ? ', ' + count (missing) + ' gone already' : '');
}
/** The line under a job's title. */
export function summary (item: Pick<JobItem, 'job'>, now: number = Date.now ()): string {
    const job = item.job;
    const took = elapsed (job.startedAt, job.finishedAt, now);
    if (job.kind === 'restore' || job.kind === 'download') {
        const by = job.requestedBy ? ', by ' + job.requestedBy : '';
        const sent = job.kind === 'download' && job.details?.bytes !== undefined ? ', ' + bytes (job.details.bytes) : '';
        switch (job.state) {
        case 'done': return selection (job) + sent + (took === undefined ? '' : ', ' + duration (took)) + by;
        case 'running': return selection (job) + ', running ' + duration (took ?? 0) + by;
        default: return job.message;
        }
    }
    const created = job.statistics?.deduplicatedBytes;
    const size = created === undefined ? '' : ', ' + bytes (created) + ' new';
    switch (job.state) {
    case 'running': return kindText (job) + ', running ' + duration (took ?? 0) + (job.progress?.percent !== undefined ? ', about ' + String (job.progress.percent) + '%'
        : job.progress ? ', ' + count (job.progress.files) + ' files' : '');
    case 'done': return job.kind === 'cleanup' ? 'Cleanup, ' + removedText (job.details) : kindText (job) + (took === undefined ? '' : ', ' + duration (took)) + size;
    case 'warning': return kindText (job) + ' with warnings' + (took === undefined ? '' : ', ' + duration (took)) + size;
    case 'error': return kindText (job) + ' failed' + (took === undefined ? '' : ' after ' + duration (took)) + ': ' + job.message;
    default: return job.message;
    }
}
/** The folder a finished restore wrote to. */
export function restoreTarget (job: Job): string | undefined {
    return job.state === 'done' ? job.restore?.directory : undefined;
}

const stageNames: Record<string, string> = { connect: 'Connect to source', 'before-hook': 'Before hook', create: 'Create archive', 'after-hook': 'After hook',
    prune: 'Prune', compact: 'Compact', index: 'Update restore index', 'index-sqlite': 'Update SQLite index (shadow)', initialize: 'Initialize repository', check: 'Check repository' };
export interface StageView { label: string; state: 'done' | 'warn' | 'fail' | 'now' | 'stopped'; took?: string }
export function stages (job: Job, now: number = Date.now ()): StageView[] {
    return (job.stages ?? []).map ((stage: JobStage) => {
        const finished = stage.finishedAt !== undefined;
        const state = !finished ? (active (job.state) ? 'now' : 'stopped') : (stage.exitCode ?? 0) >= 2 ? 'fail' : stage.exitCode === 1 ? 'warn' : 'done';
        const took = finished || active (job.state) ? duration (elapsed (stage.startedAt, stage.finishedAt, now) ?? 0) : undefined;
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
/** The last `limit` finished backups (or index refreshes) of a destination, oldest first, with their medians. */
export function trend (runs: readonly Job[], destinationId: string, limit = 30): { bars: TrendBar[]; medianTook?: number; medianNew?: number } {
    const finished = runs.filter (run => run.destinationId === destinationId && (run.kind === 'backup' || run.kind === 'index') && ['done', 'warning', 'error'].includes (run.state) && run.startedAt && run.finishedAt)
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
