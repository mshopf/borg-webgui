import type { Express } from 'express';
import type { Server } from 'node:http';
import type DBuffer from './dbuffer';
import type { DiskNode } from './dbuffer';

export interface DataConfig {
    file: string;
    restore: string;
    enable: boolean;
    borg_repo?: string;
    borg_args?: string[];
    credentialId?: string;
}
export interface ClientConfig {
    max_restore_entries_trivial: number;
    max_restore_size_trivial: number;
}
export interface Config {
    httpPort?: number;
    httpsPort?: number;
    borg_backup_log?: string;
    borg_repo?: string;
    data: DataConfig[];
    auth: Record<string, { pwd: string }>;
    max_cache_entries: number;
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
    client_config: ClientConfig;
    hook_preroutes?: (app: Express) => void;
    hook_postroutes?: (app: Express) => void;
    hook_poststartup?: (app: Express, server: Server) => void;
}
export interface TreeEntry extends DataConfig {
    db: DBuffer;
    offset: number;
    archives: (string | null)[];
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
/** A main-page activity entry: a restore job or a line of the legacy backup log. */
export interface StatusEntry {
    /** Restore job ID (null for legacy log lines). */
    id: string | null;
    handle: string | null;
    state: 'backup' | 'wait' | 'run' | 'done' | 'err' | 'cancelled';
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
