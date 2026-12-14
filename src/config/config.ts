import { readFileSync, existsSync, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import type { Config } from '../types';

function object (value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray (value)) throw Error (label + ' must be an object');
    return value as Record<string, unknown>;
}
function number (value: unknown, label: string, fallback?: number): number {
    if (value === undefined && fallback !== undefined) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger (value) || value < 0) throw Error (label + ' must be a nonnegative integer');
    return value;
}
function positive (value: unknown, label: string, fallback: number): number {
    const result = number (value, label, fallback);
    if (result < 1) throw Error (label + ' must be at least 1');
    return result;
}
function timer (value: unknown, label: string, fallback: number): number {
    const ms = positive (value, label, fallback);
    if (ms > 2147483647) throw Error (label + ' exceeds the Node.js timer limit');
    return ms;
}
function address (value: unknown, label: string): string {
    if (typeof value !== 'string' || !value.trim ()) throw Error (label + ' must be a nonempty address');
    return value;
}
function proxy (value: unknown): Config['trustProxy'] {
    if (value === undefined) return 'loopback';
    if (value === false) return false;
    return Array.isArray (value) ? value.map (item => address (item, 'trustProxy')) : address (value, 'trustProxy');
}
function percent (value: unknown, label: string, fallback: number): number {
    const result = number (value, label, fallback);
    if (result > 100) throw Error (label + ' must be at most 100');
    return result;
}
function time (value: unknown, label: string, fallback: string): string {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test (value)) throw Error (label + ' must be a time HH:MM');
    return value;
}
function absolute (value: unknown, label: string, fallback: string): string {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !path.isAbsolute (value)) throw Error (label + ' must be an absolute path');
    return value;
}
function port (value: unknown, label: string): number | undefined {
    if (value === undefined) return undefined;
    const result = number (value, label);
    if (result > 65535) throw Error (label + ' must be at most 65535');
    return result;
}

export const DEFAULT_SETTINGS = { httpPort: 8080, max_cache_entries: 5000, max_status_entries: 30, lock_wait_seconds: 600, job_history_days: 400,
    session_idle_minutes: 480, session_max_days: 7, login_lockout_failures: 10, login_lockout_minutes: 15, stale_hours: 36,
    maintenance_time: '05:00', low_disk_percent: 10, sendmail_path: '/usr/sbin/sendmail' };

/** server.json. Legacy keys (data, borg_repo, borg_backup_log) are migrated into management.json before this is read. */
export function parseConfigValue (input: unknown): Config {
    const value = object (input, 'server.json');
    const client = object (value.client_config ?? {}, 'client_config');
    return {
        httpPort: port (value.httpPort, 'httpPort'), httpsPort: port (value.httpsPort, 'httpsPort'),
        httpHost: address (value.httpHost ?? '127.0.0.1', 'httpHost'), trustProxy: proxy (value.trustProxy),
        hsts_max_age: number (value.hsts_max_age, 'hsts_max_age', 31536000),
        max_restore_jobs: positive (value.max_restore_jobs, 'max_restore_jobs', 100),
        restore_timeout_ms: timer (value.restore_timeout_ms, 'restore_timeout_ms', 72 * 3600000),
        restore_queue_timeout_ms: timer (value.restore_queue_timeout_ms, 'restore_queue_timeout_ms', 7 * 86400000),
        restore_kill_grace_ms: timer (value.restore_kill_grace_ms, 'restore_kill_grace_ms', 60000),
        max_job_log_bytes: positive (value.max_job_log_bytes, 'max_job_log_bytes', 256 * 1024 * 1024),
        max_cache_entries: number (value.max_cache_entries, 'max_cache_entries', 5000),
        max_status_entries: number (value.max_status_entries, 'max_status_entries', 30),
        lock_wait_seconds: number (value.lock_wait_seconds, 'lock_wait_seconds', 600),
        job_history_days: positive (value.job_history_days, 'job_history_days', 400),
        session_idle_minutes: positive (value.session_idle_minutes, 'session_idle_minutes', 480),
        session_max_days: positive (value.session_max_days, 'session_max_days', 7),
        login_lockout_failures: positive (value.login_lockout_failures, 'login_lockout_failures', 10),
        login_lockout_minutes: positive (value.login_lockout_minutes, 'login_lockout_minutes', 15),
        stale_hours: positive (value.stale_hours, 'stale_hours', 36),
        maintenance_time: time (value.maintenance_time, 'maintenance_time', '05:00'),
        low_disk_percent: percent (value.low_disk_percent, 'low_disk_percent', 10),
        sendmail_path: absolute (value.sendmail_path, 'sendmail_path', '/usr/sbin/sendmail'),
        ...value.download_max_bytes === undefined ? {} : { download_max_bytes: number (value.download_max_bytes, 'download_max_bytes') },
        client_config: {
            max_restore_entries_trivial: number (client.max_restore_entries_trivial, 'max_restore_entries_trivial', 1000),
            max_restore_size_trivial: number (client.max_restore_size_trivial, 'max_restore_size_trivial', 100 * 1024 * 1024)
        }
    };
}
/** `etc`, or the directory `BORG_WEBGUI_CONFIG_DIR` names: server.json, management.json and the secrets. */
export function configurationDirectory (): string {
    return path.resolve (process.env.BORG_WEBGUI_CONFIG_DIR ?? './etc');
}
export function configurationFile (): string {
    return path.join (configurationDirectory (), 'server.json');
}
export const MIGRATE_COMMAND = 'npm run setup -- migrate';
/** Startup refuses a deployment that still only has config.js: it is converted once, never evaluated by the server. */
export function requireJsonSettings (): void {
    if (existsSync (configurationFile ())) return;
    if (existsSync (path.resolve ('config.js'))) throw Error ('config.js is no longer read by the server. Convert it once with: ' + MIGRATE_COMMAND);
    throw Error (configurationFile () + ' is missing. Create it and the first administrator with: npm run setup -- admin');
}
export function readConfig (): Config {
    return parseConfigValue (JSON.parse (readFileSync (configurationFile (), 'utf8')));
}

/** The current settings, re-read when server.json changes. Ports need a restart. */
export class LiveConfig {
    private watcher?: FSWatcher;
    private retry?: ReturnType<typeof setTimeout>;
    constructor (public current: Config) {}
    watch (): void {
        this.watcher?.close ();
        try {
            this.watcher = watch (configurationFile (), { persistent: false }, () => { this.reload (); });
            this.watcher.once ('error', () => { this.scheduleRetry (); });
        } catch { this.scheduleRetry (); }
    }
    private scheduleRetry (): void {
        clearTimeout (this.retry);
        this.retry = setTimeout (() => { this.reload (); }, 5000);
        this.retry.unref ();
    }
    private reload (): void {
        clearTimeout (this.retry);
        try {
            this.current = readConfig ();
            console.log ('re-loaded config');
            // Editors replace the file; the old watcher would observe the unlinked inode.
            this.watch ();
        } catch { this.scheduleRetry (); }
    }
    close (): void { this.watcher?.close (); clearTimeout (this.retry); }
}

async function exists (filename: string): Promise<boolean> {
    try { await fs.lstat (filename); return true; }
    catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
        throw error;
    }
}
/** Creates server.json with the defaults unless it exists. A config.js deployment must be migrated first. */
export async function initializeJsonSettings (directory: string): Promise<void> {
    const filename = path.join (directory, 'server.json');
    if (await exists (filename)) return;
    if (await exists (path.resolve ('config.js'))) throw Error ('config.js must be converted first: ' + MIGRATE_COMMAND);
    await fs.writeFile (filename, JSON.stringify (DEFAULT_SETTINGS, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

const HOOKS = ['hook_preroutes', 'hook_postroutes', 'hook_poststartup'];
export interface LegacyConversion {
    /** server.json content, still with data/borg_repo/borg_backup_log for the management migration. */
    settings: Record<string, unknown>;
    users: Record<string, { pwd: string }>;
    /** Names of hook functions that were left out. */
    droppedHooks: string[];
}
/**
 * Reads config.js (a JavaScript object expression) for the one-time migration. Its hooks cannot be
 * kept: the conversion refuses them unless `dropHooks` is set.
 */
export function convertLegacyConfig (source: string, dropHooks: boolean): LegacyConversion {
    // The administrator's own file; evaluated once by the migration command, never by the server.
    const input: unknown = vm.runInNewContext ('(' + source + '\n)', vm.createContext (), { timeout: 1000, filename: 'config.js' });
    const value = object (input, 'config.js');
    const hooks = Object.keys (value).filter (key => typeof value[key] === 'function');
    const unknown = hooks.filter (key => !HOOKS.includes (key));
    if (unknown.length) throw Error ('config.js contains functions that are not hooks: ' + unknown.join (', '));
    if (hooks.length && !dropHooks) {
        throw Error ('config.js contains hooks (' + hooks.join (', ') + '), which are no longer supported. Move their behaviour elsewhere, then run ' + MIGRATE_COMMAND + ' --drop-hooks');
    }
    // A JSON round trip leaves plain data from the other context.
    const plain = object (JSON.parse (JSON.stringify (value)), 'config.js');
    const users: Record<string, { pwd: string }> = {};
    for (const [name, user] of Object.entries (object (plain.auth ?? {}, 'auth'))) {
        const pwd = object (user, 'auth user').pwd;
        if (typeof pwd !== 'string') throw Error ('auth.' + name + '.pwd must be a string');
        Object.defineProperty (users, name, { value: { pwd }, enumerable: true });
    }
    const settings = { ...plain };
    delete settings.auth;
    // Validates the remaining settings before anything is written.
    parseConfigValue (settings);
    return { settings, users, droppedHooks: hooks };
}
