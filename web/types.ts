// Shapes of the server's JSON responses and events, as the UI uses them (see docs/api.md).

export type AccessLevel = 'none' | 'browse' | 'restore' | 'operate';
/** The signed-in user (`/api/session`) and users of the access matrix (`/api/admin/config`). */
export interface User { id: string; revision: number; enabled: boolean; admin: boolean; access: Record<string, AccessLevel> }

export interface ClientConfig { max_restore_entries_trivial: number; max_restore_size_trivial: number }

/** `/api/status`: the browsable restore trees and the client limits. */
export interface Status {
    /** Browsable restore trees and their number of archives. */
    backups: Record<string, number>;
    config: ClientConfig;
    admin: boolean;
}

export type JobKind = 'backup' | 'index' | 'initialize' | 'check' | 'compact' | 'restore' | 'download' | 'cleanup';
export type JobState = 'queued' | 'waiting' | 'running' | 'done' | 'warning' | 'error' | 'cancelled' | 'interrupted' | 'skipped';
export interface BackupStatistics { originalBytes?: number; compressedBytes?: number; deduplicatedBytes?: number; files?: number }
export interface BackupProgress {
    files: number;
    originalBytes: number;
    compressedBytes: number;
    deduplicatedBytes: number;
    path: string;
    updatedAt: string;
    expectedFiles?: number;
    percent?: number;
}
export interface JobStage { name: string; startedAt: string; finishedAt?: string; exitCode?: number }
/** Checks: `verifyData`; downloads: the selection and the bytes sent; cleanups: the folders removed and how many were gone already. */
export interface JobDetails { verifyData?: boolean; archive?: string; paths?: number; firstPath?: string; bytes?: number; cleanedAt?: string; removed?: string[]; missing?: number }
export interface RestoreDetails { handle: string; archive: string; paths: number; firstPath: string; directory: string }
/** A job of `/api/jobs`; events carry it without `canOperate`. */
export interface Job {
    id: string;
    kind: JobKind;
    /** Backups, index refreshes, restores and downloads. */
    destinationId?: string;
    /** Repository initializations, checks and compactions. */
    repositoryId?: string;
    sourceId?: string;
    sourceName?: string;
    destinationName?: string;
    archive?: string;
    origin: 'manual' | 'scheduled' | 'catch-up';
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
    progress?: BackupProgress;
    stages?: JobStage[];
    restore?: RestoreDetails;
    details?: JobDetails;
    /** The user may cancel it (while active) and read its log. */
    canOperate?: boolean;
}

export interface Schedule {
    frequency: 'daily' | 'weekly' | 'monthly';
    timezone: string;
    times: string[];
    /** 1 Monday … 7 Sunday */
    weekdays: number[];
    monthdays: number[];
    catchUpHours: number;
}
export type DayStatus = 'ok' | 'warning' | 'failed' | 'missed' | 'running' | 'none';
export type OriginType = 'local' | 'ssh-pull' | 'external';
export interface OverviewDestination {
    id: string;
    name: string;
    kind: 'backup' | 'index';
    repository: { id: string; name: string; location: string };
    enabled: boolean;
    schedule: Schedule & { summary: string };
    nextRun: string | null;
    lastJob: Job | null;
    lastSuccessAt: string | null;
    days: { date: string; status: DayStatus }[];
    archives: number | null;
    lastArchiveBytes: number | null;
    canRun: boolean;
}
export interface OverviewSource {
    id: string;
    name: string;
    origin: { type: OriginType; host?: string };
    access: AccessLevel;
    destinations: OverviewDestination[];
}
export interface Attention {
    level: 'error' | 'warning';
    kind: 'failed' | 'missed' | 'stale';
    message: string;
    detail: string;
    target: { sourceId: string; destinationId: string; jobId?: string };
    actions: ('run' | 'log')[];
}
export interface OverviewRepository {
    id: string;
    name: string;
    location: string;
    credential: string | null;
    hasPassphrase: boolean;
    borgId: string | null;
    destinations: { id: string; sourceId: string }[];
    lock: { holders: string[]; waiting: string[] };
}
export interface Overview {
    user: { id: string; admin: boolean };
    serverTimezone: string;
    sources: OverviewSource[];
    attention: Attention[];
    restores: Job[];
    /** Administrators only. */
    repositories?: OverviewRepository[];
}

/** A node of a restore tree. Directory children are keyed `/name`, files `name`; `c: null` is a directory not loaded yet. */
export interface TreeNode {
    a?: number[];
    s?: number;
    t?: number;
    l?: string;
    C?: number;
    S?: number;
    c?: Record<string, TreeNode> | null;
}
/** One page of a directory in one backup. */
export interface ArchivePage { c: Record<string, TreeNode>; next: number | null }

export interface LogOutput { text: string; truncated: boolean; available: boolean }
