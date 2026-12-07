import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import type { ManagementStore } from './management-store';
import { destinationPlan, destinationPlans, repositoryPlan, scheduled, withSecrets } from './destinations';
import type { DestinationPlan } from './destinations';
import { archiveTimestamp, dueOccurrence, nextOccurrence, slotTime } from './backup-schedule';
import { INTERRUPTED, REPOSITORY_KINDS, activeJob } from './state-store';
import type { BackupProgress, BackupStatistics, IndexCost, Job, JobDetails, JobKind, JobOrigin, JobState, StateStore } from './state-store';
import type { CreateProgress } from './borg-log';
import { cleanupFolder } from './restore-cleanup';
import type { CleanupFolder, CleanupOutcome } from './restore-cleanup';
import type { EventBus } from './events';
import { planRepository } from './backup-engine';
import type { ExecutionPlan } from './backup-engine';
import { jobView } from './job-view';
import type { JobView } from './job-view';

export interface ServiceOptions {
    /** Length of a timeout minute; tests shorten it. */
    minuteMs?: number;
    /** Current time for scheduling and job timestamps; tests inject one. */
    clock?: () => Date;
    /** Days of job history to keep (`job_history_days`). */
    historyDays?: () => number;
    /** Receives schedule changes and backup progress. */
    events?: EventBus;
    /** Progress is sent at most this often per job (default 1 s) ... */
    progressIntervalMs?: number;
    /** ... and saved to the job at most this often (default 30 s). */
    progressSaveMs?: number;
}

/** The job an executor works on; `archive` only for backups. */
export interface RunRef { id: string; archive?: string }
export type StageName = 'connect' | 'before-hook' | 'create' | 'after-hook' | 'prune' | 'compact' | 'index' | 'index-sqlite' | 'initialize' | 'check';
/** A stage started (no `finished`) or ended. */
export interface StageReport { name: StageName; at: string; finished?: true; exitCode?: number }
/** Live state the executor reports while a run is active; "waiting" means it waits for its repository. */
export interface RunUpdate { state: 'waiting' | 'running'; message: string; waitingSince?: string; retryAt?: string }
export interface ExecutionContext {
    record?: (statistics: BackupStatistics) => void;
    /** Locations of all repositories, for automatic exclusions. */
    repositories?: readonly string[];
    report?: (update: RunUpdate) => void;
    /** Called when the run first holds its repository: the timeout counts from here, not from the queue. */
    started?: () => void;
    /** Epoch milliseconds; a scheduled run gives up waiting for its repository at its next slot. */
    waitUntil?: number;
    progress?: (progress: CreateProgress) => void;
    stage?: (report: StageReport) => void;
    /** Borg reported the repository's ID and none was recorded yet. */
    recordBorgId?: (id: string) => void;
    /** Borg reported the repository's deduplicated size after a create. */
    recordSize?: (bytes: number) => void;
    /** The message of a successful run (or one with warnings), e.g. that its after hook failed. */
    note?: (message: string) => void;
    /** A cleanup handled the folder of a restore. */
    cleaned?: (folder: CleanupFolder, outcome: CleanupOutcome) => void;
    /** Shadow mode: what updating one restore-index format cost. */
    indexCost?: (format: 'bot' | 'sqlite', cost: IndexCost) => void;
    /**
     * Only optional work follows (the SQLite index in shadow mode): a timeout from here on still stops it,
     * but no longer decides the outcome of the run.
     */
    optional?: () => void;
}
export type BackupExecutor = (plan: ExecutionPlan, run: RunRef, signal: AbortSignal, context: ExecutionContext) => Promise<number>;
export interface EnqueueOptions {
    origin?: JobOrigin;
    /** Checks: read all data (`--verify-data`); default: the repository's setting. */
    verifyData?: boolean;
    /** Scheduled slot (ISO time) this run claims, under `slotKey`, together with its insertion. */
    slot?: string;
    requestedBy?: string;
    message?: string;
    now?: Date;
}
export interface RunPage {
    before?: string;
    limit?: number;
    /** Destinations whose jobs the caller may see (null: all, including initializations). */
    targets?: readonly string[] | null;
    /** Kinds to list (default: backups and index refreshes; all of this service with `targets` null). */
    kinds?: readonly JobKind[];
    /** Jobs the caller may see. */
    visible?: (job: Job) => boolean;
}

/** Jobs of this service. Each lane runs one job at a time: backups, index refreshes and initializations in one ... */
export const BACKUP_LANE: readonly JobKind[] = ['backup', 'index', 'initialize'];
/** ... and maintenance in the other, alongside them (repository locks keep them apart). */
export const MAINTENANCE_LANE: readonly JobKind[] = ['check', 'compact', 'cleanup'];
export const SERVICE_KINDS: readonly JobKind[] = [...BACKUP_LANE, ...MAINTENANCE_LANE];
/** Jobs of a destination. */
export const DESTINATION_KINDS: readonly JobKind[] = ['backup', 'index'];
export type ServiceAction = 'backup' | 'initialize' | 'check' | 'compact' | 'cleanup';
const DAY_MS = 24 * 3600000;
/** Missed slots are looked for at most this far back, so an old installation does not produce a flood. */
const MISSED_LOOKBACK_MS = 7 * DAY_MS;
const CHECKED_UNTIL = 'scheduler_checked_until';
const SLOT_DAYS = 60;
/** Jobs without a configurable timeout; a check with `--verify-data` of a large repository can take days. */
const FIXED_TIMEOUT_MINUTES: Partial<Record<JobKind, number>> = { initialize: 720, check: 10080, compact: 1440, cleanup: 720 };
/** Messages for exit codes 0 and 1 (Borg's warning), and for failures. */
const OUTCOME: Record<JobKind, [string, string, string]> = {
    backup: ['Backup operation finished', 'Backup operation finished', 'Backup operation failed; see log'],
    index: ['Restore index refreshed', 'Restore index refreshed', 'Index refresh failed; see log'],
    initialize: ['Repository initialized', 'Repository initialized', 'Initialization failed; see log'],
    // `borg check` reports problems it found with exit code 1.
    check: ['Repository check passed', 'Repository check found problems; see log', 'Repository check failed; see log'],
    compact: ['Repository compacted', 'Repository compacted', 'Compaction failed; see log'],
    cleanup: ['Old restore folders removed', 'Old restore folders removed', 'Some restore folders could not be removed; see log'],
    restore: ['', '', ''],
    download: ['', '', '']
};

function conflict (message: string): Error { return Object.assign (Error (message), { status: 409 }); }
/** Under which name a scheduled slot of a job is claimed: the destination for its runs, `KIND:ID` for maintenance (each action on its own). */
export function slotKey (kind: JobKind, id: string): string { return DESTINATION_KINDS.includes (kind) ? id : kind + ':' + id; }
/** Progress of one running create: sent at most once per interval (the latest value), saved now and then. */
interface LiveProgress { progress: BackupProgress; sentAt: number; savedAt: number; timer?: ReturnType<typeof setTimeout>; saveTimer?: ReturnType<typeof setTimeout> }

export class BackupService {
    /** One promise chain per lane. */
    private lanes = new Map<readonly JobKind[], Promise<unknown>> ([[BACKUP_LANE, Promise.resolve ()], [MAINTENANCE_LANE, Promise.resolve ()]]);
    private timer?: ReturnType<typeof setInterval>;
    private controllers = new Map<string, AbortController> ();
    private stopped = false;
    private prunedAt = 0;
    private publishedSchedule = '';
    private problems = new Set<string> ();
    private live = new Map<string, LiveProgress> ();
    /** Repository IDs being saved; `idle` waits for them. */
    private recordings: Promise<unknown> = Promise.resolve ();
    constructor (readonly store: ManagementStore, readonly state: StateStore, private execute: BackupExecutor, private options: ServiceOptions = {}) {}

    private now (): Date { return this.options.clock?.() ?? new Date (); }
    private laneOf (kind: JobKind): readonly JobKind[] { return MAINTENANCE_LANE.includes (kind) ? MAINTENANCE_LANE : BACKUP_LANE; }

    /**
     * The newest jobs of this service before `before`, oldest first; the first page also contains every
     * active one. Queued jobs say which job they wait for, as each lane executes one at a time.
     */
    runs ({ before, limit = 100, targets = null, kinds = targets === null ? SERVICE_KINDS : DESTINATION_KINDS, visible = () => true }: RunPage = {}): JobView[] {
        const jobs = this.state.jobs ({ kinds, targets, before, limit }).filter (visible);
        const active = this.state.activeJobs (SERVICE_KINDS);
        if (before === undefined) {
            const ids = new Set (jobs.map (job => job.id));
            jobs.unshift (...active.filter (job => !ids.has (job.id) && kinds.includes (job.kind) && (!targets || targets.includes (job.target)) && visible (job)));
            jobs.sort ((a, b) => a.queuedAt < b.queuedAt ? -1 : a.queuedAt > b.queuedAt ? 1 : 0);
        }
        return jobs.map (job => this.present (job, active));
    }
    run (id: string): JobView | undefined {
        const job = this.state.job (id);
        return job && SERVICE_KINDS.includes (job.kind) ? this.present (job) : undefined;
    }
    /** A job as the API shows it: a queued service job says which job of its lane it waits for; a running backup has its live progress. */
    present (job: Job, active = this.state.activeJobs (SERVICE_KINDS)): JobView {
        const view = jobView (job);
        if (!SERVICE_KINDS.includes (job.kind)) return view;
        const lane = this.laneOf (job.kind);
        const current = active.find (item => lane.includes (item.kind) && (item.state === 'running' || item.state === 'waiting'));
        if (current && view.state === 'queued') view.message = 'Queued until ' + (current.destinationName ?? current.kind + ' ' + current.target) + ' (' + current.state + ') has finished';
        const live = this.live.get (job.id);
        if (live && activeJob (job)) view.progress = live.progress;
        return view;
    }
    /** A backup or index refresh of the destination is queued or running. */
    busy (destinationId: string): boolean { return this.state.hasActive (destinationId, DESTINATION_KINDS); }
    /** An initialization, check or compaction of the repository is queued or running. */
    repositoryBusy (repositoryId: string): boolean { return this.state.hasActive (repositoryId, REPOSITORY_KINDS); }
    /** The next scheduled run of each destination; null when it does not run on schedule (or its schedule cannot be computed). */
    nextRuns (now = this.now ()): Record<string, string | null> {
        return Object.fromEntries (destinationPlans (this.store.snapshot ()).map (plan => {
            if (!scheduled (plan)) return [plan.id, null];
            try { return [plan.id, nextOccurrence (plan.schedule, now).toISOString ()]; }
            catch (error) { this.problem (plan.id, error); return [plan.id, null]; }
        }));
    }
    /** Logs a destination the scheduler cannot handle, once per distinct problem: the others go on. */
    private problem (destination: string, error: unknown): void {
        const text = 'Scheduler: destination ' + destination + ': ' + (error instanceof Error ? error.message : String (error));
        if (this.problems.has (text)) return;
        this.problems.add (text);
        console.error (text);
    }

    /**
     * Queues a run of a destination (a backup, or an index refresh for external sources) or a job of a
     * repository: its initialization, check or compaction. The job keeps the configuration and passphrases of now.
     */
    enqueue (id: string, action: ServiceAction = 'backup', options: EnqueueOptions = {}): JobView {
        if (this.stopped) throw Object.assign (Error ('Backup service is stopping'), { status: 503 });
        const now = options.now ?? this.now ();
        const document = this.store.snapshot ();
        const passphrase = (credential: string) => this.store.passphrase (credential);
        let plan: ExecutionPlan;
        let destination: DestinationPlan | undefined;
        let details: JobDetails | undefined;
        let source: { id: string; name: string } | undefined;
        if (action === 'cleanup') {
            const found = document.sources.find (item => item.id === id);
            if (!found) throw Object.assign (Error ('Unknown source'), { status: 404 });
            const keepDays = found.restore.keepDays;
            if (keepDays === 0) throw conflict ('Source ' + id + ' keeps restore folders; set keepDays to remove old ones');
            source = { id: found.id, name: found.name };
            const folders = this.state.restoresToClean (id, new Date (now.getTime () - keepDays * DAY_MS).toISOString ())
                .map (cleanupFolder).filter (folder => folder !== undefined);
            plan = { kind: 'cleanup', source, root: path.resolve (found.restore.directory), keepDays, folders };
        } else if (action === 'backup') {
            const found = destinationPlan (document, id);
            if (!found) throw Object.assign (Error ('Unknown destination'), { status: 404 });
            if (found.origin.type === 'external' && !found.index) throw conflict ('Destination ' + id + ' keeps no restore index; enable its index to refresh it');
            destination = withSecrets (found, passphrase);
            plan = destination.origin.type === 'external' ? { kind: 'index', destination } : { kind: 'backup', destination };
            details = { repository: destination.repository.id };
        } else {
            const found = repositoryPlan (document, id);
            if (!found) throw Object.assign (Error ('Unknown repository'), { status: 404 });
            const repository = withSecrets ({ repository: found }, passphrase).repository ?? found;
            if (action === 'check') {
                const verifyData = options.verifyData ?? document.repositories.find (item => item.id === id)?.maintenance.verifyData ?? false;
                plan = { kind: 'check', repository, verifyData };
                details = { verifyData };
            } else plan = { kind: action, repository };
        }
        const kind = plan.kind;
        const { slot } = options;
        const origin = options.origin ?? (slot ? 'scheduled' : 'manual');
        const job: Job = { id: randomUUID (), kind, target: id, origin, requestedBy: options.requestedBy, state: 'queued', queuedAt: now.toISOString (),
            message: options.message ?? 'Queued', slot, details };
        if (destination) Object.assign (job, { sourceId: destination.sourceId, sourceName: destination.sourceName, destinationName: destination.name });
        if (source) Object.assign (job, { sourceId: source.id, sourceName: source.name });
        if (kind === 'backup') job.archive = id + '-' + archiveTimestamp (now);
        for (const key of ['requestedBy', 'slot', 'details'] as const) if (job[key] === undefined) delete job[key];
        this.state.transaction (() => {
            if (kind === 'backup' || kind === 'index' ? this.busy (id) : this.state.hasActive (id, [kind])) {
                throw conflict (kind === 'initialize' ? 'This repository is already being initialized' : kind === 'check' ? 'This repository is already being checked'
                    : kind === 'compact' ? 'This repository is already being compacted' : 'This destination is already queued or running');
            }
            if (slot && !this.state.claimSlot (slotKey (kind, id), slot, origin === 'catch-up' ? 'caught-up' : 'queued', job.id)) throw conflict ('Scheduled time already claimed');
            // Archive names have second precision; retain uniqueness for rapid manual runs.
            const last = kind === 'backup' ? this.state.lastArchive (id) : undefined;
            if (last && job.archive && last >= job.archive) {
                const date = last.slice (id.length + 1).replace (/^(....-..-..)-(..)(..)(..)$/, '$1T$2:$3:$4Z');
                job.archive = id + '-' + archiveTimestamp (new Date (Date.parse (date) + 1000));
            }
            this.state.putJob (job);
        });
        const view = jobView (job);
        const run: RunRef = job.archive === undefined ? { id: job.id } : { id: job.id, archive: job.archive };
        const timeoutMinutes = destination?.timeoutMinutes ?? FIXED_TIMEOUT_MINUTES[kind] ?? 720;
        const repository = planRepository (plan);
        const controller = new AbortController ();
        this.controllers.set (job.id, controller);
        const lane = this.laneOf (kind);
        const work = (this.lanes.get (lane) ?? Promise.resolve ()).catch (() => {}).then (async () => {
            let statistics: BackupStatistics | undefined;
            let note: string | undefined;
            const timeout = new AbortController ();
            let timer: ReturnType<typeof setTimeout> | undefined;
            // Set when the time limit passed while only optional work ran: that work stops, the run keeps its result.
            let optional = false, optionalTimedOut = false;
            const cleanup = { removed: [] as string[], missing: 0 };
            const finish = (state: JobState, message: string, exitCode?: number) => {
                // A check and its repository's result are saved together, or neither.
                const finished = this.state.transaction (() => {
                    const saved = this.state.updateJob (job.id, current => {
                        Object.assign (current, { state, message, exitCode, finishedAt: this.now ().toISOString (), statistics });
                        if (kind === 'cleanup') current.details = { ...cleanup };
                        // Progress only describes a running create; the statistics replace it.
                        delete current.waitingSince; delete current.retryAt; delete current.progress;
                    });
                    if (kind === 'check' && repository && saved) this.state.recordCheck (repository.id, repository.location, saved);
                    return saved;
                });
                if (kind === 'cleanup' && finished && state !== 'cancelled') {
                    this.state.audit ('system', 'restore.cleanup', id, { job: job.id, removed: cleanup.removed.length, folders: cleanup.removed.slice (0, 100), missing: cleanup.missing });
                }
            };
            const cleaned = (folder: CleanupFolder, outcome: CleanupOutcome) => {
                if (outcome === 'removed') cleanup.removed.push (folder.directory);
                if (outcome === 'missing') cleanup.missing++;
                // Each restore folder is handled once.
                this.state.updateJob (folder.job, restore => { restore.details = { ...restore.details, cleanedAt: this.now ().toISOString () }; });
            };
            const secret = repository?.credential?.passphrase;
            try {
                if (this.stopped) { finish ('interrupted', INTERRUPTED[kind]); return; }
                if (controller.signal.aborted) { finish ('cancelled', 'Cancelled before starting'); return; }
                this.update (job.id, { state: 'running', message: 'Running', startedAt: this.now ().toISOString () });
                const expectedFiles = kind === 'backup' ? this.state.lastFileCount (id, destination?.repository.id) : undefined;
                const signal = AbortSignal.any ([controller.signal, timeout.signal]);
                // The timeout starts when the run first holds its repository, not while it waits for it.
                const started = () => {
                    timer ??= setTimeout (() => { optionalTimedOut = optional; timeout.abort (Error ('Timed out')); }, timeoutMinutes * (this.options.minuteMs ?? 60000));
                };
                const waitUntil = slot && destination ? nextOccurrence (destination.schedule, new Date (Math.max (Date.parse (slot), now.getTime ()))).getTime () : undefined;
                const code = await this.execute (plan, run, signal, {
                    record: value => { statistics = value; },
                    repositories: document.repositories.map (item => item.location),
                    report: update => { this.update (job.id, { waitingSince: undefined, retryAt: undefined, ...update }); },
                    started, waitUntil,
                    progress: value => { this.progressed (job, value, expectedFiles); },
                    stage: report => { this.recordStage (job.id, report); },
                    recordBorgId: borgId => { if (destination) this.recordBorgId (destination, borgId); },
                    recordSize: bytes => { if (repository) this.recordSize (repository.id, repository.location, bytes); },
                    note: message => { note = message; }, cleaned,
                    optional: () => { optional = true; },
                    indexCost: (format, cost) => {
                        this.updateJob (job.id, current => {
                            const index = { ...current.details?.index };
                            index[format] = cost;
                            current.details = { ...current.details, index };
                        });
                    }
                });
                const [succeeded, warned, failed] = OUTCOME[kind];
                if (timeout.signal.aborted && !optionalTimedOut) finish ('cancelled', 'Timed out after ' + String (timeoutMinutes) + ' minutes', code);
                // Stopped by a server shutdown, not by a user.
                else if (controller.signal.aborted && this.stopped) finish ('interrupted', INTERRUPTED[kind], code);
                else if (controller.signal.aborted) finish ('cancelled', 'Cancelled', code);
                // A check that found problems failed, even though Borg calls it a warning.
                else if (code === 0) finish ('done', note ?? succeeded, code);
                else if (code === 1 && kind !== 'check') finish ('warning', note ?? warned, code);
                else finish ('error', code === 1 ? warned : failed, code);
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Job failed';
                const redacted = secret ? message.replaceAll (secret, '[redacted]') : message;
                if (error instanceof Error && error.name === 'WaitExpired') finish ('skipped', redacted);
                else if (timeout.signal.aborted) finish ('cancelled', 'Timed out after ' + String (timeoutMinutes) + ' minutes', 2);
                else if (controller.signal.aborted && this.stopped) finish ('interrupted', INTERRUPTED[kind], 2);
                else finish (controller.signal.aborted ? 'cancelled' : 'error', controller.signal.aborted ? 'Cancelled' : redacted, 2);
            } finally {
                if (timer) clearTimeout (timer);
                clearTimeout (this.live.get (job.id)?.timer);
                clearTimeout (this.live.get (job.id)?.saveTimer);
                this.live.delete (job.id);
                this.controllers.delete (job.id);
            }
        });
        this.lanes.set (lane, work);
        // Observe persistence failures without allowing an unhandled background rejection.
        void work.catch ((error: unknown) => { console.error ('Backup service failure', error); });
        return view;
    }
    private recordSize (id: string, location: string, bytes: number): void {
        try {
            this.state.updateRepositoryStatus (id, location, status => { status.sizeBytes = bytes; status.sizeAt = this.now ().toISOString (); });
        } catch (error) { console.error ('Cannot record the repository size', error); }
    }
    /** Records Borg's repository ID the first time a backup reports it, unless the repository was changed meanwhile. */
    private recordBorgId (plan: DestinationPlan, borgId: string): void {
        this.recordings = this.recordings.then (() => this.store.update (draft => {
            const repository = draft.repositories.find (item => item.id === plan.repository.id);
            if (repository && repository.borgId === undefined && repository.location === plan.repository.location) repository.borgId = borgId;
        })).catch ((error: unknown) => { console.error ('Cannot record the repository ID', error); });
    }
    private update (id: string, fields: Partial<Pick<Job, 'state' | 'message' | 'startedAt' | 'waitingSince' | 'retryAt'>>): void {
        this.updateJob (id, current => {
            Object.assign (current, fields);
            for (const key of ['waitingSince', 'retryAt'] as const) if (current[key] === undefined) delete current[key];
        });
    }
    /**
     * The newest progress of a create: kept in memory, sent as a `progress` event at most once per
     * interval, saved to the job every 30 s. `percent` compares with the last successful backup.
     */
    private progressed (job: Job, value: CreateProgress, expectedFiles: number | undefined): void {
        const progress: BackupProgress = expectedFiles ? { ...value, expectedFiles, percent: Math.min (99, Math.floor (value.files * 100 / expectedFiles)) } : { ...value };
        const now = Date.now ();
        const live = this.live.get (job.id) ?? { progress, sentAt: 0, savedAt: now };
        live.progress = progress;
        this.live.set (job.id, live);
        const save = () => {
            clearTimeout (live.saveTimer);
            live.saveTimer = undefined;
            live.savedAt = Date.now ();
            this.updateJob (job.id, current => { current.progress = live.progress; });
        };
        const saveWait = live.savedAt + (this.options.progressSaveMs ?? 30000) - now;
        // A sample that is not saved now is saved when the interval is over, even if no other follows (Borg stalls).
        if (saveWait <= 0) save ();
        else live.saveTimer ??= setTimeout (save, saveWait);
        const send = () => {
            live.timer = undefined;
            live.sentAt = Date.now ();
            this.options.events?.emit ({ type: 'progress', id: job.id, target: job.target, progress: live.progress });
        };
        const wait = live.sentAt + (this.options.progressIntervalMs ?? 1000) - now;
        // Sending now supersedes a pending send, which would otherwise repeat this value later (maybe after the run ended).
        if (wait <= 0) { clearTimeout (live.timer); send (); }
        else live.timer ??= setTimeout (send, wait);
    }
    private recordStage (id: string, report: StageReport): void {
        this.updateJob (id, current => {
            const stages = current.stages ?? [];
            if (!report.finished) stages.push ({ name: report.name, startedAt: report.at });
            else {
                const open = [...stages].reverse ().find (stage => stage.name === report.name && stage.finishedAt === undefined);
                if (open) Object.assign (open, { finishedAt: report.at }, report.exitCode === undefined ? {} : { exitCode: report.exitCode });
            }
            current.stages = stages;
        });
    }
    /** Changes an active job; a late report must never revive a finished one. */
    private updateJob (id: string, change: (job: Job) => void): void {
        try {
            this.state.updateJob (id, current => { if (activeJob (current)) change (current); });
        } catch (error) { console.error ('Backup state', error); }
    }
    cancel (id: string): void {
        const controller = this.controllers.get (id);
        if (!controller) throw conflict ('Job is not active');
        controller.abort ();
        this.state.updateJob (id, run => {
            if (run.state === 'queued') { run.state = 'cancelled'; run.message = 'Cancelled before starting'; run.finishedAt = this.now ().toISOString (); }
        });
    }

    /**
     * Queues due slots and records what happened to every slot since the previous check: slots missed
     * while the server was stopped, and slots skipped because the previous run was still active.
     */
    tick (now = this.now ()): void {
        if (this.stopped) return;
        let checked = this.state.meta (CHECKED_UNTIL);
        // The clock went back: from now on, downtime is measured from now again.
        if (checked !== undefined && Date.parse (checked) > now.getTime () + 60000) {
            console.log ('Scheduler: the clock went back from ' + checked + ' to ' + now.toISOString () + '; checking for missed runs from now on');
            this.state.setMeta (CHECKED_UNTIL, now.toISOString ());
            this.state.clampDestinationTimes (now);
            checked = now.toISOString ();
        }
        for (const plan of destinationPlans (this.store.snapshot ())) {
            try { this.schedule (plan, now, checked); }
            catch (error) { this.problem (plan.id, error); }
        }
        if (checked === undefined || Date.parse (checked) < now.getTime ()) this.state.setMeta (CHECKED_UNTIL, now.toISOString ());
        this.publishSchedule (now);
        if (now.getTime () - this.prunedAt >= 3600000) {
            this.prunedAt = now.getTime ();
            const cleanupSources = this.store.snapshot ().sources.filter (source => source.restore.keepDays > 0).map (source => source.id);
            const days = this.options.historyDays?.() ?? 400;
            // Slot records protect against running a slot twice: kept at least 60 days, whatever the history.
            const handles = this.state.prune (new Date (now.getTime () - days * DAY_MS), cleanupSources, new Date (now.getTime () - Math.max (days, SLOT_DAYS) * DAY_MS));
            // A later restore may get the same handle: its log must start empty.
            for (const handle of handles) {
                void fs.rm (path.resolve ('log', handle + '.log'), { force: true }).catch ((error: unknown) => { console.error ('Cannot remove a restore log', error); });
            }
        }
    }
    /** One destination's part of a tick: its due slot, and the slots missed since `checked` (and since its schedule is in effect). */
    private schedule (plan: DestinationPlan, now: Date, checked: string | undefined): void {
        const seen = this.state.observeDestination (plan.id, createHash ('sha256').update (JSON.stringify (plan.schedule)).digest ('hex'), plan.repository.id, now);
        if (!scheduled (plan)) return;
        const due = dueOccurrence (plan.schedule, now)?.toISOString ();
        const pending = due !== undefined && this.state.slotOutcome (plan.id, due) === undefined ? due : undefined;
        // Slots of an earlier schedule were never due under this one.
        if (checked !== undefined) this.recordMissed (plan, now, Math.max (Date.parse (checked), Date.parse (seen.firstSeen), Date.parse (seen.scheduleSince)), pending === undefined);
        if (pending === undefined) return;
        if (this.busy (plan.id)) this.recordSkipped (plan, pending, 'skipped-busy', 'Skipped: the previous run was still active', now);
        else this.enqueue (plan.id, 'backup', { slot: pending, now });
    }
    /** Sends the next run times when they differ from the ones sent last (a slot passed, or the configuration changed). */
    publishSchedule (now = this.now ()): void {
        const nextRuns = this.nextRuns (now);
        const serialized = JSON.stringify (nextRuns);
        if (serialized === this.publishedSchedule) return;
        this.publishedSchedule = serialized;
        this.options.events?.emit ({ type: 'schedule', nextRuns });
    }
    /** Slots after `since` that are no longer due and have no record; the latest may run once as a catch-up. */
    private recordMissed (plan: DestinationPlan, now: Date, since: number, mayCatchUp: boolean): void {
        // Later slots are still inside dueOccurrence's one-minute window.
        const until = now.getTime () - 60000;
        const from = Math.max (since, now.getTime () - MISSED_LOOKBACK_MS);
        if (from >= until) return;
        const missed: Date[] = [];
        for (let slot = nextOccurrence (plan.schedule, new Date (from)); slot.getTime () <= until; slot = nextOccurrence (plan.schedule, slot)) {
            if (this.state.slotOutcome (plan.id, slot.toISOString ()) === undefined) missed.push (slot);
        }
        const latest = missed.at (-1);
        const catchUp = latest && mayCatchUp && now.getTime () - latest.getTime () <= plan.schedule.catchUpHours * 3600000 && !this.busy (plan.id) ? latest : undefined;
        for (const slot of missed) {
            if (slot === catchUp) continue;
            this.recordSkipped (plan, slot.toISOString (), 'missed', 'Missed: the server was not running at ' + slotTime (plan.schedule, slot) + ' (' + plan.schedule.timezone + ')', now);
        }
        if (catchUp) this.enqueue (plan.id, 'backup', { slot: catchUp.toISOString (), origin: 'catch-up', message: 'Catch-up for ' + slotTime (plan.schedule, catchUp), now });
    }
    private recordSkipped (plan: DestinationPlan, slot: string, outcome: 'missed' | 'skipped-busy', message: string, now: Date): void {
        const job: Job = { id: randomUUID (), kind: plan.origin.type === 'external' ? 'index' : 'backup', target: plan.id, sourceId: plan.sourceId, sourceName: plan.sourceName,
            destinationName: plan.name, origin: 'scheduled', state: 'skipped', queuedAt: slot, finishedAt: now.toISOString (), message, slot,
            details: { repository: plan.repository.id } };
        this.state.transaction (() => {
            if (this.state.claimSlot (plan.id, slot, outcome, job.id)) this.state.putJob (job);
        });
    }
    start (): void {
        if (this.timer) return;
        const tick = () => {
            try { this.tick (); } catch (error) { console.error ('Backup scheduler', error); }
        };
        this.timer = setInterval (tick, 10000); this.timer.unref (); tick ();
    }
    async idle (): Promise<void> {
        // A job queued while waiting extends its lane; wait until no lane changes any more.
        for (let lanes = [...this.lanes.values ()]; ; lanes = [...this.lanes.values ()]) {
            await Promise.allSettled (lanes);
            if (lanes.every ((lane, index) => lane === [...this.lanes.values ()][index])) break;
        }
        await this.recordings;
    }
    async stop (): Promise<void> {
        this.stopped = true;
        if (this.timer) clearInterval (this.timer);
        for (const controller of this.controllers.values ()) controller.abort ();
        await this.idle ();
    }
}
