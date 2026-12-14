import path from 'node:path';
import { z } from 'zod';
import { normalizeRepository } from '../backup/backup-repository';
import { exclusionTemplates } from './exclusion-templates';
import { DEFAULT_RETENTION, EXTRACT_ARGS_ALLOWED, extractArgsProblem, idSchema, line, managementSchema, maxLevel, scheduleSchema, templateIds } from './management-schema';
import type { AccessLevel, ManagementDocument } from './management-schema';

/** Version 1 of etc/management.json: flat backups[] with optional sourceId/sourceName, per-backup grants, passphrases inline. */
const absolutePath = line.refine (value => value.startsWith ('/'), 'Use an absolute path');
const v1Common = {
    id: idSchema, name: line.max (120), sourceId: idSchema.optional (), sourceName: line.max (120).optional (),
    enabled: z.boolean ().default (false),
    repository: line.transform (normalizeRepository),
    sources: z.array (absolutePath).min (1).max (100),
    credentialId: idSchema.optional (),
    schedule: scheduleSchema.default (() => scheduleSchema.parse ({})),
    exclusions: z.array (line).max (1000).default ([]),
    templates: z.array (z.enum (templateIds)).max (7).default (['linux', 'caches', 'trash', 'webgui']),
    compression: z.enum (['lz4', 'zstd,3', 'zstd,6', 'none']).default ('lz4'),
    oneFileSystem: z.boolean ().default (true),
    excludeCaches: z.boolean ().default (true),
    retention: z.strictObject ({
        enabled: z.boolean ().default (true), daily: z.number ().int ().min (0).default (14), weekly: z.number ().int ().min (0).default (8),
        monthly: z.number ().int ().min (0).default (24), yearly: z.number ().int ().min (0).default (10)
    }).default (() => ({ ...DEFAULT_RETENTION })),
    compact: z.boolean ().default (false),
    index: z.boolean ().default (true),
    restoreDirectory: line.default ('./restore'),
    timeoutMinutes: z.number ().int ().min (1).max (10080).default (720)
};
export const v1BackupSchema = z.discriminatedUnion ('mode', [
    z.strictObject ({ ...v1Common, mode: z.literal ('local') }),
    z.strictObject ({ ...v1Common, mode: z.literal ('pull'), remote: z.strictObject ({
        host: z.string ().min (1).max (255), user: z.string ().min (1).max (64), port: z.number ().int ().min (1).max (65535).default (22)
    }) })
]);
const v1DocumentSchema = z.strictObject ({
    version: z.literal (1), revision: z.number ().int ().min (0).default (0),
    backups: z.array (v1BackupSchema),
    users: z.array (z.strictObject ({
        id: z.string (), passwordHash: z.string (), enabled: z.boolean ().default (true), admin: z.boolean ().default (false),
        grants: z.array (z.strictObject ({ backup: z.string (), browse: z.boolean (), restore: z.boolean (), run: z.boolean () })).default ([])
    })),
    credentials: z.array (z.strictObject ({
        id: idSchema, name: line.max (120), passphrase: z.string ().optional (), sshIdentityFile: absolutePath.optional ()
    }))
});
type V1Backup = z.infer<typeof v1BackupSchema>;

/** A restore tree of the legacy `data[]` setting (server.json or config.js). */
export const legacyTreeSchema = z.object ({
    file: z.string ().min (1), restore: z.string ().min (1), enable: z.boolean ().default (false),
    borg_repo: z.string ().min (1).optional (), borg_args: z.array (z.string ()).optional ()
});
export type LegacyTree = z.infer<typeof legacyTreeSchema>;
export interface LegacySettings { data?: LegacyTree[]; borg_repo?: string }

export class MigrationError extends Error {
    constructor (message: string) { super (message); this.name = 'MigrationError'; }
}
/**
 * Access that the migration widened: version 1 granted per destination, version 2 per source with
 * cumulative levels. `before` lists a destination's flags of version 1 (with those of `*`), `added` what
 * it gains.
 */
export interface AccessExpansion {
    user: string;
    source: string;
    level: AccessLevel;
    destinations: { id: string; before: string[]; added: string[]; reason: string }[];
}
export interface MigrationResult {
    /** Validated version 2 document. */
    document: ManagementDocument;
    /** Also in `detail.accessExpansions`. */
    expansions: AccessExpansion[];
    /** Passphrases that leave the document, by credential ID. */
    secrets: Map<string, string>;
    /** Restore trees whose repository binding (`TREE.repository.json`) must be written. */
    bindings: { id: string; indexFile: string; repository: { location: string } }[];
    /** For the audit entry; never contains secrets. */
    detail: Record<string, unknown>;
}

function uniqueId (base: string, taken: Set<string>): string {
    let id = base;
    for (let counter = 2; taken.has (id); counter++) id = base.slice (0, 60) + '-' + String (counter);
    taken.add (id);
    return id;
}
/** Static patterns of a template; `webgui` stands for the service's own output directories. */
function templatePatterns (id: string, restoreDirectory: string): string[] {
    if (id === 'webgui') return [path.resolve ('log'), path.resolve ('data/managed'), path.resolve (restoreDirectory)].map (directory => 'pp:' + directory);
    return [...exclusionTemplates.find (item => item.id === id)?.patterns ?? []];
}
type Grant = { browse: boolean; restore: boolean; run: boolean };
const FLAGS = ['browse', 'restore', 'run'] as const;
const grantLevel = (grant: Grant): AccessLevel =>
    grant.run ? 'operate' : grant.restore ? 'restore' : grant.browse ? 'browse' : 'none';
const levelFlags = (level: AccessLevel): Grant => ({ browse: level !== 'none', restore: level === 'restore' || level === 'operate', run: level === 'operate' });
function expansionReason (before: Grant): string {
    if (before.run && (!before.browse || !before.restore)) return 'run became operate, which includes browse and restore';
    if (before.restore && !before.browse) return 'restore includes browse';
    if (!before.browse && !before.restore && !before.run) return 'no grant of its own; levels apply to the whole source';
    return 'another destination of the source had a higher grant';
}
/** One line per widened access, for the migration's output and the server log. */
export function describeExpansion (expansion: AccessExpansion): string {
    return 'Access widened: user ' + expansion.user + ' has ' + expansion.level + ' on source ' + expansion.source + ': ' +
        expansion.destinations.map (item => item.id + ' (was ' + (item.before.join (', ') || 'nothing') + '; ' + item.reason + ')').join ('; ');
}

type DocumentInput = z.input<typeof managementSchema>;
type SourceInput = NonNullable<DocumentInput['sources']>[number];
type RepositoryInput = NonNullable<DocumentInput['repositories']>[number];

/** Version 1 → version 2: sources with nested destinations, first-class repositories, access levels, secrets out of the JSON. */
function fromV1 (input: unknown, conflicts: string[], secrets: Map<string, string>): { document: DocumentInput; grants: (destinations: Map<string, string>) => AccessExpansion[] } {
    const v1 = v1DocumentSchema.parse (input);
    const groups = new Map<string, V1Backup[]> ();
    for (const backup of v1.backups) {
        const id = backup.sourceId ?? backup.id;
        groups.set (id, [...groups.get (id) ?? [], backup]);
    }
    const repositories: (RepositoryInput & { key: string })[] = [];
    const repositoryIds = new Set<string> ();
    const repositoryOf = (backup: V1Backup): string => {
        const key = backup.repository + '\0' + (backup.credentialId ?? '');
        let repository = repositories.find (item => item.key === key);
        if (!repository) {
            repository = { key, id: uniqueId (backup.id, repositoryIds), name: backup.name, location: backup.repository, credential: backup.credentialId,
                maintenance: { compact: backup.compact ? 'after-prune' : 'never' } };
            repositories.push (repository);
        } else if (backup.compact && repository.maintenance?.compact !== 'after-prune') {
            conflicts.push ('repository ' + repository.id + ': compact enabled because destination ' + backup.id + ' compacted');
            repository.maintenance = { compact: 'after-prune' };
        }
        return repository.id;
    };
    const sources: SourceInput[] = [];
    const sourceOfDestination = new Map<string, string> ();
    for (const [id, group] of groups) {
        const first = group[0];
        if (!first) continue;
        const differs = (label: string, value: (backup: V1Backup) => unknown) => {
            const other = group.find (backup => JSON.stringify (value (backup)) !== JSON.stringify (value (first)));
            if (other) conflicts.push ('source ' + id + ': ' + label + ' of ' + first.id + ' kept, ' + other.id + ' differed');
        };
        differs ('one-file-system and exclude-caches options', backup => [backup.oneFileSystem, backup.excludeCaches]);
        differs ('restore directory', backup => backup.restoreDirectory);
        if (first.mode === 'pull') differs ('SSH credential', backup => backup.credentialId);
        // Exclusions: the part every destination shares belongs to the source, the rest to each destination.
        const templates = templateIds.filter (template => group.every (backup => backup.templates.includes (template)));
        const patterns = first.exclusions.filter (pattern => group.every (backup => backup.exclusions.includes (pattern)));
        sources.push ({
            id, name: first.sourceName ?? first.name,
            origin: first.mode === 'pull' ? { type: 'ssh-pull', ...first.remote, credential: first.credentialId } : { type: 'local' },
            paths: first.sources,
            exclude: { templates, patterns },
            options: { oneFileSystem: first.oneFileSystem, excludeCaches: first.excludeCaches },
            restore: { directory: first.restoreDirectory, keepDays: 0, extractArgs: [] },
            destinations: group.map (backup => {
                sourceOfDestination.set (backup.id, id);
                const extra = [...backup.exclusions.filter (pattern => !patterns.includes (pattern)),
                    ...backup.templates.filter (template => !templates.includes (template)).flatMap (template => templatePatterns (template, backup.restoreDirectory))];
                return { id: backup.id, name: backup.name, repository: repositoryOf (backup), enabled: backup.enabled, schedule: backup.schedule,
                    retention: backup.retention, compression: backup.compression, timeoutMinutes: backup.timeoutMinutes, index: backup.index,
                    extraPatterns: [...new Set (extra)] };
            })
        });
    }
    for (const credential of v1.credentials) if (credential.passphrase !== undefined) secrets.set (credential.id, credential.passphrase);
    const users: { id: string; passwordHash: string; enabled: boolean; admin: boolean; access: Record<string, AccessLevel> }[] =
        v1.users.map (user => ({ id: user.id, passwordHash: user.passwordHash, enabled: user.enabled, admin: user.admin, access: {} }));
    const document: DocumentInput = {
        version: 2, sources, settings: {},
        repositories: repositories.map (({ key: _key, ...repository }) => repository),
        credentials: v1.credentials.map (({ passphrase: _passphrase, ...credential }) => credential),
        users
    };
    // Grants name destinations (or legacy trees); levels belong to their sources. The highest one wins,
    // which can widen access: every such case is reported.
    const grants = (legacyTrees: Map<string, string>): AccessExpansion[] => {
        const expansions: AccessExpansion[] = [];
        for (const [index, user] of v1.users.entries ()) {
            const access = users[index]?.access ?? {};
            for (const grant of user.grants) {
                const level = grantLevel (grant);
                const source = grant.backup === '*' ? '*' : sourceOfDestination.get (grant.backup) ?? legacyTrees.get (grant.backup);
                if (source === undefined) { conflicts.push ('user ' + user.id + ': grant for unknown backup ' + grant.backup + ' dropped'); continue; }
                if (level !== 'none') access[source] = maxLevel (access[source] ?? 'none', level);
            }
            if (user.admin) continue;
            const granted = (backup: string): Grant => {
                const matching = user.grants.filter (grant => grant.backup === backup || grant.backup === '*');
                return { browse: matching.some (grant => grant.browse), restore: matching.some (grant => grant.restore), run: matching.some (grant => grant.run) };
            };
            for (const source of document.sources ?? []) {
                const level = maxLevel (access[source.id] ?? 'none', access['*'] ?? 'none');
                const now = levelFlags (level);
                const destinations = (source.destinations ?? []).flatMap (destination => {
                    const before = granted (destination.id);
                    const added = FLAGS.filter (flag => now[flag] && !before[flag]);
                    return added.length ? [{ id: destination.id, before: FLAGS.filter (flag => before[flag]), added, reason: expansionReason (before) }] : [];
                });
                if (destinations.length) expansions.push ({ user: user.id, source: source.id, level, destinations });
            }
        }
        return expansions;
    };
    return { document, grants };
}

/** Legacy `data[]` trees become external sources: index only, archives written elsewhere. */
function addLegacyTrees (document: DocumentInput, legacy: LegacySettings, bindings: MigrationResult['bindings'], added: string[]): Map<string, string> {
    const trees = new Map<string, string> ();
    const sources = document.sources ??= [];
    const repositories = document.repositories ??= [];
    const repositoryIds = new Set (repositories.map (repository => repository.id));
    for (const [index, input] of (legacy.data ?? []).entries ()) {
        const tree = legacyTreeSchema.parse (input);
        const where = 'data[' + String (index) + '] (' + tree.file + ')';
        const id = /^(?:.*\/)?([^/]*)-data-tree\.bin$/.exec (tree.file)?.[1] ?? '';
        if (!idSchema.safeParse (id).success) throw new MigrationError (where + ': the tree name "' + id + '" cannot be used as an ID; rename the file to NAME-data-tree.bin');
        trees.set (id, id);
        const existing = sources.find (source => source.id === id);
        if (existing) {
            // Already migrated (a previous start stopped before server.json was rewritten).
            if (existing.origin.type === 'external' && existing.destinations?.some (destination => destination.id === id)) continue;
            throw new MigrationError (where + ': a source named ' + id + ' already exists');
        }
        if (sources.some (source => source.destinations?.some (destination => destination.id === id))) throw new MigrationError (where + ': a destination named ' + id + ' already exists');
        const args = tree.borg_args ?? [];
        const problem = extractArgsProblem (args);
        if (problem !== undefined) {
            throw new MigrationError (where + ': borg_args "' + problem + '" is not allowed (allowed: ' + EXTRACT_ARGS_ALLOWED + '). Remove it and start again; nothing was changed.');
        }
        const location = tree.borg_repo ?? legacy.borg_repo;
        if (location === undefined) throw new MigrationError (where + ': no repository; set borg_repo for this tree or globally');
        const normalized = normalizeRepository (location);
        let repository = repositories.find (item => item.location !== undefined && normalizeRepository (item.location) === normalized && item.credential === undefined);
        if (!repository) {
            repository = { id: uniqueId (id, repositoryIds), name: id, location: normalized };
            repositories.push (repository);
        }
        sources.push ({ id, name: id, origin: { type: 'external' }, paths: [],
            restore: { directory: tree.restore, keepDays: 0, extractArgs: args },
            destinations: [{ id, name: id, repository: repository.id, enabled: false, index: tree.enable, indexFile: tree.file }] });
        bindings.push ({ id, indexFile: tree.file, repository: { location: normalized } });
        added.push (id);
    }
    return trees;
}

/**
 * Converts a version 1 document (or none) and the legacy trees of server.json into a version 2 document.
 * A version 2 document only receives trees it does not contain yet, so a repeated migration changes nothing.
 */
export function migrateDocument (input: unknown, legacy: LegacySettings = {}): MigrationResult {
    const conflicts: string[] = [];
    const secrets = new Map<string, string> ();
    const bindings: MigrationResult['bindings'] = [];
    const legacyTrees: string[] = [];
    const version = typeof input === 'object' && input !== null && 'version' in input ? input.version : undefined;
    let document: DocumentInput;
    let grants: ((trees: Map<string, string>) => AccessExpansion[]) | undefined;
    if (input === undefined) document = { version: 2 };
    else if (version === 1) ({ document, grants } = fromV1 (input, conflicts, secrets));
    else document = structuredClone (managementSchema.parse (input));
    const trees = addLegacyTrees (document, legacy, bindings, legacyTrees);
    const expansions = grants?.(trees) ?? [];
    const parsed = managementSchema.safeParse (document);
    if (!parsed.success) {
        throw new MigrationError ('The migrated configuration is invalid: ' + parsed.error.issues.map (issue => issue.path.join ('.') + ': ' + issue.message).join ('; '));
    }
    const detail: Record<string, unknown> = { from: version === 1 ? 1 : 2, legacyTrees };
    if (version === 1) Object.assign (detail, { sources: parsed.data.sources.map (source => source.id), repositories: parsed.data.repositories.map (repository => repository.id),
        passphrasesMoved: [...secrets.keys ()] });
    if (conflicts.length) detail.conflicts = conflicts;
    if (expansions.length) detail.accessExpansions = expansions;
    return { document: parsed.data, expansions, secrets, bindings, detail };
}
