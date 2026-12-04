import { randomUUID } from 'node:crypto';
import type { ManagementStore } from './management-store';
import type { BackupDefinition, BackupCredential } from './management-schema';
import { archiveTimestamp, dueOccurrence, nextOccurrence, slotTime } from './backup-schedule';
import { activeJob } from './state-store';
import type { BackupProgress, BackupStatistics, Job, JobKind, JobOrigin, JobStage, JobState, StateStore } from './state-store';
import type { CreateProgress } from './borg-log';
import type { EventBus } from './events';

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

/** A backup or initialization job as the API and UI see it. */
export interface BackupRun {
    id: string;
    backupId: string;
    /** Absent for slots that were missed or skipped. */
    archive?: string;
    sourceId?: string;
    sourceName?: string;
    destinationName?: string;
    action: 'backup' | 'initialize';
    origin: JobOrigin;
    requestedBy?: string;
    state: JobState;
    queuedAt: string;
    startedAt?: string;
    finishedAt?: string;
    waitingSince?: string;
    retryAt?: string;
    exitCode?: number;
    message: string;
    slot?: string;
    statistics?: BackupStatistics;
    /** Only while the run is active. */
    progress?: BackupProgress;
    stages?: JobStage[];
}
export type StageName = 'connect' | 'create' | 'prune' | 'compact' | 'index' | 'initialize';
/** A stage started (no `finished`) or ended. */
export interface StageReport { name: StageName; at: string; finished?: true; exitCode?: number }
/** Live state the executor reports while a run is active; "waiting" means it waits for its repository. */
export interface RunUpdate { state: 'waiting' | 'running'; message: string; waitingSince?: string; retryAt?: string }
export interface ExecutionContext {
    record?: (statistics: BackupStatistics) => void;
    /** Repositories of all destinations, for automatic exclusions. */
    repositories?: readonly string[];
    report?: (update: RunUpdate) => void;
    /** Called when the run first holds its repository: the timeout counts from here, not from the queue. */
    started?: () => void;
    /** Epoch milliseconds; a scheduled run gives up waiting for its repository at its next slot. */
    waitUntil?: number;
    progress?: (progress: CreateProgress) => void;
    stage?: (report: StageReport) => void;
}
export type BackupExecutor = (backup: BackupDefinition, credential: BackupCredential | undefined, run: BackupRun & { archive: string }, signal: AbortSignal,
    context: ExecutionContext) => Promise<number>;
export interface EnqueueOptions {
    origin?: JobOrigin;
    /** Scheduled slot (ISO time) this run claims. */
    slot?: string;
    requestedBy?: string;
    message?: string;
    now?: Date;
}
export interface RunPage {
    before?: string;
    limit?: number;
    /** Destinations the caller may see (null: all). */
    targets?: readonly string[] | null;
}

const BACKUP_KINDS: readonly JobKind[] = ['backup', 'initialize'];
const DAY_MS = 24 * 3600000;
/** Missed slots are looked for at most this far back, so an old installation does not produce a flood. */
const MISSED_LOOKBACK_MS = 7 * DAY_MS;
const CHECKED_UNTIL = 'scheduler_checked_until';

function conflict (message: string): Error { return Object.assign (Error (message), { status: 409 }); }
function toRun (job: Job): BackupRun {
    const run: BackupRun & Partial<Job> = { ...job, backupId: job.target, action: job.kind === 'initialize' ? 'initialize' : 'backup' };
    delete run.kind; delete run.target; delete run.params; delete run.handle;
    if (!activeJob (job)) delete run.progress;
    return run;
}
/** Progress of one running create: sent at most once per interval (the latest value), saved now and then. */
interface LiveProgress { progress: BackupProgress; sentAt: number; savedAt: number; timer?: ReturnType<typeof setTimeout> }

export class BackupService {
    private work: Promise<unknown> = Promise.resolve ();
    private timer?: ReturnType<typeof setInterval>;
    private controllers = new Map<string, AbortController> ();
    private stopped = false;
    private prunedAt = 0;
    private publishedSchedule = '';
    private live = new Map<string, LiveProgress> ();
    constructor (readonly store: ManagementStore, readonly state: StateStore, private execute: BackupExecutor, private options: ServiceOptions = {}) {}

    private now (): Date { return this.options.clock?.() ?? new Date (); }

    /**
     * The newest runs before `before`, oldest first; the first page also contains every active run.
     * Queued runs say which run they wait for, as backups execute one at a time.
     */
    runs ({ before, limit = 100, targets = null }: RunPage = {}): BackupRun[] {
        const jobs = this.state.jobs ({ kinds: BACKUP_KINDS, targets, before, limit });
        const active = this.state.activeJobs (BACKUP_KINDS);
        if (before === undefined) {
            const ids = new Set (jobs.map (job => job.id));
            jobs.unshift (...active.filter (job => !ids.has (job.id) && (!targets || targets.includes (job.target))));
            jobs.sort ((a, b) => a.queuedAt < b.queuedAt ? -1 : a.queuedAt > b.queuedAt ? 1 : 0);
        }
        const current = active.find (job => job.state === 'running' || job.state === 'waiting');
        return jobs.map (job => this.present (job, current));
    }
    run (id: string): BackupRun | undefined {
        const job = this.state.job (id);
        return job && BACKUP_KINDS.includes (job.kind) ? this.present (job) : undefined;
    }
    /** A backup or initialization job as the API shows it: a queued run says which run it waits for. */
    present (job: Job, current = this.state.activeJobs (BACKUP_KINDS).find (item => item.state === 'running' || item.state === 'waiting')): BackupRun {
        const run = toRun (job);
        if (current && run.state === 'queued') run.message = 'Queued until ' + (current.destinationName ?? current.target) + ' (' + current.state + ') has finished';
        const live = this.live.get (job.id);
        if (live && activeJob (job)) run.progress = live.progress;
        return run;
    }
    busy (backupId: string): boolean { return this.state.hasActive (backupId, BACKUP_KINDS); }
    nextRuns (now = this.now ()): Record<string, string | null> {
        return Object.fromEntries (this.store.snapshot ().backups.map (backup => [backup.id, backup.enabled ? nextOccurrence (backup.schedule, now).toISOString () : null]));
    }

    enqueue (id: string, action: 'backup' | 'initialize' = 'backup', options: EnqueueOptions = {}): BackupRun {
        if (this.stopped) throw Object.assign (Error ('Backup service is stopping'), { status: 503 });
        const now = options.now ?? this.now ();
        const document = this.store.snapshot ();
        const backup = document.backups.find (item => item.id === id);
        if (!backup) throw Object.assign (Error ('Unknown backup'), { status: 404 });
        const credential = document.credentials.find (item => item.id === backup.credentialId);
        const { slot } = options;
        const origin = options.origin ?? (slot ? 'scheduled' : 'manual');
        const job: Job = { id: randomUUID (), kind: action, target: id, archive: id + '-' + archiveTimestamp (now),
            sourceId: backup.sourceId ?? id, sourceName: backup.sourceName ?? backup.name, destinationName: backup.name,
            origin, requestedBy: options.requestedBy, state: 'queued', queuedAt: now.toISOString (), message: options.message ?? 'Queued', slot };
        if (job.requestedBy === undefined) delete job.requestedBy;
        if (job.slot === undefined) delete job.slot;
        this.state.transaction (() => {
            if (this.busy (id)) throw conflict ('This backup is already queued or running');
            if (slot && !this.state.claimSlot (id, slot, origin === 'catch-up' ? 'caught-up' : 'queued', job.id)) throw conflict ('Scheduled time already claimed');
            // Archive names have second precision; retain uniqueness for rapid manual runs.
            const last = this.state.lastArchive (id);
            if (last && job.archive && last >= job.archive) {
                const date = last.slice (id.length + 1).replace (/^(....-..-..)-(..)(..)(..)$/, '$1T$2:$3:$4Z');
                job.archive = id + '-' + archiveTimestamp (new Date (Date.parse (date) + 1000));
            }
            this.state.putJob (job);
        });
        const archive = job.archive ?? '';
        const run = { ...toRun (job), archive };
        const controller = new AbortController ();
        this.controllers.set (job.id, controller);
        this.work = this.work.catch (() => {}).then (async () => {
            let statistics: BackupStatistics | undefined;
            const timeout = new AbortController ();
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = (state: JobState, message: string, exitCode?: number) => {
                this.state.updateJob (job.id, current => {
                    Object.assign (current, { state, message, exitCode, finishedAt: this.now ().toISOString (), statistics });
                    // Progress only describes a running create; the statistics replace it.
                    delete current.waitingSince; delete current.retryAt; delete current.progress;
                });
            };
            try {
                if (controller.signal.aborted || this.stopped) { finish ('cancelled', 'Cancelled before starting'); return; }
                this.update (job.id, { state: 'running', message: 'Running', startedAt: this.now ().toISOString () });
                const expectedFiles = action === 'backup' ? this.state.lastFileCount (id) : undefined;
                const signal = AbortSignal.any ([controller.signal, timeout.signal]);
                // The timeout starts when the run first holds its repository, not while it waits for it.
                const started = () => {
                    timer ??= setTimeout (() => { timeout.abort (Error ('Timed out')); }, backup.timeoutMinutes * (this.options.minuteMs ?? 60000));
                };
                const waitUntil = slot ? nextOccurrence (backup.schedule, new Date (Math.max (Date.parse (slot), now.getTime ()))).getTime () : undefined;
                const code = await this.execute (backup, credential, run, signal, {
                    record: value => { statistics = value; },
                    repositories: document.backups.map (destination => destination.repository),
                    report: update => { this.update (job.id, { waitingSince: undefined, retryAt: undefined, ...update }); },
                    started, waitUntil,
                    progress: value => { this.progressed (job, value, expectedFiles); },
                    stage: report => { this.recordStage (job.id, report); }
                });
                if (timeout.signal.aborted) finish ('cancelled', 'Timed out after ' + String (backup.timeoutMinutes) + ' minutes', code);
                else if (signal.aborted) finish ('cancelled', 'Cancelled', code);
                else finish (code === 0 ? 'done' : code === 1 ? 'warning' : 'error', code < 2 ? 'Backup operation finished' : 'Backup operation failed; see log', code);
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Backup failed';
                const redacted = credential?.passphrase ? message.replaceAll (credential.passphrase, '[redacted]') : message;
                if (error instanceof Error && error.name === 'WaitExpired') finish ('skipped', redacted);
                else if (timeout.signal.aborted) finish ('cancelled', 'Timed out after ' + String (backup.timeoutMinutes) + ' minutes', 2);
                else finish (controller.signal.aborted ? 'cancelled' : 'error', controller.signal.aborted ? 'Cancelled' : redacted, 2);
            } finally {
                if (timer) clearTimeout (timer);
                clearTimeout (this.live.get (job.id)?.timer);
                this.live.delete (job.id);
                this.controllers.delete (job.id);
            }
        });
        // Observe persistence failures without allowing an unhandled background rejection.
        void this.work.catch ((error: unknown) => { console.error ('Backup service failure', error); });
        return run;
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
        if (now - live.savedAt >= (this.options.progressSaveMs ?? 30000)) {
            live.savedAt = now;
            this.updateJob (job.id, current => { current.progress = progress; });
        }
        const send = () => {
            live.timer = undefined;
            live.sentAt = Date.now ();
            this.options.events?.emit ({ type: 'progress', id: job.id, target: job.target, progress: live.progress });
        };
        const wait = live.sentAt + (this.options.progressIntervalMs ?? 1000) - now;
        if (wait <= 0) send ();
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
        if (!controller) throw conflict ('Run is not active');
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
        const checked = this.state.meta (CHECKED_UNTIL);
        for (const backup of this.store.snapshot ().backups) {
            const firstSeen = this.state.firstSeen (backup.id, now);
            if (!backup.enabled) continue;
            const due = dueOccurrence (backup.schedule, now)?.toISOString ();
            const pending = due !== undefined && this.state.slotOutcome (backup.id, due) === undefined ? due : undefined;
            if (checked !== undefined) this.recordMissed (backup, now, Math.max (Date.parse (checked), Date.parse (firstSeen)), pending === undefined);
            if (pending === undefined) continue;
            if (this.busy (backup.id)) this.recordSkipped (backup, pending, 'skipped-busy', 'Skipped: the previous run was still active', now);
            else this.enqueue (backup.id, 'backup', { slot: pending, now });
        }
        if (checked === undefined || Date.parse (checked) < now.getTime ()) this.state.setMeta (CHECKED_UNTIL, now.toISOString ());
        this.publishSchedule (now);
        if (now.getTime () - this.prunedAt >= 3600000) {
            this.prunedAt = now.getTime ();
            this.state.prune (new Date (now.getTime () - (this.options.historyDays?.() ?? 400) * DAY_MS));
        }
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
    private recordMissed (backup: BackupDefinition, now: Date, since: number, mayCatchUp: boolean): void {
        // Later slots are still inside dueOccurrence's one-minute window.
        const until = now.getTime () - 60000;
        const from = Math.max (since, now.getTime () - MISSED_LOOKBACK_MS);
        if (from >= until) return;
        const missed: Date[] = [];
        for (let slot = nextOccurrence (backup.schedule, new Date (from)); slot.getTime () <= until; slot = nextOccurrence (backup.schedule, slot)) {
            if (this.state.slotOutcome (backup.id, slot.toISOString ()) === undefined) missed.push (slot);
        }
        const latest = missed.at (-1);
        const catchUp = latest && mayCatchUp && now.getTime () - latest.getTime () <= backup.schedule.catchUpHours * 3600000 && !this.busy (backup.id) ? latest : undefined;
        for (const slot of missed) {
            if (slot === catchUp) continue;
            this.recordSkipped (backup, slot.toISOString (), 'missed', 'Missed: the server was not running at ' + slotTime (backup.schedule, slot) + ' (' + backup.schedule.timezone + ')', now);
        }
        if (catchUp) this.enqueue (backup.id, 'backup', { slot: catchUp.toISOString (), origin: 'catch-up', message: 'Catch-up for ' + slotTime (backup.schedule, catchUp), now });
    }
    private recordSkipped (backup: BackupDefinition, slot: string, outcome: 'missed' | 'skipped-busy', message: string, now: Date): void {
        const job: Job = { id: randomUUID (), kind: 'backup', target: backup.id, sourceId: backup.sourceId ?? backup.id, sourceName: backup.sourceName ?? backup.name,
            destinationName: backup.name, origin: 'scheduled', state: 'skipped', queuedAt: slot, finishedAt: now.toISOString (), message, slot };
        this.state.transaction (() => {
            if (this.state.claimSlot (backup.id, slot, outcome, job.id)) this.state.putJob (job);
        });
    }
    start (): void {
        if (this.timer) return;
        const tick = () => {
            try { this.tick (); } catch (error) { console.error ('Backup scheduler', error); }
        };
        this.timer = setInterval (tick, 10000); this.timer.unref (); tick ();
    }
    async idle (): Promise<void> { await this.work; }
    async stop (): Promise<void> {
        this.stopped = true;
        if (this.timer) clearInterval (this.timer);
        for (const controller of this.controllers.values ()) controller.abort ();
        await this.work;
    }
}
