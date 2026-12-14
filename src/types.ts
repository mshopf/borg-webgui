import type DBuffer from './bot/dbuffer';
import type { DiskNode } from './bot/dbuffer';

export interface ClientConfig {
    max_restore_entries_trivial: number;
    max_restore_size_trivial: number;
}
/** etc/server.json */
export interface Config {
    httpPort?: number;
    httpHost: string;
    trustProxy: string | string[] | false;
    hsts_max_age: number;
    max_restore_jobs: number;
    restore_timeout_ms: number;
    restore_queue_timeout_ms: number;
    restore_kill_grace_ms: number;
    max_job_log_bytes: number;
    httpsPort?: number;
    max_cache_entries: number;
    /** Finished restores listed in `/api/status`. */
    max_status_entries: number;
    /** Seconds Borg waits for a repository lock held by a program outside this server. */
    lock_wait_seconds: number;
    /** Days of job history, schedule records and audit entries kept in var/state.db. */
    job_history_days: number;
    /** A web session ends after this many minutes without a request ... */
    session_idle_minutes: number;
    /** ... and at the latest this many days after sign-in. */
    session_max_days: number;
    /** Failed sign-ins of one user before it is locked for `login_lockout_minutes`. */
    login_lockout_failures: number;
    login_lockout_minutes: number;
    /** An enabled destination without a successful run for this long needs attention, unless the notification settings say otherwise. */
    stale_hours: number;
    /** HH:MM in the server's timezone: scheduled checks, weekly compaction and restore cleanup start then. */
    maintenance_time: string;
    /** A local repository with less free space (percent of its file system) needs attention; 0 = never. */
    low_disk_percent: number;
    /** Notification emails are passed to `sendmail -t -oi`. */
    sendmail_path: string;
    /** Largest selection (by the client's estimate) that may be downloaded as a tar file; 0 = no downloads; absent = no limit. */
    download_max_bytes?: number;
    client_config: ClientConfig;
}
/** An open restore tree (`ID-data-tree.bin`). */
export interface TreeEntry {
    file: string;
    db: DBuffer;
    offset: number;
    archives: (string | null)[];
    /** Identifies the archive table: archive numbers in histories, pages and cursors refer to it. */
    revision: string;
    cache: Map<string, DiskNode>;
}
export interface BrowseEntry {
    db: DBuffer;
    offset: number;
}
export interface PublicNode {
    s?: number;
    t?: number;
    l?: string;
    C?: number;
    S?: number;
    a?: number[];
    c?: Record<string, PublicNode> | null;
}
export interface ArchivePage {
    c: Record<string, PublicNode>;
    next: number | null;
}
/** A restore job as a row of `/api/status` and of restore job events. */
export interface StatusEntry {
    id: string;
    handle: string | null;
    state: 'wait' | 'run' | 'done' | 'err' | 'cancelled';
    archive: string;
    short: string;
    info: string;
    tschedule: number | null;
    texecute: number | null;
    tfinish: number | null;
    /** Since when the job waits for its repository, and when it retries after an outside lock. */
    twait?: number | null;
    tretry?: number | null;
    /** The requesting user may cancel this restore. */
    cancellable?: boolean;
}
