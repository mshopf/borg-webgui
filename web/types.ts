// Shapes of the server's JSON responses and events, as the UI uses them.

export interface Grant { backup: string; browse: boolean; restore: boolean; run: boolean }
export interface User { id: string; enabled: boolean; admin: boolean; grants: Grant[] }

export interface ClientConfig { max_restore_entries_trivial: number; max_restore_size_trivial: number }

/** A restore job (with `id`) or a legacy backup-log line (`id` null) of `/api/status`. */
export interface StatusEntry {
    id: string | null;
    handle: string | null;
    state: 'backup' | 'wait' | 'run' | 'done' | 'err' | 'cancelled';
    archive: string;
    short: string;
    info: string;
    tschedule: number | null;
    texecute: number | null;
    tfinish: number | null;
    twait?: number | null;
    tretry?: number | null;
    cancellable?: boolean;
}
export interface ScheduledBackup { id: string; name: string; enabled: boolean; nextRun?: string | null; canRun: boolean }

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
export interface BackupRun {
    id: string;
    backupId: string;
    archive?: string;
    sourceId?: string;
    sourceName?: string;
    destinationName?: string;
    action: 'backup' | 'initialize';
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
}

export interface Status {
    /** Browsable restore trees and their number of archives. */
    backups: Record<string, number>;
    state: StatusEntry[];
    config: ClientConfig;
    admin: boolean;
    scheduled: ScheduledBackup[];
    backupRuns: BackupRun[];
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
