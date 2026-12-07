import path from 'node:path';
import { z } from 'zod';
import { Temporal } from '@js-temporal/polyfill';
import { normalizeRepository } from './backup-repository';

export const idSchema = z.string ().regex (/^[a-zA-Z0-9][a-zA-Z0-9._%-]{0,63}$/);
export const userIdSchema = z.string ().regex (/^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,63}$/);
export const line = z.string ().min (1).max (4096).refine (value => [...value].every (char => char.charCodeAt (0) >= 32 && char.charCodeAt (0) !== 127), 'Control characters are not allowed');
const absolutePath = line.refine (value => value.startsWith ('/'), 'Use an absolute path');
const name = line.max (120);
/** Set by the store on every saved change of the object (1 when created); input values are ignored. */
const revision = z.number ().int ().min (1).default (1);
/** Both the scheduler (Temporal) and the display (Intl) must know the time zone; they differ, e.g. for "−01:00" with a minus sign. */
const timezone = z.string ().max (100).refine (value => {
    try {
        new Intl.DateTimeFormat ('en', { timeZone: value });
        Temporal.Instant.fromEpochMilliseconds (0).toZonedDateTimeISO (value);
        return true;
    } catch { return false; }
}, 'Unknown timezone');

export const scheduleSchema = z.strictObject ({
    frequency: z.enum (['daily', 'weekly', 'monthly']).default ('daily'),
    timezone: timezone.default (() => Intl.DateTimeFormat ().resolvedOptions ().timeZone),
    times: z.array (z.string ().regex (/^(?:[01]\d|2[0-3]):[0-5]\d$/)).min (1).max (24).default (['03:00']),
    weekdays: z.array (z.number ().int ().min (1).max (7)).max (7).default ([1, 2, 3, 4, 5, 6, 7]),
    monthdays: z.array (z.number ().int ().min (1).max (31)).max (31).default ([1]),
    /** Run once at startup when the latest slot was missed less than this many hours ago. */
    catchUpHours: z.number ().int ().min (0).max (48).default (0)
}).refine (value => value.frequency !== 'weekly' || value.weekdays.length > 0, 'Choose at least one weekday')
    .refine (value => value.frequency !== 'monthly' || value.monthdays.length > 0, 'Choose at least one month day');
export const DEFAULT_RETENTION = { enabled: true, daily: 14, weekly: 8, monthly: 24, yearly: 10 };
export const retentionSchema = z.strictObject ({
    enabled: z.boolean ().default (true),
    daily: z.number ().int ().min (0).max (10000).default (14),
    weekly: z.number ().int ().min (0).max (10000).default (8),
    monthly: z.number ().int ().min (0).max (10000).default (24),
    yearly: z.number ().int ().min (0).max (10000).default (10)
}).refine (value => !value.enabled || value.daily + value.weekly + value.monthly + value.yearly > 0, 'Keep at least one generation');
export const compressionSchema = z.enum (['lz4', 'zstd,3', 'zstd,6', 'none']);
export const templateIds = ['linux', 'caches', 'trash', 'development', 'webgui', 'provided', 'provided-replacement'] as const;
const DEFAULT_TEMPLATES = ['linux', 'caches', 'trash', 'webgui'] as const;
export const accessLevels = ['none', 'browse', 'restore', 'operate'] as const;
export type AccessLevel = typeof accessLevels[number];

/** `borg extract` options a restore may add; everything else could write outside the restore folder or change semantics. */
export function extractArgsProblem (args: readonly string[]): string | undefined {
    for (let index = 0; index < args.length; index++) {
        const arg = args[index] ?? '';
        if (arg === '--sparse' || arg === '--numeric-ids' || /^--strip-components=\d{1,3}$/.test (arg)) continue;
        if (arg === '--strip-components' && /^\d{1,3}$/.test (args[index + 1] ?? '')) { index++; continue; }
        return arg;
    }
    return undefined;
}
export const EXTRACT_ARGS_ALLOWED = '--sparse, --numeric-ids, --strip-components N';

export const originSchema = z.discriminatedUnion ('type', [
    z.strictObject ({ type: z.literal ('local') }),
    z.strictObject ({ type: z.literal ('ssh-pull'),
        host: z.string ().min (1).max (255).regex (/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/),
        user: z.string ().min (1).max (64).regex (/^[a-zA-Z_][a-zA-Z0-9_-]*$/),
        port: z.number ().int ().min (1).max (65535).default (22),
        credential: idSchema.optional () }),
    // Archives are written by another program; the server only keeps their restore index.
    z.strictObject ({ type: z.literal ('external') })
]);
/** A shell command (`sh -c`) run as the service account (root), with a time limit. */
export const hookSchema = z.strictObject ({
    command: line,
    timeoutMinutes: z.number ().int ().min (1).max (1440).default (10)
});
/** Restore index formats: bOt (tree.js, authoritative) and SQLite (VALIDATE_SQLITE_FOR_INDEX.md, shadow mode). */
export const indexFormatSchema = z.enum (['bot', 'sqlite']);
export const destinationSchema = z.strictObject ({
    /** Archive prefix (`ID-YYYY-MM-DD-hhmmss`), restore tree name and job target. */
    id: idSchema,
    name,
    repository: idSchema,
    enabled: z.boolean ().default (false),
    schedule: scheduleSchema.default (() => scheduleSchema.parse ({})),
    /** Absent for external sources; filled with the defaults for the others. */
    retention: retentionSchema.optional (),
    compression: compressionSchema.optional (),
    timeoutMinutes: z.number ().int ().min (1).max (10080).default (720),
    index: z.boolean ().default (true),
    /** Exclusions of this destination only, in addition to the source's. */
    extraPatterns: z.array (line).max (1000).default ([]),
    /** An existing restore tree (migrated legacy trees); otherwise data/managed/ID-data-tree.bin. */
    indexFile: line.optional (),
    /**
     * Restore index formats the index stage keeps; absent: `['bot']`. `['bot', 'sqlite']` also keeps the
     * SQLite index next to the bOt file (shadow mode); bOt stays authoritative.
     */
    indexFormats: z.array (indexFormatSchema).min (1).max (2)
        .refine (formats => formats.includes ('bot') && new Set (formats).size === formats.length, 'indexFormats is ["bot"] or ["bot", "sqlite"]').optional (),
    /** The index restore views read; absent: `bot`. `sqlite` needs `sqlite` in `indexFormats`. */
    servedIndex: indexFormatSchema.optional ()
});
export const sourceSchema = z.strictObject ({
    id: idSchema,
    name,
    revision,
    origin: originSchema,
    paths: z.array (absolutePath).max (100).default ([]),
    exclude: z.strictObject ({
        templates: z.array (z.enum (templateIds)).max (templateIds.length).default (() => [...DEFAULT_TEMPLATES]),
        patterns: z.array (line).max (1000).default ([])
    }).default (() => ({ templates: [...DEFAULT_TEMPLATES], patterns: [] })),
    options: z.strictObject ({
        oneFileSystem: z.boolean ().default (true),
        excludeCaches: z.boolean ().default (true)
    }).default (() => ({ oneFileSystem: true, excludeCaches: true })),
    /** Commands around `borg create`, on the host that is backed up; null: none. */
    hooks: z.strictObject ({ before: hookSchema.nullable ().default (null), after: hookSchema.nullable ().default (null) })
        .default (() => ({ before: null, after: null })),
    restore: z.strictObject ({
        directory: line.default ('./restore'),
        keepDays: z.number ().int ().min (0).max (3650).default (0),
        extractArgs: z.array (z.string ().max (64)).max (8).default ([])
            .refine (args => extractArgsProblem (args) === undefined, 'Allowed extract arguments: ' + EXTRACT_ARGS_ALLOWED)
    }).default (() => ({ directory: './restore', keepDays: 0, extractArgs: [] })),
    destinations: z.array (destinationSchema).max (100).default ([])
}).transform (source => {
    if (source.origin.type === 'external') return source;
    // Managed destinations always carry their retention and compression explicitly.
    return { ...source, destinations: source.destinations.map (destination => ({ ...destination,
        retention: destination.retention ?? { ...DEFAULT_RETENTION }, compression: destination.compression ?? 'lz4' })) };
});
export const repositorySchema = z.strictObject ({
    id: idSchema,
    name,
    revision,
    location: line.refine (value => !value.startsWith ('-') && !value.includes ('::'), 'Invalid repository location').transform (normalizeRepository),
    credential: idSchema.optional (),
    /** Borg's repository ID, recorded from the first successful backup. */
    borgId: z.string ().regex (/^[0-9a-f]{64}$/).optional (),
    maintenance: z.strictObject ({
        /** After every prune, or weekly at the maintenance time on Sundays. */
        compact: z.enum (['never', 'after-prune', 'weekly']).default ('never'),
        /** Scheduled `borg check` at the maintenance time when this many days passed since the last one; 0 = off. */
        checkEveryDays: z.number ().int ().min (0).max (3650).default (0),
        verifyData: z.boolean ().default (false)
    }).default (() => ({ compact: 'never' as const, checkEveryDays: 0, verifyData: false })),
    keyExportedAt: z.iso.datetime ().nullable ().default (null)
});
/** The passphrase is kept in `etc/secrets/credential-ID`, never in the document. */
export const credentialSchema = z.strictObject ({
    id: idSchema,
    name,
    revision,
    sshIdentityFile: absolutePath.optional ()
});
export const userSchema = z.strictObject ({
    id: userIdSchema,
    revision,
    /** When the account was created (absent for older accounts): a new account of the same name does not own older restores. */
    createdAt: z.iso.datetime ().optional (),
    passwordHash: z.string ().startsWith ('$argon2'),
    enabled: z.boolean ().default (true),
    admin: z.boolean ().default (false),
    /** Level per source ID; `*` applies to every source, including future ones. */
    access: z.record (z.string ().regex (/^(?:\*|[a-zA-Z0-9][a-zA-Z0-9._%-]{0,63})$/), z.enum (accessLevels)).default ({})
        .refine (value => Object.keys (value).length <= 1000, 'Too many access entries')
});
/** One address; no display names, so a recipient cannot add headers or other recipients. */
export const emailAddressSchema = z.string ().max (254).regex (/^[^\s@<>()[\],;:"\\]+@[^\s@<>()[\],;:"\\]+$/, 'Invalid email address');
export const notificationSettingsSchema = z.strictObject ({
    /** Recipients of notification emails, sent with the local sendmail. */
    email: z.array (emailAddressSchema).max (50).default ([]),
    /** Receives every notification as a JSON POST; its bearer token is kept in `etc/secrets/webhook-token`. */
    webhook: z.url ({ protocol: /^https?$/ }).max (2048).nullable ().default (null),
    /** A destination without a successful run for this long is stale; null: `stale_hours` of server.json. */
    staleHours: z.number ().int ().min (1).max (8760).nullable ().default (null),
    /** Also notify when a run finishes with warnings. */
    warnings: z.boolean ().default (false)
});
export const settingsSchema = z.strictObject ({
    revision,
    notifications: notificationSettingsSchema.default (() => notificationSettingsSchema.parse ({})),
    /** `/metrics`; its bearer token is kept in `etc/secrets/metrics-token`. */
    metrics: z.strictObject ({ enabled: z.boolean ().default (false) }).default (() => ({ enabled: false }))
});

export const managementSchema = z.strictObject ({
    version: z.literal (2),
    /** The highest revision any removed object had: a new object starts above it, so a stale revision never matches a recreated object. */
    revisionFloor: z.number ().int ().min (0).default (0),
    sources: z.array (sourceSchema).max (1000).default ([]),
    repositories: z.array (repositorySchema).max (1000).default ([]),
    credentials: z.array (credentialSchema).max (1000).default ([]),
    users: z.array (userSchema).max (1000).default ([]),
    settings: settingsSchema.default (() => settingsSchema.parse ({}))
}).superRefine ((value, ctx) => {
    const issue = (message: string) => { ctx.addIssue ({ code: 'custom', message }); };
    for (const key of ['sources', 'repositories', 'credentials', 'users'] as const) {
        const ids = value[key].map (item => item.id);
        const duplicate = ids.find ((id, index) => ids.indexOf (id) !== index);
        if (duplicate !== undefined) issue ('Duplicate ' + key.slice (0, -1) + ' ID: ' + duplicate);
    }
    const credentials = new Set (value.credentials.map (item => item.id));
    const repositories = new Set (value.repositories.map (item => item.id));
    const locations = new Map (value.repositories.map (item => [item.id, item.location]));
    for (const repository of value.repositories) {
        if (repository.credential !== undefined && !credentials.has (repository.credential)) issue ('Unknown credential ' + repository.credential + ' in repository ' + repository.id);
    }
    const destinations = value.sources.flatMap (source => source.destinations);
    const seen = new Set<string> ();
    for (const source of value.sources) {
        const external = source.origin.type === 'external';
        if (source.origin.type === 'ssh-pull' && source.origin.credential !== undefined && !credentials.has (source.origin.credential)) {
            issue ('Unknown credential ' + source.origin.credential + ' in source ' + source.id);
        }
        if (external && source.paths.length) issue ('External source ' + source.id + ' has no paths');
        if (external && (source.hooks.before !== null || source.hooks.after !== null)) issue ('External source ' + source.id + ' has no hooks');
        if (!external && !source.paths.length) issue ('Source ' + source.id + ' needs at least one path');
        // Different IDs may name the same repository: locations decide (normalized when parsed).
        const used = new Set<string> ();
        for (const destination of source.destinations) {
            if (seen.has (destination.id)) issue ('Duplicate destination ID: ' + destination.id);
            seen.add (destination.id);
            // A prune glob `ID-*` must never match another destination's archives.
            const overlapping = destinations.find (other => other.id.startsWith (destination.id + '-'));
            if (overlapping) issue ('Archive prefixes must not overlap: ' + destination.id + ' and ' + overlapping.id);
            if (!repositories.has (destination.repository)) issue ('Unknown repository ' + destination.repository + ' in destination ' + destination.id);
            const location = locations.get (destination.repository) ?? destination.repository;
            if (used.has (location)) issue ('Two destinations of source ' + source.id + ' use repository ' + destination.repository + ' (' + location + ')');
            used.add (location);
            if (external && (destination.retention !== undefined || destination.compression !== undefined)) {
                issue ('Destinations of external source ' + source.id + ' have no retention or compression');
            }
            if (destination.indexFile !== undefined && path.basename (destination.indexFile) !== destination.id + '-data-tree.bin') {
                issue ('The index file of ' + destination.id + ' must be named ' + destination.id + '-data-tree.bin');
            }
            if (destination.servedIndex === 'sqlite' && !destination.indexFormats?.includes ('sqlite')) {
                issue ('Destination ' + destination.id + ' can only serve the SQLite index when its indexFormats contain "sqlite"');
            }
        }
    }
    const sources = new Set (value.sources.map (source => source.id));
    for (const user of value.users) {
        for (const key of Object.keys (user.access)) if (key !== '*' && !sources.has (key)) issue ('Unknown source ' + key + ' in access of user ' + user.id);
    }
});

export type BackupSchedule = z.infer<typeof scheduleSchema>;
export type Retention = z.infer<typeof retentionSchema>;
export type Origin = z.infer<typeof originSchema>;
export type Hook = z.infer<typeof hookSchema>;
export type Source = z.infer<typeof sourceSchema>;
export type Destination = z.infer<typeof destinationSchema>;
export type Repository = z.infer<typeof repositorySchema>;
export type Credential = z.infer<typeof credentialSchema>;
export type ManagedUser = z.infer<typeof userSchema>;
export type ManagementDocument = z.infer<typeof managementSchema>;
export type Settings = z.infer<typeof settingsSchema>;
export type Collection = 'sources' | 'repositories' | 'credentials' | 'users' | 'settings';
/** Secrets of the settings, kept next to the credentials' passphrases. */
export type SettingSecret = 'webhook-token' | 'metrics-token';

const rank: Record<AccessLevel, number> = { none: 0, browse: 1, restore: 2, operate: 3 };
/** The user's level for a source: the higher of its own entry and `*`. Unknown sources only get `*`. */
export function accessLevel (user: ManagedUser, sourceId: string | undefined): AccessLevel {
    if (!user.enabled) return 'none';
    if (user.admin) return 'operate';
    // Source IDs such as "constructor" must not reach Object.prototype.
    const entry = (key: string): AccessLevel => Object.hasOwn (user.access, key) ? user.access[key] ?? 'none' : 'none';
    const own = sourceId === undefined || sourceId === '*' ? 'none' : entry (sourceId);
    const all = entry ('*');
    return rank[own] >= rank[all] ? own : all;
}
/** `browse` = archive lists and listings; `restore` = + restores and their logs; `operate` = + start/cancel backups and read their logs. */
export function permits (user: ManagedUser, sourceId: string | undefined, level: Exclude<AccessLevel, 'none'>): boolean {
    return rank[accessLevel (user, sourceId)] >= rank[level];
}
export function maxLevel (a: AccessLevel, b: AccessLevel): AccessLevel { return rank[a] >= rank[b] ? a : b; }

export function publicUser (user: ManagedUser): Omit<ManagedUser, 'passwordHash'> {
    return { id: user.id, revision: user.revision, enabled: user.enabled, admin: user.admin, access: user.access };
}
export function publicCredential (credential: Credential, hasPassphrase: boolean): Credential & { hasPassphrase: boolean } {
    return { ...credential, hasPassphrase };
}
/** Source ID of every destination. */
export function destinationSources (document: ManagementDocument): Map<string, Source> {
    return new Map (document.sources.flatMap (source => source.destinations.map (destination => [destination.id, source] as const)));
}
