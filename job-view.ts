import { REPOSITORY_KINDS, activeJob } from './state-store';
import type { Job } from './state-store';

/** A job as the API shows it: kind-specific targets instead of `target`, restore details without the path list. */
export interface JobView extends Omit<Job, 'target' | 'handle' | 'params'> {
    /** Backups, index refreshes, restores and downloads. */
    destinationId?: string;
    /** Repository initializations, checks and compactions. */
    repositoryId?: string;
    restore?: { handle: string; archive: string; paths: number; firstPath: string; directory: string };
}
export function jobView (job: Job): JobView {
    const { target, handle, params, ...rest } = job;
    // A cleanup's target is its source, which `sourceId` names.
    const view: JobView = REPOSITORY_KINDS.includes (job.kind) ? { ...rest, repositoryId: target } : job.kind === 'cleanup' ? rest : { ...rest, destinationId: target };
    if (handle !== undefined && params) view.restore = { handle, archive: params.archive, paths: params.list.length, firstPath: params.list[0] ?? '', directory: params.directory };
    // Progress describes a running create only; a finished job has its statistics.
    if (!activeJob (job)) delete view.progress;
    return view;
}
