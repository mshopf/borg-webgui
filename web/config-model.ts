// The configuration as the administration views edit it: drafts of sources and destinations, schedule
// and retention wording, and the retention preview. No DOM.
import type { Schedule } from './types.js';

export type Compression = 'lz4' | 'zstd,3' | 'zstd,6' | 'none';
export interface Retention { enabled: boolean; daily: number; weekly: number; monthly: number; yearly: number }
export type Origin = { type: 'local' } | { type: 'ssh-pull'; host: string; user: string; port: number; credential?: string } | { type: 'external' };
export interface Destination {
    id: string;
    name: string;
    repository: string;
    enabled: boolean;
    schedule: Schedule;
    retention?: Retention;
    compression?: Compression;
    timeoutMinutes: number;
    index: boolean;
    extraPatterns: string[];
    indexFile?: string;
    /** Set in the configuration file only; the form keeps them. `sqlite`: shadow mode. */
    indexFormats?: ('bot' | 'sqlite')[];
    servedIndex?: 'bot' | 'sqlite';
}
/** A shell command around `borg create`, run as root on the host that is backed up. */
export interface Hook { command: string; timeoutMinutes: number }
export interface Source {
    id: string;
    name: string;
    revision?: number;
    origin: Origin;
    paths: string[];
    exclude: { templates: string[]; patterns: string[] };
    options: { oneFileSystem: boolean; excludeCaches: boolean };
    hooks?: { before: Hook | null; after?: Hook | null };
    /** `keepDays`: restore folders are removed that many days after the restore; 0 keeps them. */
    restore: { directory: string; keepDays?: number; extractArgs: string[] };
    destinations: Destination[];
}
export interface Repository {
    id: string;
    name: string;
    revision?: number;
    location: string;
    credential?: string;
    borgId?: string | null;
    maintenance: { compact: 'never' | 'after-prune' | 'weekly'; checkEveryDays: number; verifyData: boolean };
    keyExportedAt?: string | null;
}
export interface Credential {
    id: string;
    name: string;
    revision?: number;
    sshIdentityFile?: string;
    hasPassphrase?: boolean;
    /** Write only: sets the passphrase. */
    passphrase?: string;
    /** Write only: removes the stored passphrase. */
    clearPassphrase?: boolean;
}
/** Notifications and `/metrics`; tokens are write only like passphrases. */
export interface Settings {
    revision: number;
    notifications: {
        email: string[];
        webhook: string | null;
        /** Null: `stale_hours` of server.json. */
        staleHours: number | null;
        warnings: boolean;
        hasWebhookToken?: boolean;
        /** Write only: sets the webhook's bearer token. */
        webhookToken?: string;
        /** Write only: removes it. */
        clearWebhookToken?: boolean;
    };
    metrics: { enabled: boolean; hasToken?: boolean; token?: string; clearToken?: boolean };
}
export interface Template { id: string; name: string; description: string; patterns: string[] }
export interface ConfigUser {
    id: string;
    revision?: number;
    enabled: boolean;
    admin: boolean;
    access: Record<string, 'none' | 'browse' | 'restore' | 'operate'>;
    /** Write only: sets the password. */
    password?: string;
}
/** `GET /api/admin/config`. */
export interface AdminConfig {
    sources: Source[];
    repositories: Repository[];
    credentials: Credential[];
    users: ConfigUser[];
    settings: Settings;
    templates: Template[];
    serverTimezone: string;
}

export const DEFAULT_RETENTION: Retention = { enabled: true, daily: 14, weekly: 8, monthly: 24, yearly: 10 };
export const DEFAULT_TEMPLATES = ['linux', 'caches', 'trash', 'webgui'];
export const COMPRESSIONS: readonly { value: Compression; label: string }[] = [
    { value: 'lz4', label: 'lz4, fast' }, { value: 'zstd,3', label: 'zstd level 3' }, { value: 'zstd,6', label: 'zstd level 6' }, { value: 'none', label: 'No compression' }];

/** An ID from a name: "File server" → "file-server". */
export function slug (name: string): string {
    return name.toLowerCase ().normalize ('NFKD').replace (/[\u0300-\u036f]/g, '').replace (/[^a-z0-9]+/g, '-').replace (/^-+|-+$/g, '').slice (0, 64);
}
export const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._%-]{0,63}$/;

export function newSource (): Source {
    return { id: '', name: '', origin: { type: 'local' }, paths: [], exclude: { templates: [...DEFAULT_TEMPLATES], patterns: [] },
        options: { oneFileSystem: true, excludeCaches: true }, hooks: { before: null, after: null }, restore: { directory: './restore', keepDays: 0, extractArgs: [] }, destinations: [] };
}
/** A destination on the first repository the source does not use yet; scheduling starts disabled. */
export function newDestination (source: Source, repositories: readonly Repository[], timezone: string): Destination {
    const used = new Set (source.destinations.map (destination => destination.repository));
    const repository = repositories.find (item => !used.has (item.id)) ?? repositories[0];
    const destination: Destination = { id: destinationId (source.id, repository?.id ?? 'backup'), name: repository?.name ?? 'Backup', repository: repository?.id ?? '', enabled: false,
        schedule: { frequency: 'daily', timezone, times: ['03:00'], weekdays: [1, 2, 3, 4, 5, 6, 7], monthdays: [1], catchUpHours: 0 },
        timeoutMinutes: 720, index: true, extraPatterns: [] };
    return source.origin.type === 'external' ? destination : { ...destination, retention: { ...DEFAULT_RETENTION }, compression: 'lz4' };
}
export function destinationId (sourceId: string, repositoryId: string): string {
    return ((sourceId || 'source') + '-' + repositoryId).slice (0, 64);
}
/** External sources have no hooks, and their destinations no retention and compression; managed ones always have them. */
export function withOrigin (source: Source, origin: Origin): Source {
    const external = origin.type === 'external';
    const hooks = external && (source.hooks?.before || source.hooks?.after) ? { ...source.hooks, before: null, after: null } : source.hooks;
    return { ...source, origin, paths: external ? [] : source.paths, ...hooks ? { hooks } : {}, destinations: source.destinations.map (destination => {
        if (external) {
            const rest = { ...destination };
            delete rest.retention;
            delete rest.compression;
            return rest;
        }
        return { ...destination, retention: destination.retention ?? { ...DEFAULT_RETENTION }, compression: destination.compression ?? 'lz4' };
    }) };
}

/** Lines of a text field: trimmed, without empty ones. */
export function lines (text: string): string[] {
    return text.split ('\n').map (line => line.trim ()).filter (line => line !== '');
}
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray (value);
const withIds = (value: unknown): value is { id: unknown }[] => Array.isArray (value) && value.every (item => isRecord (item) && 'id' in item);
/**
 * How many fields differ between two versions of an object. Lists of objects with IDs are compared item
 * by item (an added or removed item counts once); other values count once when they differ.
 */
export function changedFields (a: unknown, b: unknown): number {
    if (withIds (a) && withIds (b)) {
        const left = new Map (a.map (item => [item.id, item])), right = new Map (b.map (item => [item.id, item]));
        let changed = 0;
        for (const [id, item] of left) changed += right.has (id) ? changedFields (item, right.get (id)) : 1;
        for (const id of right.keys ()) if (!left.has (id)) changed++;
        return changed;
    }
    if (isRecord (a) && isRecord (b)) {
        let changed = 0;
        for (const key of new Set ([...Object.keys (a), ...Object.keys (b)])) if (key !== 'revision') changed += changedFields (a[key], b[key]);
        return changed;
    }
    return JSON.stringify (a) === JSON.stringify (b) ? 0 : 1;
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WEEKDAY_NAMES = ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'];
export function weekdayLabel (day: number): string { return WEEKDAYS[day - 1] ?? String (day); }
/** "Daily at 03:00", "Sundays at 04:00", "Mon, Wed at 03:00, 15:00", "Monthly on 1, 15 at 03:00"; "Manual only" when disabled. */
export function scheduleText (schedule: Schedule, enabled = true): string {
    if (!enabled) return 'Manual only';
    const times = ' at ' + [...new Set (schedule.times)].sort ().join (', ');
    if (schedule.frequency === 'weekly') {
        const days = [...new Set (schedule.weekdays)].sort ((a, b) => a - b);
        if (days.length === 7) return 'Daily' + times;
        if (days.join () === '1,2,3,4,5') return 'Weekdays' + times;
        if (days.length === 1) return (WEEKDAY_NAMES[(days[0] ?? 1) - 1] ?? '') + times;
        return days.map (weekdayLabel).join (', ') + times;
    }
    if (schedule.frequency === 'monthly') return 'Monthly on ' + [...new Set (schedule.monthdays)].sort ((a, b) => a - b).join (', ') + times;
    return 'Daily' + times;
}
/** "14 d, 8 w, 24 m, 10 y"; "All archives" without pruning. */
export function keepsText (retention: Retention | undefined): string {
    if (!retention) return '';
    if (!retention.enabled) return 'All archives';
    const parts: [number, string][] = [[retention.daily, 'd'], [retention.weekly, 'w'], [retention.monthly, 'm'], [retention.yearly, 'y']];
    return parts.filter (([count]) => count > 0).map (([count, unit]) => String (count) + ' ' + unit).join (', ');
}

export type KeepRule = 'daily' | 'weekly' | 'monthly' | 'yearly';
export interface KeepPreview {
    /** Kept archives: age in days and the rule that keeps them. */
    ticks: { age: number; rule: KeepRule }[];
    /** Age of the oldest kept archive in days. */
    oldest: number;
}
/** The simulated history reaches this far back; longer retention is shown up to here. */
const HORIZON_DAYS = 50 * 366;
const pad = (value: number) => String (value).padStart (2, '0');
/** Monday-based ISO week of a date, as "2026-W49". */
function isoWeek (date: Date): string {
    const thursday = new Date (date.getFullYear (), date.getMonth (), date.getDate () + 3 - (date.getDay () + 6) % 7);
    const firstThursday = new Date (thursday.getFullYear (), 0, 4);
    const week = 1 + Math.round (((thursday.getTime () - firstThursday.getTime ()) / 86400000 - 3 + (firstThursday.getDay () + 6) % 7) / 7);
    return String (thursday.getFullYear ()) + '-W' + pad (week);
}
/**
 * Which archives `borg prune` keeps once the schedule has run for long enough: one archive per scheduled
 * day, then Borg's rules (newest first; each rule keeps the newest archive of each period not already
 * kept by an earlier rule, up to its count).
 */
export function retentionPreview (schedule: Schedule, retention: Retention, now: Date = new Date ()): KeepPreview {
    const archives: { age: number; date: Date }[] = [];
    for (let age = 0; age < HORIZON_DAYS; age++) {
        const date = new Date (now.getFullYear (), now.getMonth (), now.getDate () - age);
        const runs = schedule.frequency === 'weekly' ? schedule.weekdays.includes ((date.getDay () + 6) % 7 + 1)
            : schedule.frequency === 'monthly' ? schedule.monthdays.includes (date.getDate ()) : true;
        if (runs) archives.push ({ age, date });
    }
    const periods: [KeepRule, number, (date: Date) => string][] = [
        ['daily', retention.daily, date => String (date.getFullYear ()) + '-' + pad (date.getMonth () + 1) + '-' + pad (date.getDate ())],
        ['weekly', retention.weekly, isoWeek],
        ['monthly', retention.monthly, date => String (date.getFullYear ()) + '-' + pad (date.getMonth () + 1)],
        ['yearly', retention.yearly, date => String (date.getFullYear ())]];
    const kept = new Map<number, KeepRule> ();
    for (const [rule, count, period] of periods) {
        let last: string | undefined, found = 0;
        if (count <= 0) continue;
        for (const archive of archives) {
            const current = period (archive.date);
            if (current === last) continue;
            last = current;
            if (kept.has (archive.age)) continue;
            kept.set (archive.age, rule);
            if (++found >= count) break;
        }
    }
    const ticks = [...kept].map (([age, rule]) => ({ age, rule })).sort ((a, b) => a.age - b.age);
    return { ticks, oldest: ticks.at (-1)?.age ?? 0 };
}
/** "10 years", "8 months", "3 weeks", "5 days" */
export function span (days: number): string {
    const unit = (value: number, name: string) => String (value) + ' ' + name + (value === 1 ? '' : 's');
    if (days < 14) return unit (days, 'day');
    if (days < 61) return unit (Math.round (days / 7), 'week');
    if (days < 730) return unit (Math.round (days / 30.44), 'month');
    return unit (Math.round (days / 365.25), 'year');
}

export interface AuditEntry { id: number; at: string; user: string; action: string; target: string; detail: Record<string, unknown> }
const auditObjects: Record<string, string> = { source: 'source', repository: 'repository', credential: 'credential', user: 'user', backup: 'backup',
    index: 'index refresh', initialize: 'initialization', check: 'check', compact: 'compaction', restore: 'restore', download: 'download', cleanup: 'cleanup', settings: 'settings' };
const auditVerbs: Record<string, string> = { save: 'Saved', delete: 'Deleted', run: 'Started', cancel: 'Cancelled', request: 'Requested' };
const auditSpecial: Record<string, string> = { 'session.login': 'Signed in', 'session.logout': 'Signed out', 'session.failed': 'Sign-in failed',
    'session.lockout': 'Locked out', 'config.migrate': 'Migrated the configuration', 'repository.key-export': 'Exported key', 'restore.download': 'Downloaded',
    'restore.cleanup': 'Removed old restores', 'notification.test': 'Sent test notification', 'notification.failed': 'Notification failed' };
/** "Saved source", "Cancelled restore", "Signed in"; unknown actions as they are. */
export function auditAction (action: string): string {
    if (Object.hasOwn (auditSpecial, action)) return auditSpecial[action] ?? action;
    const [object = '', verb = ''] = action.split ('.');
    const what = Object.hasOwn (auditObjects, object) ? auditObjects[object] : undefined;
    const done = Object.hasOwn (auditVerbs, verb) ? auditVerbs[verb] : undefined;
    return what && done ? done + ' ' + what : action;
}
/** "created; access added: web: restore; password changed": the recorded details in words. */
export function auditDetail (detail: Record<string, unknown>): string {
    const words = (key: string) => key.replace (/([A-Z])/g, ' $1').toLowerCase ();
    const parts: string[] = [];
    for (const [key, value] of Object.entries (detail)) {
        if (value === false || value === null || value === undefined || (Array.isArray (value) && !value.length)) continue;
        if (value === true) parts.push (words (key));
        else if (Array.isArray (value)) parts.push (words (key) + ': ' + value.map (item => typeof item === 'object' && item !== null ? JSON.stringify (item) : String (item)).join (', '));
        else if (typeof value === 'string' || typeof value === 'number') parts.push (words (key) + ': ' + String (value));
        else parts.push (words (key) + ': ' + JSON.stringify (value));
    }
    return parts.join ('; ');
}
