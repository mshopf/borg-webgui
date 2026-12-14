// What the overview says about sources and destinations: labels, result lines, the attention list
// and the next run. No DOM.
import { bytes, day, daysAgo, duration, elapsed, time, when } from './format.js';
import { stateLabel } from './jobs-model.js';
import type { Attention, DayStatus, Job, Overview, OverviewDestination, OverviewSource } from './types.js';

/** "Mail to Local array"; a destination named like its source is named alone. */
export function destinationLabel (source: { name: string }, destination: { name: string }): string {
    return source.name === destination.name ? source.name : source.name + ' to ' + destination.name;
}
export const ORIGIN_LABELS: Record<OverviewSource['origin']['type'], string> = { local: 'Local', 'ssh-pull': 'SSH pull', external: 'External' };

/** Scheduled runs missed in a row up to today (days without a run in between do not interrupt). */
export function missedInARow (days: readonly { status: DayStatus }[]): number {
    let missed = 0;
    for (let index = days.length - 1; index >= 0; index--) {
        const status = days[index]?.status;
        if (status === 'missed') missed++;
        else if (status !== 'none') break;
    }
    return missed;
}

/** Status label and the line below it for a destination's newest job. */
export function result (job: Job | undefined, destination: OverviewDestination, now: number): { label: string; line: string } {
    const today = new Date (now);
    if (!job) return { label: 'Never run', line: '' };
    const missed = missedInARow (destination.days);
    const lastSuccess = destination.lastSuccessAt ? 'Last success ' + when (new Date (destination.lastSuccessAt), today) : 'No success yet';
    switch (job.state) {
    case 'skipped': return { label: missed > 1 ? String (missed) + ' runs missed' : stateLabel (job, now), line: lastSuccess };
    case 'queued': case 'waiting': return { label: stateLabel (job, now), line: job.message };
    case 'running': return { label: stateLabel (job, now), line: '' };
    case 'error': case 'interrupted': {
        const after = elapsed (job.startedAt, job.finishedAt, now);
        return { label: stateLabel (job, now), line: when (new Date (job.finishedAt ?? job.queuedAt), today) + (after === undefined ? '' : ', after ' + duration (after)) };
    }
    default: {
        const took = elapsed (job.startedAt, job.finishedAt, now);
        return { label: stateLabel (job, now), line: when (new Date (job.finishedAt ?? job.queuedAt), today) + (took === undefined ? '' : ', took ' + duration (took)) };
    }
    }
}

/** "at 01:31", "yesterday at 01:31", "on Mon 30 Nov at 01:31" */
export function at (date: Date, now: Date): string {
    const ago = daysAgo (date, now);
    return (ago === 0 ? '' : ago === 1 ? 'yesterday ' : 'on ' + day (date, now) + ' ') + 'at ' + time (date);
}
/** The repository an attention item is about, if any. */
export function attentionRepository (item: Attention): string | undefined {
    return 'repositoryId' in item.target ? item.target.repositoryId : undefined;
}
/** The destination an attention item is about, if any. */
export function attentionDestination (item: Attention): string | undefined {
    return 'destinationId' in item.target ? item.target.destinationId : undefined;
}
/** A repository's problem in the UI's words; the server's text when the repository is unknown. */
function repositoryText (item: Attention, overview: Overview, today: Date): { title: string; detail: string } {
    const repository = overview.repositories?.find (entry => entry.id === attentionRepository (item));
    if (!repository) return { title: item.message, detail: item.detail };
    const name = 'Repository ' + repository.name;
    const checked = repository.lastCheckAt ? new Date (repository.lastCheckAt) : undefined;
    switch (item.kind) {
    case 'check-failed':
        return { title: name + ' failed its last check' + (checked ? ' ' + at (checked, today) : '') + '.', detail: 'Borg found problems or could not finish; see the log.' };
    case 'check-overdue': {
        const every = repository.maintenance?.checkEveryDays;
        const days = checked ? daysAgo (checked, today) : undefined;
        return { title: days === undefined ? name + ' has not been checked yet.' : name + ' was last checked ' + (days === 1 ? 'yesterday' : String (days) + ' days ago') + '.',
            detail: every ? 'Checks are due every ' + (every === 1 ? 'day' : String (every) + ' days') + '.' : item.detail };
    }
    case 'low-disk': {
        const { freeBytes, totalBytes } = repository;
        if (freeBytes === null || freeBytes === undefined || !totalBytes) return { title: item.message, detail: item.detail };
        return { title: name + ' has ' + String (Math.floor (freeBytes * 100 / totalBytes)) + '% disk space left.', detail: bytes (freeBytes) + ' of ' + bytes (totalBytes) + ' free.' };
    }
    case 'key-not-exported':
        return { title: 'The key of ' + repository.name + ' was never exported.', detail: 'If the key in the repository is lost, only an exported copy and the passphrase can open it.' };
    default:
        return { title: 'Compacting ' + repository.name + ' failed.', detail: item.detail };
    }
}
/** An attention item in the UI's words: what happened (bold) and the detail. */
export function attentionText (item: Attention, overview: Overview, now: number): { title: string; detail: string } {
    const today = new Date (now);
    if (attentionRepository (item) !== undefined) return repositoryText (item, overview, today);
    const source = overview.sources.find (entry => 'sourceId' in item.target && entry.id === item.target.sourceId);
    const destination = source?.destinations.find (entry => entry.id === attentionDestination (item));
    if (source && !destination && item.kind === 'failed') return { title: 'Removing old restores of ' + source.name + ' failed.', detail: item.detail };
    if (!source || !destination) return { title: item.message, detail: item.detail };
    const label = destinationLabel (source, destination);
    switch (item.kind) {
    case 'failed': {
        const job = destination.lastJob?.id === item.target.jobId ? destination.lastJob : undefined;
        return { title: label + ' failed' + (job?.finishedAt ? ' ' + at (new Date (job.finishedAt), today) : '') + '.', detail: item.detail };
    }
    case 'missed': {
        const missed = missedInARow (destination.days);
        return { title: label + (missed > 1 ? ' missed ' + String (missed) + ' scheduled runs.' : ' missed a scheduled run.'), detail: item.detail };
    }
    case 'stale': {
        const since = destination.lastSuccessAt;
        return { title: since ? label + ' has not been backed up since ' + day (new Date (since), today).replace (/^(Today|Yesterday)$/, value => value.toLowerCase ()) + '.'
            : label + ' has not been backed up yet.', detail: since ? 'Last success ' + when (new Date (since), today) + '.' : 'No successful run since it was added.' };
    }
    default: return { title: item.message, detail: item.detail };
    }
}

/** Problems of a repository the attention list reports: a check is overdue, little disk space is left. */
export function repositoryFlags (overview: Overview, id: string): { overdue: boolean; low: boolean } {
    const kinds = new Set (overview.attention.filter (item => attentionRepository (item) === id).map (item => item.kind));
    return { overdue: kinds.has ('check-overdue'), low: kinds.has ('low-disk') };
}

/** The next scheduled run of all destinations. */
export function nextUp (overview: Overview): { source: OverviewSource; destination: OverviewDestination; at: number } | undefined {
    let next: { source: OverviewSource; destination: OverviewDestination; at: number } | undefined;
    for (const source of overview.sources) {
        for (const destination of source.destinations) {
            const at = destination.nextRun ? Date.parse (destination.nextRun) : NaN;
            if (!Number.isNaN (at) && (!next || at < next.at)) next = { source, destination, at };
        }
    }
    return next;
}
