import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, StatementSync } from 'node:sqlite';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';


export const jobKinds = ['backup', 'index', 'initialize', 'restore', 'check', 'compact', 'download', 'cleanup'] as const;
export const jobStates = ['queued', 'waiting', 'running', 'done', 'warning', 'error', 'cancelled', 'interrupted', 'skipped'] as const;
export const jobOrigins = ['manual', 'scheduled', 'catch-up'] as const;
export type JobKind = typeof jobKinds[number];
export type JobState = typeof jobStates[number];
export type JobOrigin = typeof jobOrigins[number];
/** Jobs whose target is a repository ID. */
export const REPOSITORY_KINDS: readonly JobKind[] = ['initialize', 'check', 'compact'];
/** What happened to a scheduled slot: run, rejected while the previous run was active, missed while stopped, or run late. */
export type SlotOutcome = 'queued' | 'skipped-busy' | 'missed' | 'caught-up';
const activeStates: readonly JobState[] = ['queued', 'waiting', 'running'];
/** Jobs that ran (or were stopped); skipped slots never ran. */
export const FINISHED_STATES: readonly JobState[] = ['done', 'warning', 'error', 'interrupted', 'cancelled'];
const FINISHED_SQL = "('done', 'warning', 'error', 'interrupted', 'cancelled')";
/** A finished job that says how its target is: everything but a cancellation by a user (a timeout counts). */
const DECISIVE_SQL = `state IN ${FINISHED_SQL} AND NOT (state = 'cancelled' AND substr (message, 1, 9) <> 'Timed out')`;
/** Jobs without a recorded repository (older rows) count for every repository. */
const REPOSITORY_SQL = `($repository IS NULL OR json_extract (details, '$.repository') IS NULL OR json_extract (details, '$.repository') = $repository)`;
/** Why a job ended as interrupted: the server stopped (on shutdown, or found it active at the next start). */
const RUN_INTERRUPTED = 'Server stopped before this run finished; inspect the repository before retrying';
export const INTERRUPTED: Record<JobKind, string> = { backup: RUN_INTERRUPTED, index: RUN_INTERRUPTED, initialize: RUN_INTERRUPTED, check: RUN_INTERRUPTED,
    compact: RUN_INTERRUPTED, restore: 'Server stopped before this restore finished', download: 'Server stopped during this download',
    cleanup: 'Server stopped before this cleanup finished' };
const sqlText = (text: string) => "'" + text.replaceAll ("'", "''") + "'";

const metric = z.number ().int ().min (0).optional ();
export const backupStatisticsSchema = z.strictObject ({
    originalBytes: metric, compressedBytes: metric, deduplicatedBytes: metric, files: metric
});
export type BackupStatistics = z.infer<typeof backupStatisticsSchema>;
const count = z.number ().int ().min (0);
/** Live state of a running `borg create`. */
export const backupProgressSchema = z.strictObject ({
    files: count, originalBytes: count, compressedBytes: count, deduplicatedBytes: count, path: z.string (), updatedAt: z.string (),
    /** Files of the last successful backup of the same destination, and the share of them seen so far (at most 99). */
    expectedFiles: count.optional (), percent: z.number ().int ().min (0).max (99).optional ()
});
export type BackupProgress = z.infer<typeof backupProgressSchema>;
/** A step of a backup run: connect (pull mode), create, prune, compact, index, or initialize. */
export const jobStageSchema = z.strictObject ({
    name: z.string (), startedAt: z.string (), finishedAt: z.string ().optional (), exitCode: z.number ().int ().optional ()
});
export type JobStage = z.infer<typeof jobStageSchema>;
/** A restore request; `directory` is the folder the request extracts into. */
export const restoreParamsSchema = z.strictObject ({
    archive: z.string (), list: z.array (z.string ()).min (1), short: z.string (), directory: z.string ()
});
export type RestoreParams = z.infer<typeof restoreParamsSchema>;
/**
 * Cost of updating one restore-index format in a run with the SQLite index in shadow mode: wall time of
 * the index processes, the bytes they wrote to storage (`/proc/PID/io` write_bytes; null where unknown),
 * and the file size afterwards (SQLite: with its WAL).
 */
export const indexCostSchema = z.strictObject ({
    ms: count, writeBytes: count.nullable (), fileSize: count.nullable (),
    /** SQLite: rebuilt by converting the bOt file (new, foreign or out of step), or the archives its sync added and removed. */
    converted: z.boolean ().optional (), added: count.optional (), removed: count.optional (),
    /** Why the update failed: bOt fails the run, SQLite only warns. */
    error: z.string ().optional ()
});
export type IndexCost = z.infer<typeof indexCostSchema>;
/** What a job did beyond its statistics. */
export const jobDetailsSchema = z.strictObject ({
    /** Checks: whether the data was verified. */
    verifyData: z.boolean ().optional (),
    /** Backups and index refreshes: the repository (ID) of the destination when queued; health only counts runs of its current one. */
    repository: z.string ().optional (),
    /** Downloads: the selection and the bytes sent. */
    archive: z.string ().optional (), paths: count.optional (), firstPath: z.string ().optional (), bytes: count.optional (),
    /** Restores: when the cleanup handled their folder (removed it, or found it gone). */
    cleanedAt: z.string ().optional (),
    /** Cleanups: the restore folders removed, and how many were already gone. */
    removed: z.array (z.string ()).optional (), missing: count.optional (),
    /** Backups and index refreshes with the SQLite index in shadow mode: the cost of each index format. */
    index: z.strictObject ({ bot: indexCostSchema.optional (), sqlite: indexCostSchema.optional () }).optional ()
});
export type JobDetails = z.infer<typeof jobDetailsSchema>;
/** Runtime facts about a repository, bound to its location: size from `borg create --json` and the last check. */
export const repositoryStatusSchema = z.strictObject ({
    /** Deduplicated, compressed size of all archives (`cache.stats.unique_csize`). */
    sizeBytes: count.optional (), sizeAt: z.string ().optional (),
    lastCheckAt: z.string ().optional (), lastCheckQueuedAt: z.string ().optional (),
    /** When the last check's Borg check started (its `check` stage); the cadence of scheduled checks counts from here. */
    lastCheckStartedAt: z.string ().optional (),
    /** `incomplete`: the last check timed out or was interrupted, which needs attention like a failure. */
    lastCheckResult: z.enum (['ok', 'failed', 'incomplete']).optional (), lastCheckJob: z.string ().optional (),
    /** When scheduled checks were first seen enabled; the reference for "overdue" before the first check. */
    checkingSince: z.string ().optional ()
});
export type RepositoryStatus = z.infer<typeof repositoryStatusSchema>;
/** What a notification is about: its kind, subject and texts, kept while the condition lasts. */
export const notificationDataSchema = z.strictObject ({
    kind: z.string (), level: z.enum (['error', 'warning']), title: z.string (), recovery: z.string (), detail: z.string (),
    subject: z.strictObject ({ type: z.enum (['destination', 'repository', 'source']), id: z.string (), name: z.string (), sourceId: z.string ().optional () }),
    jobId: z.string ().optional ()
});
export type NotificationData = z.infer<typeof notificationDataSchema>;
/**
 * A condition that notifications report: whether it holds now (`active`) and what was last reported
 * (`notified`, at `notifiedAt`); a difference is a message still due. `reported`: its begin reached a
 * channel, so its end is sent, too.
 */
export interface NotificationState { key: string; active: boolean; since: string; notified: boolean; notifiedAt?: string; reported: boolean; data: NotificationData }

/** One unit of work: a backup run, an index refresh, a repository initialization or a restore. */
export interface Job {
    id: string;
    kind: JobKind;
    /** Destination ID (backup, index, restore) or repository ID (initialize). */
    target: string;
    sourceId?: string;
    sourceName?: string;
    destinationName?: string;
    origin: JobOrigin;
    requestedBy?: string;
    state: JobState;
    queuedAt: string;
    startedAt?: string;
    finishedAt?: string;
    waitingSince?: string;
    retryAt?: string;
    message: string;
    exitCode?: number;
    archive?: string;
    slot?: string;
    /** Short restore ID used in log file and restore folder names. */
    handle?: string;
    statistics?: BackupStatistics;
    params?: RestoreParams;
    /** Last saved progress of a backup's create step. */
    progress?: BackupProgress;
    stages?: JobStage[];
    details?: JobDetails;
}
export interface AuditEntry {
    id: number;
    at: string;
    user: string;
    action: string;
    target: string;
    detail: Record<string, unknown>;
}
/** A signed-in browser. Only a SHA-256 hash of the cookie value is stored. */
export interface Session {
    idHash: string;
    user: string;
    created: string;
    lastSeen: string;
    /** Absolute end of the session. */
    expires: string;
    address: string;
    userAgent: string;
    /** Fingerprint of the user's password hash at sign-in; sessions saved before it existed have none and no longer count. */
    credential?: string;
}
/** When the scheduler first saw a destination, and since when its schedule and its repository are in effect. */
export interface DestinationSeen { firstSeen: string; scheduleSince: string; repositorySince: string }
export interface JobQuery {
    kinds: readonly JobKind[];
    /** Restrict to these targets (null: all) ... */
    targets?: readonly string[] | null;
    /** ... or to jobs this user requested. */
    requestedBy?: string;
    /** Only jobs queued before this ISO time. */
    before?: string;
    limit: number;
}
export function activeJob (job: Pick<Job, 'state'>): boolean {
    return activeStates.includes (job.state);
}
/** A job that ran into its time limit (recorded as cancelled, but not by a user). */
export function timedOut (job: Pick<Job, 'state' | 'message'>): boolean { return job.state === 'cancelled' && job.message.startsWith ('Timed out'); }

/** Version 1 of `var/backup-state.json`, imported once. */
const legacyRunSchema = z.strictObject ({
    id: z.string ().uuid (), backupId: z.string (), archive: z.string (),
    sourceId: z.string ().optional (), sourceName: z.string ().optional (), destinationName: z.string ().optional (),
    action: z.enum (['backup', 'initialize']), origin: z.enum (['manual', 'scheduled']),
    state: z.enum (jobStates),
    queuedAt: z.string (), startedAt: z.string ().optional (), finishedAt: z.string ().optional (), waitingSince: z.string ().optional (), retryAt: z.string ().optional (),
    exitCode: z.number ().int ().optional (), message: z.string (), slot: z.string ().optional (),
    statistics: backupStatisticsSchema.optional ()
});
const legacyStateSchema = z.strictObject ({ version: z.literal (1), slots: z.record (z.string (), z.string ()), runs: z.array (legacyRunSchema).max (500) });

const text = z.string ().nullable ().transform (value => value ?? undefined);
const sessionRowSchema = z.object ({
    id_hash: z.string (), user: z.string (), created: z.string (), last_seen: z.string (), expires: z.string (), address: z.string (), user_agent: z.string (),
    credential: text
}).transform (row => defined ({ idHash: row.id_hash, user: row.user, created: row.created, lastSeen: row.last_seen, expires: row.expires,
    address: row.address, userAgent: row.user_agent, credential: row.credential }));
function json<T extends z.ZodType> (schema: T) {
    return z.string ().nullable ().transform ((value): unknown => value === null ? undefined : JSON.parse (value)).pipe (schema.optional ());
}
const destinationSeenSchema = z.object ({ first_seen: z.string (), schedule_hash: z.string ().nullable (), schedule_since: z.string ().nullable (),
    repository: z.string ().nullable (), repository_since: z.string ().nullable () });
const jobRowSchema = z.object ({
    seq: z.number (), id: z.string (), kind: z.enum (jobKinds), target: z.string (),
    source_id: text, source_name: text, destination_name: text, origin: z.enum (jobOrigins), requested_by: text,
    state: z.enum (jobStates), queued_at: z.string (), started_at: text, finished_at: text, waiting_since: text, retry_at: text,
    message: z.string (), exit_code: z.number ().int ().nullable ().transform (value => value ?? undefined),
    archive: text, slot: text, handle: text, statistics: json (backupStatisticsSchema), params: json (restoreParamsSchema),
    progress: json (backupProgressSchema), stages: json (z.array (jobStageSchema)), details: json (jobDetailsSchema)
});
type JobRow = z.infer<typeof jobRowSchema>;
const notificationRowSchema = z.object ({ key: z.string (), active: z.number (), since: z.string (), notified: z.number (), notified_at: text, reported: z.number (), data: z.string () })
    .transform (row => defined ({ key: row.key, active: row.active === 1, since: row.since, notified: row.notified === 1, notifiedAt: row.notified_at,
        reported: row.reported === 1, data: notificationDataSchema.parse (JSON.parse (row.data)) }));
const auditRowSchema = z.object ({
    id: z.number ().int (), at: z.string (), user: z.string (), action: z.string (), target: z.string (),
    detail: json (z.record (z.string (), z.unknown ()))
});

/** Drops undefined fields, so jobs serialize the same before and after a round trip. */
function defined<T extends object> (value: T): T {
    return Object.fromEntries (Object.entries (value).filter (([, item]) => item !== undefined)) as T;
}
function toJob (row: JobRow): Job {
    return defined ({ id: row.id, kind: row.kind, target: row.target, sourceId: row.source_id, sourceName: row.source_name,
        destinationName: row.destination_name, origin: row.origin, requestedBy: row.requested_by, state: row.state,
        queuedAt: row.queued_at, startedAt: row.started_at, finishedAt: row.finished_at, waitingSince: row.waiting_since,
        retryAt: row.retry_at, message: row.message, exitCode: row.exit_code, archive: row.archive, slot: row.slot,
        handle: row.handle, statistics: row.statistics, params: row.params, progress: row.progress, stages: row.stages, details: row.details });
}
function toRow (job: Job): Record<string, SQLInputValue> {
    return { id: job.id, kind: job.kind, target: job.target, source_id: job.sourceId ?? null, source_name: job.sourceName ?? null,
        destination_name: job.destinationName ?? null, origin: job.origin, requested_by: job.requestedBy ?? null, state: job.state,
        queued_at: job.queuedAt, started_at: job.startedAt ?? null, finished_at: job.finishedAt ?? null,
        waiting_since: job.waitingSince ?? null, retry_at: job.retryAt ?? null, message: job.message, exit_code: job.exitCode ?? null,
        archive: job.archive ?? null, slot: job.slot ?? null, handle: job.handle ?? null,
        statistics: job.statistics ? JSON.stringify (job.statistics) : null, params: job.params ? JSON.stringify (job.params) : null,
        progress: job.progress ? JSON.stringify (job.progress) : null, stages: job.stages ? JSON.stringify (job.stages) : null,
        details: job.details ? JSON.stringify (job.details) : null };
}

const SCHEMA = `
CREATE TABLE jobs (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL,
    source_id TEXT, source_name TEXT, destination_name TEXT,
    origin TEXT NOT NULL, requested_by TEXT, state TEXT NOT NULL,
    queued_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, waiting_since TEXT, retry_at TEXT,
    message TEXT NOT NULL, exit_code INTEGER, archive TEXT, slot TEXT, handle TEXT,
    statistics TEXT, params TEXT
) STRICT;
CREATE INDEX jobs_target_time ON jobs (target, queued_at);
CREATE INDEX jobs_kind_time ON jobs (kind, queued_at);
CREATE INDEX jobs_active ON jobs (state) WHERE state IN ('queued', 'waiting', 'running');
CREATE UNIQUE INDEX jobs_handle ON jobs (handle) WHERE handle IS NOT NULL;
CREATE TABLE schedule_slots (
    destination_id TEXT NOT NULL, slot TEXT NOT NULL, outcome TEXT NOT NULL, job_id TEXT,
    PRIMARY KEY (destination_id, slot)
) STRICT, WITHOUT ROWID;
CREATE TABLE schedule_destinations (destination_id TEXT PRIMARY KEY, first_seen TEXT NOT NULL) STRICT;
CREATE TABLE audit (
    id INTEGER PRIMARY KEY, at TEXT NOT NULL, user TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT NOT NULL
) STRICT;
CREATE INDEX audit_time ON audit (at);
`;
/** Applied in order to reach the next schema version; a new database runs all of them after SCHEMA. */
const MIGRATIONS = [
    `CREATE TABLE sessions (
        id_hash TEXT PRIMARY KEY, user TEXT NOT NULL, created TEXT NOT NULL, last_seen TEXT NOT NULL, expires TEXT NOT NULL,
        address TEXT NOT NULL, user_agent TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX sessions_user ON sessions (user);`,
    'ALTER TABLE jobs ADD COLUMN progress TEXT; ALTER TABLE jobs ADD COLUMN stages TEXT',
    `ALTER TABLE jobs ADD COLUMN details TEXT;
    CREATE TABLE repository_status (repository_id TEXT PRIMARY KEY, location TEXT NOT NULL, status TEXT NOT NULL) STRICT, WITHOUT ROWID;`,
    `CREATE TABLE notifications (key TEXT PRIMARY KEY, active INTEGER NOT NULL, since TEXT NOT NULL, notified INTEGER NOT NULL, notified_at TEXT,
        reported INTEGER NOT NULL, data TEXT NOT NULL) STRICT, WITHOUT ROWID;`,
    'ALTER TABLE sessions ADD COLUMN credential TEXT',
    `ALTER TABLE schedule_destinations ADD COLUMN schedule_hash TEXT; ALTER TABLE schedule_destinations ADD COLUMN schedule_since TEXT;
    ALTER TABLE schedule_destinations ADD COLUMN repository TEXT; ALTER TABLE schedule_destinations ADD COLUMN repository_since TEXT`
];
const SCHEMA_VERSION = 1 + MIGRATIONS.length;
const JOB_COLUMNS = 'rowid AS seq, id, kind, target, source_id, source_name, destination_name, origin, requested_by, state, queued_at, started_at, ' +
    'finished_at, waiting_since, retry_at, message, exit_code, archive, slot, handle, statistics, params, progress, stages, details';
const JOB_FILTER = `kind IN (SELECT value FROM json_each ($kinds))
    AND ($targets IS NULL OR target IN (SELECT value FROM json_each ($targets)) OR requested_by = $user)`;

/**
 * Jobs, schedule records and the audit log in `var/state.db`. This module owns every SQL statement.
 * Calls are synchronous, so a read-check-write sequence in one function cannot interleave with another.
 */
export class StateStore {
    private statements;
    private observers = new Set<(job: Job) => void> ();
    /** Jobs saved in the open transaction; observers hear of them after it commits. */
    private uncommitted?: Job[];
    private constructor (private db: DatabaseSync) {
        db.exec ('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
        db.exec ('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
        const getMeta = db.prepare ('SELECT value FROM meta WHERE key = ?');
        const stored = getMeta.get ('schema_version')?.value;
        if (stored === undefined) db.exec ('BEGIN IMMEDIATE; ' + SCHEMA + ` INSERT INTO meta VALUES ('schema_version', '1'); COMMIT;`);
        const version = stored === undefined ? 1 : Number (stored);
        if (!Number.isSafeInteger (version) || version < 1 || version > SCHEMA_VERSION) {
            throw Error ('var/state.db has schema version ' + String (stored) + '; this server supports up to version ' + SCHEMA_VERSION);
        }
        for (let next = version + 1; next <= SCHEMA_VERSION; next++) {
            db.exec ('BEGIN IMMEDIATE');
            try {
                db.exec (String (MIGRATIONS[next - 2]) + `; UPDATE meta SET value = '${next}' WHERE key = 'schema_version'`);
                db.exec ('COMMIT');
            } catch (error) { db.exec ('ROLLBACK'); throw error; }
        }
        this.statements = {
            begin: db.prepare ('BEGIN IMMEDIATE'), commit: db.prepare ('COMMIT'), rollback: db.prepare ('ROLLBACK'),
            getMeta, setMeta: db.prepare ('INSERT INTO meta VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
            putJob: db.prepare (`INSERT INTO jobs (id, kind, target, source_id, source_name, destination_name, origin, requested_by, state,
                queued_at, started_at, finished_at, waiting_since, retry_at, message, exit_code, archive, slot, handle, statistics, params, progress, stages, details)
                VALUES ($id, $kind, $target, $source_id, $source_name, $destination_name, $origin, $requested_by, $state,
                $queued_at, $started_at, $finished_at, $waiting_since, $retry_at, $message, $exit_code, $archive, $slot, $handle, $statistics, $params, $progress, $stages, $details)
                ON CONFLICT (id) DO UPDATE SET state = excluded.state, started_at = excluded.started_at, finished_at = excluded.finished_at,
                waiting_since = excluded.waiting_since, retry_at = excluded.retry_at, message = excluded.message, exit_code = excluded.exit_code,
                archive = excluded.archive, statistics = excluded.statistics, progress = excluded.progress, stages = excluded.stages, details = excluded.details`),
            importJob: db.prepare (`INSERT INTO jobs (id, kind, target, source_id, source_name, destination_name, origin, requested_by, state,
                queued_at, started_at, finished_at, waiting_since, retry_at, message, exit_code, archive, slot, handle, statistics, params, progress, stages, details)
                VALUES ($id, $kind, $target, $source_id, $source_name, $destination_name, $origin, $requested_by, $state,
                $queued_at, $started_at, $finished_at, $waiting_since, $retry_at, $message, $exit_code, $archive, $slot, $handle, $statistics, $params, $progress, $stages, $details)
                ON CONFLICT (id) DO NOTHING`),
            getJob: db.prepare (`SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`),
            getByHandle: db.prepare (`SELECT ${JOB_COLUMNS} FROM jobs WHERE handle = ?`),
            listJobs: db.prepare (`SELECT ${JOB_COLUMNS} FROM jobs WHERE ${JOB_FILTER} AND ($before IS NULL OR queued_at < $before)
                ORDER BY queued_at DESC, rowid DESC LIMIT $limit`),
            sameTime: db.prepare (`SELECT ${JOB_COLUMNS} FROM jobs WHERE ${JOB_FILTER} AND queued_at = $at AND rowid < $seq ORDER BY rowid DESC`),
            active: db.prepare (`SELECT ${JOB_COLUMNS} FROM jobs WHERE state IN ('queued', 'waiting', 'running')
                AND kind IN (SELECT value FROM json_each ($kinds)) ORDER BY queued_at, rowid`),
            activeFor: db.prepare (`SELECT 1 AS found FROM jobs WHERE target = ? AND state IN ('queued', 'waiting', 'running')
                AND kind IN (SELECT value FROM json_each (?)) LIMIT 1`),
            latest: db.prepare (`SELECT ${JOB_COLUMNS} FROM jobs WHERE target = $target AND kind IN (SELECT value FROM json_each ($kinds))
                AND state IN (SELECT value FROM json_each ($states)) AND ${REPOSITORY_SQL} ORDER BY queued_at DESC, rowid DESC LIMIT 1`),
            decisive: db.prepare (`SELECT ${JOB_COLUMNS} FROM jobs WHERE target = $target AND kind IN (SELECT value FROM json_each ($kinds))
                AND ${DECISIVE_SQL} AND ${REPOSITORY_SQL} ORDER BY queued_at DESC, rowid DESC LIMIT 1`),
            since: db.prepare (`SELECT ${JOB_COLUMNS} FROM jobs WHERE kind IN (SELECT value FROM json_each ($kinds)) AND queued_at >= $since
                ORDER BY queued_at, rowid`),
            lastArchive: db.prepare (`SELECT max (archive) AS archive FROM jobs WHERE target = ? AND kind = 'backup'`),
            otherSource: db.prepare (`SELECT source_id FROM jobs WHERE target = ? AND kind IN ('backup', 'index', 'restore', 'download') AND source_id IS NOT ? LIMIT 1`),
            toClean: db.prepare (`SELECT ${JOB_COLUMNS} FROM jobs WHERE kind = 'restore' AND source_id = ? AND finished_at < ?
                AND state NOT IN ('queued', 'waiting', 'running') AND json_extract (details, '$.cleanedAt') IS NULL ORDER BY finished_at LIMIT 1000`),
            lastFiles: db.prepare (`SELECT json_extract (statistics, '$.files') AS files FROM jobs WHERE target = $target AND kind = 'backup'
                AND state IN ('done', 'warning') AND json_extract (statistics, '$.files') IS NOT NULL AND ${REPOSITORY_SQL} ORDER BY queued_at DESC, rowid DESC LIMIT 1`),
            interrupt: db.prepare (`UPDATE jobs SET state = 'interrupted', finished_at = $now, waiting_since = NULL, retry_at = NULL,
                message = CASE kind ${Object.entries (INTERRUPTED).map (([kind, text]) => 'WHEN ' + sqlText (kind) + ' THEN ' + sqlText (text)).join (' ')} END
                WHERE state IN ('queued', 'waiting', 'running')`),
            getSlot: db.prepare ('SELECT outcome FROM schedule_slots WHERE destination_id = ? AND slot = ?'),
            claimSlot: db.prepare ('INSERT INTO schedule_slots VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'),
            seeDestination: db.prepare ('INSERT INTO schedule_destinations (destination_id, first_seen) VALUES (?, ?) ON CONFLICT DO NOTHING'),
            seen: db.prepare ('SELECT first_seen, schedule_hash, schedule_since, repository, repository_since FROM schedule_destinations WHERE destination_id = ?'),
            clampSeen: db.prepare (`UPDATE schedule_destinations SET first_seen = min (first_seen, $now), schedule_since = min (schedule_since, $now),
                repository_since = min (repository_since, $now)`),
            observe: db.prepare (`UPDATE schedule_destinations SET schedule_hash = $hash, schedule_since = $scheduleSince, repository = $repository,
                repository_since = $repositorySince WHERE destination_id = $destination`),
            audit: db.prepare ('INSERT INTO audit (at, user, action, target, detail) VALUES (?, ?, ?, ?, ?)'),
            listAudit: db.prepare ('SELECT id, at, user, action, target, detail FROM audit WHERE ($before IS NULL OR at < $before) ORDER BY at DESC, id DESC LIMIT $limit'),
            sameAuditTime: db.prepare ('SELECT id, at, user, action, target, detail FROM audit WHERE at = ? AND id < ? ORDER BY id DESC'),
            // Per destination (and repository), repository or source, the newest job, finished job, success and decisive outcome stay:
            // health is computed from them, and removing them would invent recoveries or stale alerts.
            pruneJobs: db.prepare (`WITH grouped AS (
                    SELECT id, rowid AS seq, target, queued_at, state, message, CASE WHEN kind IN ('backup', 'index') THEN 'destination' ELSE kind END AS grp,
                        coalesce (json_extract (details, '$.repository'), '') AS repo
                    FROM jobs WHERE kind IN ('backup', 'index', 'check', 'compact', 'cleanup')),
                kept AS (
                    SELECT id, row_number () OVER (PARTITION BY target, grp, repo ORDER BY queued_at DESC, seq DESC) AS n FROM grouped
                    UNION ALL SELECT id, row_number () OVER (PARTITION BY target, grp, repo ORDER BY queued_at DESC, seq DESC) FROM grouped WHERE state IN ${FINISHED_SQL}
                    UNION ALL SELECT id, row_number () OVER (PARTITION BY target, grp, repo ORDER BY queued_at DESC, seq DESC) FROM grouped WHERE state IN ('done', 'warning')
                    UNION ALL SELECT id, row_number () OVER (PARTITION BY target, grp, repo ORDER BY queued_at DESC, seq DESC) FROM grouped WHERE ${DECISIVE_SQL})
                DELETE FROM jobs WHERE coalesce (finished_at, queued_at) < $cutoff AND state NOT IN ('queued', 'waiting', 'running')
                AND NOT (kind = 'restore' AND json_extract (details, '$.cleanedAt') IS NULL AND source_id IN (SELECT value FROM json_each ($sources)))
                AND id NOT IN (SELECT id FROM kept WHERE n = 1)
                RETURNING kind, handle`),
            pruneSlots: db.prepare ('DELETE FROM schedule_slots WHERE slot < ?'),
            pruneAudit: db.prepare ('DELETE FROM audit WHERE at < ?'),
            putSession: db.prepare ('INSERT INTO sessions (id_hash, user, created, last_seen, expires, address, user_agent, credential) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
            getSession: db.prepare ('SELECT * FROM sessions WHERE id_hash = ?'),
            touchSession: db.prepare ('UPDATE sessions SET last_seen = ? WHERE id_hash = ?'),
            bindSession: db.prepare ('UPDATE sessions SET credential = ? WHERE id_hash = ?'),
            deleteSession: db.prepare ('DELETE FROM sessions WHERE id_hash = ?'),
            deleteUserSessions: db.prepare ('DELETE FROM sessions WHERE user = ? AND id_hash IS NOT ?'),
            pruneSessions: db.prepare ('DELETE FROM sessions WHERE expires <= ? OR last_seen <= ?'),
            getRepositoryStatus: db.prepare ('SELECT location, status FROM repository_status WHERE repository_id = ?'),
            putRepositoryStatus: db.prepare (`INSERT INTO repository_status VALUES (?, ?, ?)
                ON CONFLICT (repository_id) DO UPDATE SET location = excluded.location, status = excluded.status`),
            listNotifications: db.prepare ('SELECT key, active, since, notified, notified_at, reported, data FROM notifications ORDER BY key'),
            putNotification: db.prepare (`INSERT INTO notifications VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET active = excluded.active,
                since = excluded.since, notified = excluded.notified, notified_at = excluded.notified_at, reported = excluded.reported, data = excluded.data`),
            deleteNotification: db.prepare ('DELETE FROM notifications WHERE key = ?')
        };
    }

    /**
     * Opens `DIRECTORY/state.db` (mode 0600; SQLite gives its WAL files the same mode), imports a
     * `backup-state.json` journal once, and marks jobs that were active when the server stopped as interrupted.
     */
    /** `recover: false` (tools like setup): a running server's active jobs stay as they are. */
    static async open (directory: string, now = new Date (), { recover = true }: { recover?: boolean } = {}): Promise<StateStore> {
        await fs.mkdir (directory, { recursive: true, mode: 0o700 });
        const filename = path.join (directory, 'state.db');
        await (await fs.open (filename, 'a', 0o600)).close ();
        await fs.chmod (filename, 0o600);
        const store = new StateStore (new DatabaseSync (filename));
        try {
            await store.importJournal (path.join (directory, 'backup-state.json'));
            if (recover) store.statements.interrupt.run ({ now: now.toISOString () });
        } catch (error) { store.close (); throw error; }
        return store;
    }
    close (): void { if (this.db.isOpen) this.db.close (); }

    transaction<T> (action: () => T): T {
        if (this.db.isTransaction) return action ();
        this.statements.begin.run ();
        const saved: Job[] = this.uncommitted = [];
        let result: T;
        try {
            result = action ();
            this.statements.commit.run ();
        } catch (error) {
            this.statements.rollback.run ();
            throw error;
        } finally { this.uncommitted = undefined; }
        for (const job of saved) this.notify (job);
        return result;
    }
    /** Called with every saved job (after its transaction commits); returns the unsubscribe function. */
    onJob (observer: (job: Job) => void): () => void {
        this.observers.add (observer);
        return () => { this.observers.delete (observer); };
    }
    private notify (job: Job): void {
        for (const observer of this.observers) {
            try { observer (job); } catch (error) { console.error ('Job observer failed', error); }
        }
    }

    meta (key: string): string | undefined {
        const value = this.statements.getMeta.get (key)?.value;
        return typeof value === 'string' ? value : undefined;
    }
    setMeta (key: string, value: string): void { this.statements.setMeta.run (key, value); }

    /** Inserts or updates a job; kind, target and request details never change after insertion. */
    putJob (job: Job): void {
        this.statements.putJob.run (toRow (job));
        // A copy: the caller may keep changing its object before the transaction commits.
        if (this.uncommitted) this.uncommitted.push (structuredClone (job));
        else this.notify (structuredClone (job));
    }
    job (id: string): Job | undefined { return this.one (this.statements.getJob, id); }
    jobByHandle (handle: string): Job | undefined { return this.one (this.statements.getByHandle, handle); }
    /** Applies `change` to an existing job and saves it; returns the saved job. */
    updateJob (id: string, change: (job: Job) => void): Job | undefined {
        return this.transaction (() => {
            const job = this.job (id);
            if (!job) return undefined;
            change (job);
            this.putJob (job);
            return job;
        });
    }
    /**
     * The newest `limit` matching jobs queued before `before`, oldest first. Jobs sharing the oldest
     * timestamp are all included, so `before = result[0].queuedAt` continues without gaps.
     */
    jobs (query: JobQuery): Job[] {
        const filter = { kinds: JSON.stringify (query.kinds), targets: query.targets ? JSON.stringify (query.targets) : null, user: query.requestedBy ?? null };
        const rows = this.rows (this.statements.listJobs, { ...filter, before: query.before ?? null, limit: query.limit });
        const last = rows.at (-1);
        if (last && rows.length === query.limit) rows.push (...this.rows (this.statements.sameTime, { ...filter, at: last.queued_at, seq: last.seq }));
        return rows.reverse ().map (toJob);
    }
    activeJobs (kinds: readonly JobKind[]): Job[] {
        return this.rows (this.statements.active, { kinds: JSON.stringify (kinds) }).map (toJob);
    }
    hasActive (target: string, kinds: readonly JobKind[]): boolean {
        return this.statements.activeFor.get (target, JSON.stringify (kinds)) !== undefined;
    }
    /** The newest job of `target` in one of `states`; with `repository`, only jobs of that repository (or without one recorded). */
    latestJob (target: string, kinds: readonly JobKind[], states: readonly JobState[] = jobStates, repository?: string): Job | undefined {
        const row = this.statements.latest.get ({ target, kinds: JSON.stringify (kinds), states: JSON.stringify (states), repository: repository ?? null });
        return row === undefined ? undefined : toJob (jobRowSchema.parse (row));
    }
    /** The newest finished job of `target` that is not a cancellation by a user (timeouts and interruptions count). */
    latestDecisive (target: string, kinds: readonly JobKind[], repository?: string): Job | undefined {
        const row = this.statements.decisive.get ({ target, kinds: JSON.stringify (kinds), repository: repository ?? null });
        return row === undefined ? undefined : toJob (jobRowSchema.parse (row));
    }
    /** Every job queued at or after `since`, oldest first. */
    jobsSince (kinds: readonly JobKind[], since: string): Job[] {
        return this.rows (this.statements.since, { kinds: JSON.stringify (kinds), since }).map (toJob);
    }
    /** Finished restores of a source whose folders were not removed yet, finished before `before` (at most 1000, oldest first). */
    restoresToClean (sourceId: string, before: string): Job[] {
        return this.statements.toClean.all (sourceId, before).map (row => toJob (jobRowSchema.parse (row)));
    }
    /** A source other than `sourceId` that has jobs of the destination `target` (null: jobs without a source), if any. */
    otherSourceOf (target: string, sourceId: string): string | null | undefined {
        const row = this.statements.otherSource.get (target, sourceId);
        if (row === undefined) return undefined;
        return typeof row.source_id === 'string' ? row.source_id : null;
    }
    lastArchive (target: string): string | undefined {
        const value = this.statements.lastArchive.get (target)?.archive;
        return typeof value === 'string' ? value : undefined;
    }

    /** Files in the newest successful (or warning) backup of `target` into `repository`. */
    lastFileCount (target: string, repository?: string): number | undefined {
        const value = this.statements.lastFiles.get ({ target, repository: repository ?? null })?.files;
        return typeof value === 'number' ? value : undefined;
    }

    slotOutcome (destination: string, slot: string): SlotOutcome | undefined {
        const value = this.statements.getSlot.get (destination, slot)?.outcome;
        return value === 'queued' || value === 'skipped-busy' || value === 'missed' || value === 'caught-up' ? value : undefined;
    }
    /** Records the outcome of a slot; false if the slot already has one. */
    claimSlot (destination: string, slot: string, outcome: SlotOutcome, jobId: string): boolean {
        return this.statements.claimSlot.run (destination, slot, outcome, jobId).changes > 0;
    }
    /**
     * When the scheduler first saw this destination, and since when its schedule (identified by `scheduleHash`)
     * and its repository are in effect; a change is recorded now. Unknown before: since it was first seen.
     */
    observeDestination (destination: string, scheduleHash: string, repository: string, now: Date): DestinationSeen {
        return this.transaction (() => {
            this.statements.seeDestination.run (destination, now.toISOString ());
            const row = destinationSeenSchema.parse (this.statements.seen.get (destination));
            const seen: DestinationSeen = {
                firstSeen: row.first_seen,
                scheduleSince: row.schedule_hash === scheduleHash ? row.schedule_since ?? row.first_seen : row.schedule_hash === null ? row.first_seen : now.toISOString (),
                repositorySince: row.repository === repository ? row.repository_since ?? row.first_seen : row.repository === null ? row.first_seen : now.toISOString ()
            };
            if (row.schedule_hash !== scheduleHash || row.repository !== repository) {
                this.statements.observe.run ({ destination, hash: scheduleHash, scheduleSince: seen.scheduleSince, repository, repositorySince: seen.repositorySince });
            }
            return seen;
        });
    }
    /** After the clock went back: times recorded in the future become `now`. */
    clampDestinationTimes (now: Date): void { this.statements.clampSeen.run ({ now: now.toISOString () }); }
    /** What `observeDestination` recorded last, without recording anything. */
    destinationSeen (destination: string): DestinationSeen | undefined {
        const row = this.statements.seen.get (destination);
        if (row === undefined) return undefined;
        const value = destinationSeenSchema.parse (row);
        return { firstSeen: value.first_seen, scheduleSince: value.schedule_since ?? value.first_seen, repositorySince: value.repository_since ?? value.first_seen };
    }

    /** Never pass secrets or password hashes in `detail`. */
    audit (user: string, action: string, target: string, detail: Record<string, unknown> = {}, at = new Date ()): void {
        this.statements.audit.run (at.toISOString (), user, action, target, JSON.stringify (detail));
    }
    /** Newest `limit` entries before `before`, oldest first; ties at the oldest time are kept together. */
    auditEntries (before: string | undefined, limit: number): AuditEntry[] {
        const parse = (row: unknown): AuditEntry => {
            const value = auditRowSchema.parse (row);
            return { ...value, detail: value.detail ?? {} };
        };
        const rows = this.statements.listAudit.all ({ before: before ?? null, limit }).map (parse);
        const last = rows.at (-1);
        if (last && rows.length === limit) rows.push (...this.statements.sameAuditTime.all (last.at, last.id).map (parse));
        return rows.reverse ();
    }

    /**
     * Removes jobs that finished before `cutoff` (except the outcomes health needs), audit entries older
     * than `cutoff`, and slot records older than `slotCutoff`. Restores of `cleanupSources` (sources that
     * remove old restore folders) stay until a cleanup handled their folder. Returns the handles of the
     * removed restores, whose logs are due for removal.
     */
    prune (cutoff: Date, cleanupSources: readonly string[] = [], slotCutoff = cutoff): string[] {
        const time = cutoff.toISOString ();
        return this.transaction (() => {
            const removed = this.statements.pruneJobs.all ({ cutoff: time, sources: JSON.stringify (cleanupSources) });
            this.statements.pruneSlots.run (slotCutoff.toISOString ());
            this.statements.pruneAudit.run (time);
            return removed.flatMap (row => row.kind === 'restore' && typeof row.handle === 'string' ? [row.handle] : []);
        });
    }

    createSession (session: Session): void {
        this.statements.putSession.run (session.idHash, session.user, session.created, session.lastSeen, session.expires, session.address, session.userAgent,
            session.credential ?? null);
    }
    session (idHash: string): Session | undefined {
        const row = this.statements.getSession.get (idHash);
        return row === undefined ? undefined : sessionRowSchema.parse (row);
    }
    touchSession (idHash: string, at: Date): void { this.statements.touchSession.run (at.toISOString (), idHash); }
    /** Moves a session to a new password (the user changed the own password in it). */
    bindSession (idHash: string, credential: string): void { this.statements.bindSession.run (credential, idHash); }
    deleteSession (idHash: string): void { this.statements.deleteSession.run (idHash); }
    /** Ends every session of `user`, except the one with hash `except`; returns how many ended. */
    deleteUserSessions (user: string, except?: string): number {
        return Number (this.statements.deleteUserSessions.run (user, except ?? null).changes);
    }
    /** Removes sessions past their absolute end or idle since `idleBefore`. */
    pruneSessions (now: Date, idleBefore: Date): void { this.statements.pruneSessions.run (now.toISOString (), idleBefore.toISOString ()); }

    /** What is known about the repository at `location`; facts recorded for another location do not count. */
    repositoryStatus (id: string, location: string): RepositoryStatus {
        const row = this.statements.getRepositoryStatus.get (id);
        if (row?.location !== location || typeof row.status !== 'string') return {};
        return repositoryStatusSchema.parse (JSON.parse (row.status));
    }
    /**
     * Records a finished check of the repository at `location`: passed, failed, or incomplete (timed out,
     * interrupted). A check a user cancelled says nothing.
     */
    recordCheck (id: string, location: string, job: Job): void {
        const result = job.state === 'done' ? 'ok' : job.state === 'error' ? 'failed' : job.state === 'interrupted' || timedOut (job) ? 'incomplete' : undefined;
        if (result === undefined) return;
        const started = job.stages?.find (stage => stage.name === 'check')?.startedAt ?? job.startedAt ?? job.queuedAt;
        this.updateRepositoryStatus (id, location, status => {
            Object.assign (status, { lastCheckAt: job.finishedAt, lastCheckQueuedAt: job.queuedAt, lastCheckStartedAt: started, lastCheckResult: result, lastCheckJob: job.id });
        });
    }
    updateRepositoryStatus (id: string, location: string, change: (status: RepositoryStatus) => void): RepositoryStatus {
        return this.transaction (() => {
            const status = this.repositoryStatus (id, location);
            change (status);
            this.statements.putRepositoryStatus.run (id, location, JSON.stringify (defined (status)));
            return status;
        });
    }

    notificationStates (): NotificationState[] { return this.statements.listNotifications.all ().map (row => notificationRowSchema.parse (row)); }
    putNotificationState (state: NotificationState): void {
        this.statements.putNotification.run (state.key, state.active ? 1 : 0, state.since, state.notified ? 1 : 0, state.notifiedAt ?? null, state.reported ? 1 : 0,
            JSON.stringify (state.data));
    }
    deleteNotificationState (key: string): void { this.statements.deleteNotification.run (key); }

    private one (statement: StatementSync, key: string): Job | undefined {
        const row = statement.get (key);
        return row === undefined ? undefined : toJob (jobRowSchema.parse (row));
    }
    private rows (statement: StatementSync, parameters: Record<string, SQLInputValue>): JobRow[] {
        return statement.all (parameters).map (row => jobRowSchema.parse (row));
    }
    private async importJournal (filename: string): Promise<void> {
        let input: unknown;
        try { input = JSON.parse (await fs.readFile (filename, 'utf8')); }
        catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
            throw error;
        }
        const journal = legacyStateSchema.parse (input);
        this.transaction (() => {
            for (const { backupId, action, ...run } of journal.runs) {
                this.statements.importJob.run (toRow ({ ...run, kind: action, target: backupId }));
            }
            for (const [destination, slot] of Object.entries (journal.slots)) {
                const run = journal.runs.find (item => item.backupId === destination && item.slot === slot);
                this.statements.claimSlot.run (destination, slot, 'queued', run?.id ?? null);
            }
        });
        await fs.rename (filename, filename + '.migrated');
    }
}
