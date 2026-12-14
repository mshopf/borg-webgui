import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { Temporal } from '@js-temporal/polyfill';
import { dueOccurrence } from './backup-schedule';
import { OutputTail, command, credentialEnvironment } from './backup-process';
import type { BackupService } from './backup-runtime';
import type { RepositoryPlan } from './destinations';
import type { ManagementStore } from './management-store';
import type { Repository } from './management-schema';
import type { RepositoryStatus, StateStore } from './state-store';
import type { Config } from './types';

/** Free space of the file system that holds a local repository. */
export interface SpaceInfo { freeBytes: number; totalBytes: number; at: string }
export type StatFs = (location: string) => Promise<{ bavail: number; blocks: number; bsize: number }>;
export interface MaintenanceOptions {
    config: () => Config;
    clock?: () => Date;
    /** Timezone of `maintenance_time` (default: the server's). */
    timezone?: string;
    /** File system statistics; tests inject them. */
    statfs?: StatFs;
}
/** What needs an administrator's attention about a repository. */
export interface RepositoryHealth {
    status: RepositoryStatus;
    space?: SpaceInfo;
    checkFailed: boolean;
    checkOverdue: boolean;
    lowDisk: boolean;
    keyNotExported: boolean;
}

const DAY_MS = 24 * 3600000;
/** Free space is read at most this often. */
export const SPACE_INTERVAL_MS = 10 * 60000;
const MAINTENANCE_SLOT = 'maintenance_slot';
const KEY_EXPORT_TIMEOUT_MS = 60000;

function localDate (iso: string, timezone: string): Temporal.PlainDate {
    return Temporal.Instant.from (iso).toZonedDateTimeISO (timezone).toPlainDate ();
}
/** Scheduled checks are due by calendar day, so a check that ran long still counts for the day it started. */
export function checkDue (repository: Repository, status: RepositoryStatus, slot: Date, timezone: string): boolean {
    const days = repository.maintenance.checkEveryDays;
    if (days === 0) return false;
    if (status.lastCheckQueuedAt === undefined) return true;
    return Temporal.PlainDate.compare (localDate (status.lastCheckQueuedAt, timezone).add ({ days }), localDate (slot.toISOString (), timezone)) <= 0;
}
/**
 * Health of a repository: a failed last check, a check overdue by more than a day (counted from the
 * last check, or from when checks were enabled), little free space, an encrypted key never exported.
 */
export function repositoryHealth (repository: Repository, input: { status: RepositoryStatus; space?: SpaceInfo; checking: boolean; encrypted: boolean; lowDiskPercent: number; now: Date }): RepositoryHealth {
    const { status, space, now } = input;
    const days = repository.maintenance.checkEveryDays;
    const reference = status.lastCheckAt ?? status.checkingSince;
    const health: RepositoryHealth = { status,
        checkFailed: status.lastCheckResult === 'failed',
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
        if (slot && this.state.meta (MAINTENANCE_SLOT) !== slot.toISOString ()) {
            this.state.setMeta (MAINTENANCE_SLOT, slot.toISOString ());
            this.maintain (slot, now);
        }
        if (this.spaceAt === undefined || now.getTime () - this.spaceAt >= SPACE_INTERVAL_MS) {
            this.spaceAt = now.getTime ();
            void this.refreshSpace ().catch ((error: unknown) => { console.error ('Free space', error); });
        }
    }
    /** Remembers since when scheduled checks are enabled, the reference for "overdue" before the first check. */
    private trackChecks (now: Date): void {
        for (const repository of this.store.snapshot ().repositories) {
            const enabled = repository.maintenance.checkEveryDays > 0;
            const status = this.state.repositoryStatus (repository.id, repository.location);
            if (enabled === (status.checkingSince !== undefined)) continue;
            this.state.updateRepositoryStatus (repository.id, repository.location, current => {
                if (enabled) current.checkingSince = now.toISOString (); else delete current.checkingSince;
            });
        }
    }
    private maintain (slot: Date, now: Date): void {
        const sunday = localDate (slot.toISOString (), this.timezone).dayOfWeek === 7;
        const document = this.store.snapshot ();
        for (const repository of document.repositories) {
            const status = this.state.repositoryStatus (repository.id, repository.location);
            if (checkDue (repository, status, slot, this.timezone) && !this.state.hasActive (repository.id, ['check'])) this.queue (repository.id, 'check', now);
            if (sunday && repository.maintenance.compact === 'weekly' && !this.state.hasActive (repository.id, ['compact'])) this.queue (repository.id, 'compact', now);
        }
        // Daily, and only when there is something to remove.
        for (const source of document.sources) {
            const days = source.restore.keepDays;
            if (days === 0 || this.state.hasActive (source.id, ['cleanup'])) continue;
            if (this.state.restoresToClean (source.id, new Date (now.getTime () - days * DAY_MS).toISOString ()).length) this.queue (source.id, 'cleanup', now);
        }
    }
    private queue (id: string, action: 'check' | 'compact' | 'cleanup', now: Date): void {
        try { this.service.enqueue (id, action, { origin: 'scheduled', now }); }
        catch (error) { console.error ('Cannot queue the ' + action + ' of ' + id, error instanceof Error ? error.message : error); }
    }

    /** Reads the free space of every local repository (the file system holding its directory). */
    refreshSpace (): Promise<void> {
        this.refreshing ??= (async () => {
            const statfs: StatFs = this.options.statfs ?? (location => fs.statfs (location));
            const locations = new Set (this.store.snapshot ().repositories.map (repository => repository.location).filter (location => path.isAbsolute (location)));
            for (const location of locations) {
                try {
                    const stats = await statfs (location);
                    this.spaces.set (location, { freeBytes: stats.bavail * stats.bsize, totalBytes: stats.blocks * stats.bsize, at: this.now ().toISOString () });
                } catch { this.spaces.delete (location); /* Not created yet, or not mounted. */ }
            }
            for (const location of this.spaces.keys ()) if (!locations.has (location)) this.spaces.delete (location);
        }) ().finally (() => { this.refreshing = undefined; });
        return this.refreshing;
    }
    space (location: string): SpaceInfo | undefined { return this.spaces.get (location); }
    health (repository: Repository, now = this.now ()): RepositoryHealth {
        const space = this.space (repository.location);
        return repositoryHealth (repository, { status: this.state.repositoryStatus (repository.id, repository.location), ...space ? { space } : {},
            checking: this.state.hasActive (repository.id, ['check']), lowDiskPercent: this.options.config ().low_disk_percent, now,
            encrypted: repository.credential !== undefined && this.store.hasPassphrase (repository.credential) });
    }

    start (): void {
        if (this.timer) return;
        const tick = () => {
            try { this.tick (); } catch (error) { console.error ('Maintenance scheduler', error); }
        };
        this.timer = setInterval (tick, 10000); this.timer.unref (); tick ();
    }
    async stop (): Promise<void> {
        if (this.timer) clearInterval (this.timer);
        this.timer = undefined;
        await this.refreshing;
    }
}

/** `borg key export` of a repository: the key on success, Borg's message otherwise (with the passphrase redacted). */
export async function exportKey (repository: RepositoryPlan, timeoutMs = KEY_EXPORT_TIMEOUT_MS): Promise<{ key: string } | { error: string }> {
    const stdout: Buffer[] = [];
    let size = 0;
    const stderr = new OutputTail (4096);
    const discard = new Writable ({ write (_chunk, _encoding, callback) { callback (); } });
    let code: number;
    try {
        code = await command ('borg', ['key', 'export', '--', repository.location], discard, { env: credentialEnvironment (repository.credential), signal: AbortSignal.timeout (timeoutMs),
            onStdout: chunk => { size += chunk.length; if (size <= 1024 * 1024) stdout.push (chunk); }, onStderr: stderr.push, pipeStderr: false });
    } catch (error) { return { error: error instanceof Error ? error.message : 'Borg could not be started' }; }
    const secret = repository.credential?.passphrase;
    const redact = (text: string) => secret ? text.replaceAll (secret, '[redacted]') : text;
    if (code !== 0 || size > 1024 * 1024) return { error: redact (stderr.text.trim ().split ('\n').filter (line => line.trim ()).slice (-3).join (' ')) || 'exit code ' + String (code) };
    return { key: Buffer.concat (stdout).toString ('utf8') };
}
