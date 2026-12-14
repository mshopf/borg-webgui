import { DESTINATION_KINDS } from '../backup/backup-runtime';
import { scheduled } from '../config/destinations';
import type { DestinationPlan } from '../config/destinations';
import type { ManagementDocument } from '../config/management-schema';
import { FINISHED_STATES, timedOut } from '../state/state-store';
import type { Job, JobKind, JobState, StateStore } from '../state/state-store';
import type { Config } from '../types';

/** States of jobs that ran (or were stopped); skipped slots never ran. */
export const FINISHED: readonly JobState[] = FINISHED_STATES;

export { timedOut };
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
/**
 * Only runs into the destination's current repository count (and older ones that recorded none): a
 * destination moved to another repository does not inherit the old one's successes.
 */
export function destinationHealth (plan: DestinationPlan, state: StateStore, now: Date, hours: number): DestinationHealth {
    const repository = plan.repository.id;
    const latest = state.latestJob (plan.id, DESTINATION_KINDS, undefined, repository);
    const finished = state.latestJob (plan.id, DESTINATION_KINDS, FINISHED, repository);
    // A run a user cancelled says nothing about the destination: the run before it decides (a timeout counts).
    const decisive = state.latestDecisive (plan.id, DESTINATION_KINDS, repository);
    const success = state.latestJob (plan.id, DESTINATION_KINDS, ['done', 'warning'], repository);
    // Without a success, stale counts from when the destination got its current repository.
    const seen = state.destinationSeen (plan.id);
    const reference = success?.finishedAt ?? (seen && (seen.repositorySince > seen.firstSeen ? seen.repositorySince : seen.firstSeen));
    const health: DestinationHealth = { stale: scheduled (plan) && reference !== undefined && now.getTime () - Date.parse (reference) > hours * 3600000 };
    if (latest) health.latest = latest;
    if (finished) health.finished = finished;
    if (success) health.success = success;
    if (decisive && failed (decisive)) health.failed = decisive;
    if (decisive?.state === 'warning') health.warning = decisive;
    if (latest?.state === 'skipped') health.missed = latest;
    return health;
}
/** The newest decisive job of `kinds` for `target`, when it failed (compactions of a repository, cleanups of a source); user cancellations do not count. */
export function lastFailure (state: StateStore, target: string, kinds: readonly JobKind[]): Job | undefined {
    const decisive = state.latestDecisive (target, kinds);
    return decisive && failed (decisive) ? decisive : undefined;
}
