import { DESTINATION_KINDS } from './backup-runtime';
import { scheduled } from './destinations';
import type { DestinationPlan } from './destinations';
import type { ManagementDocument } from './management-schema';
import type { Job, JobKind, JobState, StateStore } from './state-store';
import type { Config } from './types';

/** States of jobs that ran (or were stopped); skipped slots never ran. */
export const FINISHED: readonly JobState[] = ['done', 'warning', 'error', 'interrupted', 'cancelled'];

export function timedOut (job: Job): boolean { return job.state === 'cancelled' && job.message.startsWith ('Timed out'); }
/** An error, an interruption by a server stop, or a timeout; a cancellation by a user is not a failure. */
export function failed (job: Job): boolean { return job.state === 'error' || job.state === 'interrupted' || timedOut (job); }

/** Hours without a successful run after which a destination is stale: the notification setting, else `stale_hours` of server.json. */
export function staleHours (document: ManagementDocument, config: Config): number {
    return document.settings.notifications.staleHours ?? config.stale_hours;
}

/** What the overview, the notifications and the metrics know about a destination. */
export interface DestinationHealth {
    /** The newest job, the newest that ran, and the newest success (done or warning). */
    latest?: Job;
    finished?: Job;
    success?: Job;
    /** The newest run failed, or finished with warnings (runs cancelled by a user do not count). */
    failed?: Job;
    warning?: Job;
    /** The newest job is a missed or skipped slot. */
    missed?: Job;
    /** Runs on schedule, and no success for `staleHours` since the last success or since the scheduler first saw it. */
    stale: boolean;
}
export function destinationHealth (plan: DestinationPlan, state: StateStore, now: Date, hours: number): DestinationHealth {
    const latest = state.latestJob (plan.id, DESTINATION_KINDS);
    const finished = state.latestJob (plan.id, DESTINATION_KINDS, FINISHED);
    // A run a user cancelled says nothing about the destination: the run before it decides (a timeout counts).
    const userCancelled = (job: Job) => job.state === 'cancelled' && !timedOut (job);
    const decisive = finished && userCancelled (finished)
        ? state.jobs ({ kinds: DESTINATION_KINDS, targets: [plan.id], limit: 50 }).reverse ().find (job => FINISHED.includes (job.state) && !userCancelled (job))
        : finished;
    const success = state.latestJob (plan.id, DESTINATION_KINDS, ['done', 'warning']);
    const reference = success?.finishedAt ?? state.destinationSeen (plan.id)?.firstSeen;
    const health: DestinationHealth = { stale: scheduled (plan) && reference !== undefined && now.getTime () - Date.parse (reference) > hours * 3600000 };
    if (latest) health.latest = latest;
    if (finished) health.finished = finished;
    if (success) health.success = success;
    if (decisive && failed (decisive)) health.failed = decisive;
    if (decisive?.state === 'warning') health.warning = decisive;
    if (latest?.state === 'skipped') health.missed = latest;
    return health;
}
/** The newest finished job of `kinds` for `target`, when it failed (compactions of a repository, cleanups of a source). */
export function lastFailure (state: StateStore, target: string, kinds: readonly JobKind[]): Job | undefined {
    const finished = state.latestJob (target, kinds, FINISHED);
    return finished && failed (finished) ? finished : undefined;
}
