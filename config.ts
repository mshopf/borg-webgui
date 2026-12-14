import { readFileSync, existsSync, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config, DataConfig } from './types';

function object (value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray (value)) throw Error (label + ' must be an object');
    return value as Record<string, unknown>;
}
function string (value: unknown, label: string): string {
    if (typeof value !== 'string') throw Error (label + ' must be a string');
    return value;
}
function optionalString (value: unknown, label: string): string | undefined {
    return value === undefined ? undefined : string (value, label);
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
function port (value: unknown, label: string): number | undefined {
    if (value === undefined) return undefined;
    const result = number (value, label);
    if (result > 65535) throw Error (label + ' must be at most 65535');
    return result;
}
function hook<T extends (...args: never[]) => void> (value: unknown, label: string): T | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'function') throw Error (label + ' must be a function');
    return value as T;
}

/** config.js remains an executable object expression, including existing hooks. */
export function parseConfig (source: string): Config {
    const input: unknown = eval ('(' + source + ')');
    return parseConfigValue (input);
}
export function parseConfigValue (input: unknown): Config {
    const value = object (input, 'config');
    if (!Array.isArray (value.data)) throw Error ('config.data must be an array');
    const data: DataConfig[] = value.data.map ((item: unknown) => {
        const entry = object (item, 'config.data entry');
        if (entry.enable !== undefined && typeof entry.enable !== 'boolean') throw Error ('enable must be a boolean');
        if (entry.borg_args !== undefined && (!Array.isArray (entry.borg_args) || !entry.borg_args.every ((arg: unknown) => typeof arg === 'string'))) throw Error ('borg_args must be a string array');
        return {
            file: string (entry.file, 'file'), restore: string (entry.restore, 'restore'), enable: entry.enable === true,
            borg_repo: optionalString (entry.borg_repo, 'borg_repo'),
            borg_args: entry.borg_args
        };
    });
    const auth: Config['auth'] = {};
    for (const [name, user] of Object.entries (object (value.auth ?? {}, 'auth'))) {
        auth[name] = { pwd: string (object (user, 'auth user').pwd, 'pwd') };
    }
    const client = object (value.client_config ?? {}, 'client_config');
    return {
        httpPort: port (value.httpPort, 'httpPort'), httpsPort: port (value.httpsPort, 'httpsPort'),
        borg_repo: optionalString (value.borg_repo, 'borg_repo'),
        borg_backup_log: optionalString (value.borg_backup_log, 'borg_backup_log'),
        data, auth,
        max_cache_entries: number (value.max_cache_entries, 'max_cache_entries', 5000),
        max_status_entries: number (value.max_status_entries, 'max_status_entries', 30),
        lock_wait_seconds: number (value.lock_wait_seconds, 'lock_wait_seconds', 600),
        job_history_days: positive (value.job_history_days, 'job_history_days', 400),
        session_idle_minutes: positive (value.session_idle_minutes, 'session_idle_minutes', 480),
        session_max_days: positive (value.session_max_days, 'session_max_days', 7),
        login_lockout_failures: positive (value.login_lockout_failures, 'login_lockout_failures', 10),
        login_lockout_minutes: positive (value.login_lockout_minutes, 'login_lockout_minutes', 15),
        client_config: {
            max_restore_entries_trivial: number (client.max_restore_entries_trivial, 'max_restore_entries_trivial', 1000),
            max_restore_size_trivial: number (client.max_restore_size_trivial, 'max_restore_size_trivial', 100 * 1024 * 1024)
        },
        hook_preroutes: hook (value.hook_preroutes, 'hook_preroutes'),
        hook_postroutes: hook (value.hook_postroutes, 'hook_postroutes'),
        hook_poststartup: hook (value.hook_poststartup, 'hook_poststartup')
    };
}
export function configurationFile (): string {
    const json = path.resolve (process.env.BORG_WEBGUI_CONFIG_DIR ?? './etc', 'server.json');
    return existsSync (json) ? json : path.resolve ('config.js');
}
export function readConfig (): Config {
    const filename = configurationFile ();
    if (filename.endsWith ('.json')) {
        const value: unknown = JSON.parse (readFileSync (filename, 'utf8'));
        return parseConfigValue (value);
    }
    return parseConfig (readFileSync (filename, 'utf8'));
}

/** The current settings, re-read when the configuration file changes. Ports, data trees and hooks need a restart. */
export class LiveConfig {
    private watcher?: FSWatcher;
    private retry?: ReturnType<typeof setTimeout>;
    constructor (public current: Config) {}
    watch (): void {
        this.watcher?.close ();
        this.watcher = watch (configurationFile (), { persistent: false }, () => { this.reload (); });
    }
    private reload (): void {
        clearTimeout (this.retry);
        try {
            this.current = readConfig ();
            console.log ('re-loaded config');
            // Editors replace the file; the old watcher would observe the unlinked inode.
            this.watch ();
        } catch {
            this.retry = setTimeout (() => { this.reload (); }, 5000);
            this.retry.unref ();
        }
    }
    close (): void { this.watcher?.close (); clearTimeout (this.retry); }
}

/**
 * Create server.json once. Returns the legacy configuration it was derived from, so the caller can
 * import legacy users into management.json; password hashes and hooks are never copied into server.json.
 */
export async function initializeJsonSettings (directory: string): Promise<Config | undefined> {
    const filename = path.join (directory, 'server.json');
    try { await fs.access (filename); return undefined; }
    catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    }
    let legacyExists = false;
    try { await fs.lstat (path.resolve ('config.js')); legacyExists = true; }
    catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
    }
    // A malformed, unreadable, or broken legacy deployment must never become defaults.
    const legacy = legacyExists ? readConfig () : undefined;
    const settings = legacy ? serverSettings (legacy) : { httpPort: 8080, data: [], max_cache_entries: 5000, max_status_entries: 30, lock_wait_seconds: 600, job_history_days: 400,
        session_idle_minutes: 480, session_max_days: 7, login_lockout_failures: 10, login_lockout_minutes: 15 };
    await fs.writeFile (filename, JSON.stringify (settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return legacy;
}
/** The JSON-serializable runtime settings; users live in management.json, hooks cannot be serialized. */
function serverSettings (config: Config): Omit<Config, 'auth' | 'hook_preroutes' | 'hook_postroutes' | 'hook_poststartup'> {
    const settings: Partial<Config> = { ...config };
    delete settings.auth; delete settings.hook_preroutes; delete settings.hook_postroutes; delete settings.hook_poststartup;
    return { ...settings, data: config.data, max_cache_entries: config.max_cache_entries, max_status_entries: config.max_status_entries, lock_wait_seconds: config.lock_wait_seconds, job_history_days: config.job_history_days,
        session_idle_minutes: config.session_idle_minutes, session_max_days: config.session_max_days, login_lockout_failures: config.login_lockout_failures,
        login_lockout_minutes: config.login_lockout_minutes, client_config: config.client_config };
}
