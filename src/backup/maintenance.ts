import { borg1 } from '../bot/borg';
import type { Borg } from '../bot/borg';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { Temporal } from '@js-temporal/polyfill';
import { dueOccurrence } from './backup-schedule';
import { OutputTail, command, credentialEnvironment } from './backup-process';
import { slotKey } from './backup-runtime';
import type { BackupService } from './backup-runtime';
import type { RepositoryPlan } from '../config/destinations';
import type { ManagementStore } from '../config/management-store';
import type { Repository } from '../config/management-schema';
import type { RepositoryStatus, StateStore } from '../state/state-store';
import { FINISHED } from '../monitoring/health';
import type { Config } from '../types';

/** Free space of the file system that holds a local repository; `outdated`: the last reading failed, this is the one before. */
export interface SpaceInfo { freeBytes: number; totalBytes: number; at: string; outdated?: true }
export type StatFs = (location: string) => Promise<{ bavail: number; blocks: number; bsize: number }>;
export interface MaintenanceOptions {
    config: () => Config;
    clock?: () => Date;
    /** Timezone of `maintenance_time` (default: the server's). */
    timezone?: string;
    /** File system statistics; tests inject them. */
    statfs?: StatFs;
    /** A location whose statistics take longer is given up for this round (default 10 s). */
    statfsTimeoutMs?: number;
}
/** What needs an administrator's attention about a repository. */
export interface RepositoryHealth {
    status: RepositoryStatus;
    space?: SpaceInfo;
    /** The last check failed, or did not complete (timed out, interrupted). */
    checkFailed: boolean;
    checkOverdue: boolean;
    lowDisk: boolean;
    keyNotExported: boolean;
}

const DAY_MS = 24 * 3600000;
/** Free space is read at most this often. */
export const SPACE_INTERVAL_MS = 10 * 60000;
const KEY_EXPORT_TIMEOUT_MS = 60000;
const STATFS_TIMEOUT_MS = 10000;

function localDate (iso: string, timezone: string): Temporal.PlainDate {
    return Temporal.Instant.from (iso).toZonedDateTimeISO (timezone).toPlainDate ();
}
/**
 * Scheduled checks are due by calendar day, counted from the day the last check's Borg check started (not
 * when it was queued, as it may have waited long); a check that ran long still counts for that day.
 */
export function checkDue (repository: Repository, status: RepositoryStatus, slot: Date, timezone: string): boolean {
    const days = repository.maintenance.checkEveryDays;
    if (days === 0) return false;
    const last = status.lastCheckStartedAt ?? status.lastCheckQueuedAt;
    if (last === undefined) return true;
    return Temporal.PlainDate.compare (localDate (last, timezone).add ({ days }), localDate (slot.toISOString (), timezone)) <= 0;
}
/**
 * Health of a repository: a failed or incomplete last check, a check overdue by more than a day (counted
 * from the last check, or from when checks were enabled) unless a check is running (`checking`: its Borg
 * check started; a queued one does not count), little free space, an encrypted key never exported.
 */
export function repositoryHealth (repository: Repository, input: { status: RepositoryStatus; space?: SpaceInfo; checking: boolean; encrypted: boolean; lowDiskPercent: number; now: Date }): RepositoryHealth {
    const { status, space, now } = input;
    const days = repository.maintenance.checkEveryDays;
    const reference = status.lastCheckAt ?? status.checkingSince;
    const health: RepositoryHealth = { status,
        checkFailed: status.lastCheckResult === 'failed' || status.lastCheckResult === 'incomplete',
        checkOverdue: days > 0 && !input.checking && reference !== undefined && now.getTime () - Date.parse (reference) > (days + 1) * DAY_MS,
        lowDisk: space !== undefined && input.lowDiskPercent > 0 && space.totalBytes > 0 && space.freeBytes * 100 < space.totalBytes * input.lowDiskPercent,
        keyNotExported: input.encrypted && repository.keyExportedAt === null };
    if (space) health.space = space;
    return health;
}

/**
 * Maintenance: at `maintenance_time` (server time) it queues the repository checks that are due, on Sundays
 * weekly compactions, and the removal of restore folders older than their source's `keepDays`. It also
 * keeps the free space of local repositories (read every 10 minutes).
 */
export class Maintenance {
    private timer?: ReturnType<typeof setInterval>;
    private spaces = new Map<string, SpaceInfo> ();
    /** Locations whose statistics were asked for and did not answer yet (a hung mount): not asked again meanwhile. */
    private probing = new Set<string> ();
    private spaceAt?: number;
    private refreshing?: Promise<void>;
    constructor (private store: ManagementStore, private state: StateStore, private service: BackupService, private options: MaintenanceOptions) {}

    private now (): Date { return this.options.clock?.() ?? new Date (); }
    get timezone (): string { return this.options.timezone ?? Intl.DateTimeFormat ().resolvedOptions ().timeZone; }

    tick (now = this.now ()): void {
        this.trackChecks (now);
        const slot = dueOccurrence ({ frequency: 'daily', timezone: this.timezone, times: [this.options.config ().maintenance_time],
            weekdays: [1, 2, 3, 4, 5, 6, 7], monthdays: [1], catchUpHours: 0 }, now);
        // A slot missed while the server was not running is not caught up: maintenance waits for the next quiet time.
        // Within the slot's minute every tick tries what is not claimed yet, so a job that could not be queued is tried again.
        if (slot) this.maintain (slot, now);
        if (this.spaceAt === undefined || now.getTime () - this.spaceAt >= SPACE_INTERVAL_MS) {
            this.spaceAt = now.getTime ();
            void this.refreshSpace ().catch ((error: unknown) => { console.error ('Free space', error); });
        }
    }
    /**
     * Remembers since when scheduled checks are enabled, the reference for "overdue" before the first check,
     * and records checks the server found interrupted at its start (after a crash) as incomplete.
     */
    private trackChecks (now: Date): void {
        for (const repository of this.store.snapshot ().repositories) {
            const enabled = repository.maintenance.checkEveryDays > 0;
            let status = this.state.repositoryStatus (repository.id, repository.location);
            const last = this.state.latestJob (repository.id, ['check'], FINISHED);
            if (last?.state === 'interrupted' && last.id !== status.lastCheckJob && (status.lastCheckQueuedAt === undefined || last.queuedAt > status.lastCheckQueuedAt)) {
                this.state.recordCheck (repository.id, repository.location, last);
                status = this.state.repositoryStatus (repository.id, repository.location);
            }
            if (enabled === (status.checkingSince !== undefined)) continue;
            this.state.updateRepositoryStatus (repository.id, repository.location, current => {
                if (enabled) current.checkingSince = now.toISOString (); else delete current.checkingSince;
            });
        }
    }
    private maintain (slot: Date, now: Date): void {
        const sunday = localDate (slot.toISOString (), this.timezone).dayOfWeek === 7;
        const document = this.store.snapshot ();
        // Queued and waiting jobs prevent duplicates; each action claims the slot together with its job.
        const open = (action: 'check' | 'compact' | 'cleanup', id: string) =>
            !this.state.hasActive (id, [action]) && this.state.slotOutcome (slotKey (action, id), slot.toISOString ()) === undefined;
        for (const repository of document.repositories) {
            const status = this.state.repositoryStatus (repository.id, repository.location);
            if (checkDue (repository, status, slot, this.timezone) && open ('check', repository.id)) this.queue (repository.id, 'check', slot, now);
            if (sunday && repository.maintenance.compact === 'weekly' && open ('compact', repository.id)) this.queue (repository.id, 'compact', slot, now);
        }
        // Daily, and only when there is something to remove.
        for (const source of document.sources) {
            const days = source.restore.keepDays;
            if (days === 0 || !open ('cleanup', source.id)) continue;
            if (this.state.restoresToClean (source.id, new Date (now.getTime () - days * DAY_MS).toISOString ()).length) this.queue (source.id, 'cleanup', slot, now);
        }
    }
    private queue (id: string, action: 'check' | 'compact' | 'cleanup', slot: Date, now: Date): void {
        try { this.service.enqueue (id, action, { origin: 'scheduled', slot: slot.toISOString (), now }); }
        catch (error) { console.error ('Cannot queue the ' + action + ' of ' + id, error instanceof Error ? error.message : error); }
    }

    /** Reads the free space of every local repository (the file system holding its directory), each on its own. */
    refreshSpace (): Promise<void> {
        this.refreshing ??= (async () => {
            const locations = new Set (this.store.snapshot ().repositories.map (repository => repository.location).filter (location => path.isAbsolute (location)));
            await Promise.all ([...locations].map (location => this.probe (location)));
            for (const location of this.spaces.keys ()) if (!locations.has (location)) this.spaces.delete (location);
        }) ().finally (() => { this.refreshing = undefined; });
        return this.refreshing;
    }
    /**
     * Reads one location, giving up after 10 seconds. Without an answer (not mounted, a hung mount) the last
     * reading stays, marked outdated, so low disk space is not reported as solved by an unknown value.
     */
    private async probe (location: string): Promise<void> {
        const keep = () => {
            const last = this.spaces.get (location);
            if (last) this.spaces.set (location, { ...last, outdated: true });
        };
        if (this.probing.has (location)) { keep (); return; }
        const statfs: StatFs = this.options.statfs ?? (target => fs.statfs (target));
        this.probing.add (location);
        const call = statfs (location).finally (() => { this.probing.delete (location); });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never> ((_resolve, reject) => {
            timer = setTimeout (() => { reject (Error ('statfs timed out')); }, this.options.statfsTimeoutMs ?? STATFS_TIMEOUT_MS);
            timer.unref ();
        });
        try {
            const stats = await Promise.race ([call, timeout]);
            this.spaces.set (location, { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize, at: this.now ().toISOString () });
        } catch {
            keep ();
            void call.catch (() => {});
        } finally { clearTimeout (timer); }
    }
    space (location: string): SpaceInfo | undefined { return this.spaces.get (location); }
    health (repository: Repository, now = this.now ()): RepositoryHealth {
        const space = this.space (repository.location);
        return repositoryHealth (repository, { status: this.state.repositoryStatus (repository.id, repository.location), ...space ? { space } : {},
            checking: this.state.activeJobs (['check']).some (job => job.target === repository.id && job.stages?.some (stage => stage.name === 'check') === true),
            lowDiskPercent: this.options.config ().low_disk_percent, now,
            encrypted: repository.credential !== undefined && this.store.hasPassphrase (repository.credential) });
    }

    start (): void {
        if (this.timer) return;
        const tick = () => {
            try { this.tick (); } catch (error) { console.error ('Maintenance scheduler', error); }
        };
        this.timer = setInterval (tick, 10000); this.timer.unref (); tick ();
    }
    /** Readings of free space only change memory: a hung one is not waited for. */
    stop (): Promise<void> {
        if (this.timer) clearInterval (this.timer);
        this.timer = undefined;
        return Promise.resolve ();
    }
}

/** `borg key export` of a repository: the key on success, Borg's message otherwise (with the passphrase redacted). */
export async function exportKey (repository: RepositoryPlan, timeoutMs = KEY_EXPORT_TIMEOUT_MS, borg: Borg = borg1): Promise<{ key: string } | { error: string }> {
    const stdout: Buffer[] = [];
    let size = 0;
    const stderr = new OutputTail (4096);
    const discard = new Writable ({ write (_chunk, _encoding, callback) { callback (); } });
    let code: number;
    try {
        code = await command ('borg', borg.command (repository.location, ['key', 'export']), discard, { env: credentialEnvironment (repository.credential), signal: AbortSignal.timeout (timeoutMs),
            onStdout: chunk => { size += chunk.length; if (size <= 1024 * 1024) stdout.push (chunk); }, onStderr: stderr.push, pipeStderr: false });
    } catch (error) { return { error: error instanceof Error ? error.message : 'Borg could not be started' }; }
    const secret = repository.credential?.passphrase;
    const redact = (text: string) => secret ? text.replaceAll (secret, '[redacted]') : text;
    if (code !== 0 || size > 1024 * 1024) return { error: redact (stderr.text.trim ().split ('\n').filter (line => line.trim ()).slice (-3).join (' ')) || 'exit code ' + String (code) };
    return { key: Buffer.concat (stdout).toString ('utf8') };
}
