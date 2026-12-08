import { existsSync, readFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { managementSchema, destinationSources } from './management-schema';
import type { Collection, ManagedUser, ManagementDocument, SettingSecret, Source } from './management-schema';
import { describeExpansion, migrateDocument } from './management-migrate';
import type { LegacySettings, MigrationResult } from './management-migrate';
import { recordIndexRepository, treeFile } from '../backup/backup-index';

export { configurationDirectory } from './config';
/** A saved object: its new revision, or null when it was removed. */
export interface ConfigChange { collection: Collection; id: string; revision: number | null }
/** Passphrases (by credential ID) to write (string) or delete (null) together with a change. */
export type SecretChanges = Map<string, string | null>;
/** Secrets of the settings to write or delete together with a change. */
export type SettingSecretChanges = Map<SettingSecret, string | null>;
export interface StoreOptions {
    /** Password hashes of config.js users, imported when management.json is created. */
    legacyUsers?: Record<string, { pwd: string }>;
    /** Records a migration in the audit log. */
    audit?: (action: string, target: string, detail: Record<string, unknown>) => void;
    /** Remove secret files of interrupted saves (default); tools that may run beside the server leave them. */
    removeOrphans?: boolean;
    /** Receives lines the administrator should read about a migration (access it widened). */
    report?: (lines: string[]) => void;
}
/** Keys of server.json that the migration moves into management.json. */
export const LEGACY_SERVER_KEYS = ['data', 'borg_repo', 'borg_backup_log'] as const;

function status (message: string, code: number): Error { return Object.assign (Error (message), { status: code }); }
function missing (error: unknown): boolean { return error instanceof Error && 'code' in error && error.code === 'ENOENT'; }
export async function readJson (filename: string): Promise<unknown> {
    try { return JSON.parse (await fs.readFile (filename, 'utf8')); }
    catch (error) { if (missing (error)) return undefined; throw error; }
}
/** Temporary file, fsync, rename: readers see the old or the new content, never a mix. */
async function writeAtomic (filename: string, content: string): Promise<void> {
    const temporary = filename + '.' + randomUUID () + '.tmp';
    try {
        const handle = await fs.open (temporary, 'wx', 0o600);
        try { await handle.writeFile (content); await handle.sync (); }
        finally { await handle.close (); }
        await fs.rename (temporary, filename);
    } finally { await fs.rm (temporary, { force: true }); }
}
const json = (value: unknown) => JSON.stringify (value, null, 2) + '\n';
/**
 * Secret files that no credential names (a save that stopped before its document was written, or after it
 * removed the credential) and temporary files of interrupted writes. Webhook and metrics tokens stay.
 */
async function removeOrphans (directory: string, document: ManagementDocument): Promise<void> {
    const credentials = new Set (document.credentials.map (credential => 'credential-' + credential.id));
    for (const name of await fs.readdir (directory)) {
        if (credentials.has (name)) continue;
        if (name.startsWith ('credential-') || /\.[0-9a-f-]{36}\.tmp$/.test (name)) await fs.rm (path.join (directory, name), { force: true });
    }
}

/**
 * Optimistic locking per object: a write names the revision it read (null to create).
 * Changes to other objects never conflict.
 */
export function expectRevision<T extends { id: string; revision: number }> (items: readonly T[], id: string, revision: number | null, label: string): T | undefined {
    const current = items.find (item => item.id === id);
    if (revision === null) {
        if (current) throw status (label + ' ' + id + ' already exists; reload before saving', 409);
        return undefined;
    }
    if (!current) throw status (label + ' ' + id + ' no longer exists; reload before saving', 409);
    if (current.revision !== revision) throw status (label + ' ' + id + ' was changed meanwhile; reload before saving', 409);
    return current;
}
/** JSON with sorted keys: parsing a saved object again may order its keys differently (defaults added by a transform). */
function canonical (value: unknown): string {
    return JSON.stringify (value, (_key, item: unknown) => typeof item === 'object' && item !== null && !Array.isArray (item)
        ? Object.fromEntries (Object.entries (item).sort (([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
}
/**
 * Gives new and changed objects their next revision; returns what changed. Changed secrets change their
 * object. New objects start above every removed object's revision, so revisions of an ID never repeat.
 */
function assignRevisions (previous: ManagementDocument, next: ManagementDocument, touchedCredentials: ReadonlySet<string>, touchedSettings: boolean): ConfigChange[] {
    const changes: ConfigChange[] = [];
    next.revisionFloor = previous.revisionFloor;
    for (const collection of ['sources', 'repositories', 'credentials', 'users'] as const) {
        const after: readonly { id: string }[] = next[collection];
        for (const old of previous[collection]) if (!after.some (item => item.id === old.id)) next.revisionFloor = Math.max (next.revisionFloor, old.revision);
    }
    const strip = (item: { revision: number }) => canonical ({ ...item, revision: 0 });
    if (strip (previous.settings) === strip (next.settings) && !touchedSettings) next.settings.revision = previous.settings.revision;
    else {
        next.settings.revision = previous.settings.revision + 1;
        changes.push ({ collection: 'settings', id: 'settings', revision: next.settings.revision });
    }
    for (const collection of ['sources', 'repositories', 'credentials', 'users'] as const) {
        const before: readonly { id: string; revision: number }[] = previous[collection];
        const after: { id: string; revision: number }[] = next[collection];
        for (const item of after) {
            const old = before.find (entry => entry.id === item.id);
            if (old && strip (old) === strip (item) && !(collection === 'credentials' && touchedCredentials.has (item.id))) { item.revision = old.revision; continue; }
            item.revision = (old?.revision ?? next.revisionFloor) + 1;
            changes.push ({ collection, id: item.id, revision: item.revision });
        }
        for (const old of before) if (!after.some (item => item.id === old.id)) changes.push ({ collection, id: old.id, revision: null });
    }
    return changes;
}

/** What `open` makes of management.json and server.json: validated, but nothing written yet. */
export interface PreparedDocument {
    document: ManagementDocument;
    /** management.json did not exist: `document` was made from `legacyUsers`. */
    created: boolean;
    /** management.json as read (or made). */
    input: unknown;
    /** server.json as an object, with the legacy keys `migration` moved. */
    server?: Record<string, unknown>;
    /** Set when a version 1 document or legacy trees were migrated. */
    migration?: MigrationResult;
}
/**
 * Validates the configuration `open` would write, from management.json (`input`, undefined when missing),
 * server.json (`server`) and, for a new management.json, the users of config.js.
 */
export function prepareDocument (input: unknown, server: unknown, legacyUsers?: Record<string, { pwd: string }>): PreparedDocument {
    const serverObject = typeof server === 'object' && server !== null && !Array.isArray (server) ? server as Record<string, unknown> : undefined;
    const legacy: LegacySettings = {};
    if (Array.isArray (serverObject?.data)) legacy.data = serverObject.data as LegacySettings['data'];
    if (typeof serverObject?.borg_repo === 'string') legacy.borg_repo = serverObject.borg_repo;
    const hasLegacy = serverObject !== undefined && LEGACY_SERVER_KEYS.some (key => key in serverObject);
    const created = input === undefined;
    if (created) {
        const users = Object.entries (legacyUsers ?? {});
        // The account named admin (or else the first one) administers; the others keep browsing and restoring everything.
        input = { version: 2, users: users.map (([id, user], index) => ({ id, passwordHash: user.pwd, enabled: true, revision: 1,
            admin: id === 'admin' || (!users.some (([name]) => name === 'admin') && index === 0), access: { '*': 'restore' } })) };
    }
    const version = typeof input === 'object' && input !== null && 'version' in input ? input.version : undefined;
    const prepared = { created, input, ...serverObject ? { server: serverObject } : {} };
    if (version !== 1 && !hasLegacy) return { ...prepared, document: managementSchema.parse (input) };
    const migration = migrateDocument (input, legacy);
    return { ...prepared, document: migration.document, migration };
}

/**
 * etc/management.json (version 2) and the passphrases in etc/secrets/credential-ID. Saves are serialized,
 * validated and atomic; the in-memory document changes only after the rename succeeded.
 */
export class ManagementStore {
    private pending: Promise<unknown> = Promise.resolve ();
    private listeners = new Set<(changes: ConfigChange[]) => void> ();
    private sources?: Map<string, Source>;
    private constructor (readonly filename: string, readonly secretsDirectory: string, private document: ManagementDocument) {}

    /**
     * Opens management.json. A version 1 document, and the legacy trees of server.json, are migrated once:
     * the originals stay as management.v1.json and server.v1.json, and the migration is audited.
     */
    static async open (directory: string, options: StoreOptions = {}): Promise<ManagementStore> {
        await fs.mkdir (directory, { recursive: true, mode: 0o700 });
        const filename = path.join (directory, 'management.json');
        const secretsDirectory = path.join (directory, 'secrets');
        await fs.mkdir (secretsDirectory, { recursive: true, mode: 0o700 });
        await fs.chmod (secretsDirectory, 0o700);
        const serverFile = path.join (directory, 'server.json');
        const server = await readJson (serverFile);
        const { document, created, input, server: serverObject, migration: result } = prepareDocument (await readJson (filename), server, options.legacyUsers);
        const version = typeof input === 'object' && input !== null && 'version' in input ? input.version : undefined;
        const hasLegacy = serverObject !== undefined && LEGACY_SERVER_KEYS.some (key => key in serverObject);
        if (result) {
            for (const [id, passphrase] of result.secrets) await writeAtomic (path.join (secretsDirectory, 'credential-' + id), passphrase);
            // Existing legacy trees stay bound to the repository they were built from; a missing tree is built by its first index job.
            for (const binding of result.bindings) if (existsSync (treeFile (binding))) await recordIndexRepository (binding);
            if (version === 1) await writeAtomic (path.join (directory, 'management.v1.json'), json (input));
            if (hasLegacy) await writeAtomic (path.join (directory, 'server.v1.json'), json (server));
            // management.json first: a repeated migration of the same trees is recognized and skipped.
            await writeAtomic (filename, json (result.document));
            if (serverObject && hasLegacy) {
                const settings = { ...serverObject };
                for (const key of LEGACY_SERVER_KEYS) delete settings[key];
                await writeAtomic (serverFile, json (settings));
            }
            if (serverObject && typeof serverObject.borg_backup_log === 'string') result.detail.legacyLogRemoved = serverObject.borg_backup_log;
            options.audit?.('config.migrate', 'management.json', result.detail);
            if (result.expansions.length) options.report?.(result.expansions.map (describeExpansion));
        } else if (created) {
            // Exclusive creation avoids overwriting a concurrent first-time setup.
            await fs.writeFile (filename, json (document), { flag: 'wx', mode: 0o600 });
        }
        await fs.chmod (filename, 0o600);
        if (options.removeOrphans !== false) await removeOrphans (secretsDirectory, document);
        return new ManagementStore (filename, secretsDirectory, document);
    }
    snapshot (): ManagementDocument { return structuredClone (this.document); }
    /** Called with what changed after every saved change; returns the unsubscribe function. */
    onChange (listener: (changes: ConfigChange[]) => void): () => void {
        this.listeners.add (listener);
        return () => { this.listeners.delete (listener); };
    }
    /** The current account without copying the whole document (once per request); callers must not modify it. */
    user (id: string): ManagedUser | undefined { return this.document.users.find (user => user.id === id); }
    /** The source a destination belongs to (current configuration); callers must not modify it. */
    sourceOf (destinationId: string): Source | undefined {
        this.sources ??= destinationSources (this.document);
        return this.sources.get (destinationId);
    }
    private secretFile (credentialId: string): string { return path.join (this.secretsDirectory, 'credential-' + credentialId); }
    private read (filename: string): string | undefined {
        try { return readFileSync (filename, 'utf8'); }
        catch (error) { if (missing (error)) return undefined; throw error; }
    }
    /** Read when a job is queued, so a job keeps the passphrase it started with. */
    passphrase (credentialId: string): string | undefined { return this.read (this.secretFile (credentialId)); }
    hasPassphrase (credentialId: string): boolean { return existsSync (this.secretFile (credentialId)); }
    /** A token of the settings: `etc/secrets/webhook-token` or `etc/secrets/metrics-token`. */
    secret (name: SettingSecret): string | undefined { return this.read (path.join (this.secretsDirectory, name)); }
    hasSecret (name: SettingSecret): boolean { return existsSync (path.join (this.secretsDirectory, name)); }

    /**
     * Applies `mutate` to a copy, validates it, assigns revisions to changed objects and saves. Passphrases
     * set in `secrets` and tokens set in `settingSecrets` are in place before the document (the commit
     * point) is written, and put back when it cannot be; null removes one, after the document no longer
     * names it. A save interrupted by a crash leaves at most a secret file without credential, which the
     * next open removes.
     */
    async update (mutate: (draft: ManagementDocument, secrets: SecretChanges, settingSecrets: SettingSecretChanges) => void): Promise<{ document: ManagementDocument; changes: ConfigChange[] }> {
        const operation = this.pending.catch (() => {}).then (async () => {
            const draft = this.snapshot ();
            const secrets: SecretChanges = new Map ();
            const settingSecrets: SettingSecretChanges = new Map ();
            mutate (draft, secrets, settingSecrets);
            const validated = managementSchema.parse (draft);
            const changes = assignRevisions (this.document, validated, new Set (secrets.keys ()), settingSecrets.size > 0);
            if (!changes.length) return { document: this.snapshot (), changes };
            if (this.document.users.some (user => user.enabled && user.admin) && !validated.users.some (user => user.enabled && user.admin)) throw status ('Keep at least one enabled administrator', 409);
            const files: [string, string | null][] = [...[...secrets].map (([id, value]): [string, string | null] => [this.secretFile (id), value]),
                ...[...settingSecrets].map (([name, value]): [string, string | null] => [path.join (this.secretsDirectory, name), value])];
            const written: string[] = [];
            const replaced: { filename: string; previous: string | undefined }[] = [];
            try {
                for (const [filename, value] of files) {
                    if (value === null) continue;
                    const temporary = filename + '.' + randomUUID () + '.tmp';
                    written.push (temporary);
                    const handle = await fs.open (temporary, 'wx', 0o600);
                    try { await handle.writeFile (value); await handle.sync (); }
                    finally { await handle.close (); }
                }
                let index = 0;
                for (const [filename, value] of files) {
                    if (value === null) continue;
                    replaced.push ({ filename, previous: this.read (filename) });
                    await fs.rename (written[index++] ?? '', filename);
                }
                await writeAtomic (this.filename, json (validated));
            } catch (error) {
                for (const { filename, previous } of replaced.reverse ()) {
                    if (previous === undefined) await fs.rm (filename, { force: true }).catch (() => {});
                    else await writeAtomic (filename, previous).catch (() => {});
                }
                throw error;
            } finally { for (const temporary of written) await fs.rm (temporary, { force: true }); }
            this.document = validated;
            this.sources = undefined;
            for (const [filename, value] of files) {
                if (value === null) await fs.rm (filename, { force: true }).catch ((error: unknown) => { console.error ('Cannot remove a secret', error); });
            }
            for (const listener of this.listeners) {
                try { listener (changes); } catch (error) { console.error ('Configuration listener failed', error); }
            }
            return { document: this.snapshot (), changes };
        });
        this.pending = operation;
        return operation;
    }
}
