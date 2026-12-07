import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { withTree } from './archive-browse';
import { indexMatchesRepository, sqliteFile, treeFile } from './backup-index';
import { indexFormatsOf, servedIndexOf } from './destinations';
import type { DestinationPlan } from './destinations';
import { BotReader, openTreeEntry } from './index/bot-reader';
import { indexRevision } from './index/revision';
import { SqliteReader } from './index/sqlite-reader';
import type { IndexFormat, IndexReader } from './index/types';

export { indexRevision };

/**
 * The revision the API reports for a reader's archive table: bOt's unchanged, other formats' distinct, so
 * that archive numbers and cursors of one reader are never taken for another's (the cursors differ).
 */
export function apiRevision (format: IndexFormat, revision: string): string {
    return format === 'bot' ? revision : createHash ('sha256').update (format + ':' + revision).digest ('hex').slice (0, 16);
}
/** A reader's archive table with its own (`native`) and its API revision, read together. */
export function readerSnapshot (reader: IndexReader): { archives: (string | null)[]; native: string; revision: string } {
    const archives = reader.archives ();
    // A bOt reader never changes (a new file gets a new reader); SQLite's table may change between two calls.
    const native = reader.format === 'bot' ? reader.revision () : indexRevision (archives);
    return { archives, native, revision: apiRevision (reader.format, native) };
}

/** The open restore index of one destination: its bOt file and, in shadow mode, its SQLite index. */
export class TreeIndex {
    /** Device and inode of the open SQLite file: a rebuilt file is reopened. */
    sqliteIdentity?: string;
    constructor (readonly id: string, public bot: BotReader, public servedFormat: IndexFormat = 'bot', public sqlite?: SqliteReader) {}
    get file (): string { return this.bot.entry.file; }
    /** What requests read that name no index: the configured format, or bOt while the SQLite index is not open. */
    get served (): IndexReader { return this.servedFormat === 'sqlite' && this.sqlite ? this.sqlite : this.bot; }
    reader (format: IndexFormat): IndexReader | undefined { return format === 'bot' ? this.bot : this.sqlite; }
    /** The archive table of the served reader. */
    get archives (): (string | null)[] { return this.served.archives (); }
}

export interface RestoreTreesOptions {
    /** `max_cache_entries` of the files-first cache of bOt readers (default 0: no cache). */
    maxCacheEntries?: () => number;
}

function fileIdentity (file: string): string | undefined {
    try {
        const stat = fs.statSync (file);
        return stat.isFile () ? String (stat.dev) + ':' + String (stat.ino) : undefined;
    } catch { return undefined; }
}

/**
 * Open restore trees by destination ID: the indexes of destinations with `index`, built from their
 * current repository, read through the index readers. A bOt tree is reopened when its file is replaced,
 * so a running index refresh becomes visible; an SQLite index shows every committed change at once and is
 * reopened by `sync` when it was rebuilt.
 */
export class RestoreTrees {
    private trees = Object.create (null) as Record<string, TreeIndex>;
    private reloads = Object.create (null) as Record<string, number>;
    private watchers = Object.create (null) as Record<string, fs.FSWatcher>;
    private syncing: Promise<void> = Promise.resolve ();
    constructor (private destinations: () => DestinationPlan[], private options: RestoreTreesOptions = {}) {}

    get (name: string): TreeIndex | undefined { return this.trees[name]; }
    entries (): [string, TreeIndex][] { return Object.entries (this.trees); }

    async open (): Promise<void> {
        await this.sync ();
        console.log ('All data opened successfully');
        console.log ('Memory Usage: ' + process.memoryUsage ().heapUsed / (1024 * 1024) + ' MB');
    }

    /** Follows the configuration: opens new indexes, drops removed ones and those of a changed repository. */
    sync (): Promise<void> {
        this.syncing = this.syncing.catch (() => {}).then (() => this.synchronize ());
        return this.syncing;
    }
    private async synchronize (): Promise<void> {
        const current = new Map<string, DestinationPlan> ();
        for (const plan of this.destinations ()) if (plan.index && await indexMatchesRepository (plan)) current.set (plan.id, plan);
        for (const [id, index] of Object.entries (this.trees)) {
            const plan = current.get (id);
            if (plan && treeFile (plan) === index.file) continue;
            this.watchers[id]?.close (); delete this.watchers[id];
            await this.closeSqlite (index);
            const entry = index.bot.entry;
            await withTree (entry, async () => { await entry.db.close (); delete this.trees[id]; });
        }
        for (const plan of current.values ()) {
            if (!this.trees[plan.id]) {
                // A broken file must not stop the others.
                try { this.watch (await this.load (treeFile (plan))); }
                catch (error) { console.error ('opening ' + treeFile (plan) + ': ' + String (error)); }
            }
            const index = this.trees[plan.id];
            // The SQLite index is optional: its problems never stop the others.
            if (index) await this.followSqlite (index, plan).catch ((error: unknown) => { console.error ('SQLite index of ' + plan.id + ': ' + String (error)); });
        }
    }

    /** Opens, keeps, reopens (rebuilt file) or closes the SQLite index of a destination as configured. */
    private async followSqlite (index: TreeIndex, plan: DestinationPlan): Promise<void> {
        index.servedFormat = servedIndexOf (plan);
        const file = sqliteFile (plan);
        const identity = indexFormatsOf (plan).includes ('sqlite') && await indexMatchesRepository (plan, file) ? fileIdentity (file) : undefined;
        if (index.sqlite && index.sqliteIdentity === identity) return;
        await this.closeSqlite (index);
        if (identity !== undefined) {
            try {
                index.sqlite = SqliteReader.open (file);
                index.sqliteIdentity = identity;
                console.error ('Opened SQLite index ' + plan.id + ': ' + file);
            } catch (error) { console.error ('opening ' + file + ': ' + String (error)); }
        }
        if (index.servedFormat === 'sqlite' && !index.sqlite) console.error ('The SQLite index of ' + plan.id + ' is not available; serving bOt');
    }
    private async closeSqlite (index: TreeIndex): Promise<void> {
        const reader = index.sqlite;
        index.sqlite = undefined;
        index.sqliteIdentity = undefined;
        await reader?.close ();
    }

    async close (): Promise<void> {
        for (const watcher of Object.values (this.watchers)) watcher.close ();
        for (const index of Object.values (this.trees)) {
            await this.closeSqlite (index);
            await index.bot.entry.db.close ();
        }
    }

    /** Opens (or reopens) a tree file; its name is the destination ID. */
    private async load (file: string, previous?: TreeIndex): Promise<string> {
        const name = file.match (/^(.*?)([^/]*)-data-tree.bin$/)?.[2];
        if (!name) throw Error (file + ' does not match file pattern');

        console.error ('Opening data ' + name + ': ' + file);
        const entry = await openTreeEntry (file);
        if (previous) await previous.bot.entry.db.close ();

        console.error ('Done reading ' + name + ': ' + JSON.stringify (entry.archives));
        const reader = new BotReader (entry, this.options.maxCacheEntries ?? 0);
        // A reloaded tree keeps its index object: the SQLite reader and the served format stay.
        if (previous) previous.bot = reader;
        else this.trees[name] = new TreeIndex (name, reader);
        return name;
    }

    private watch (name: string): void {
        this.reloads[name] ??= 0;
        this.watchers[name]?.close ();
        const index = this.trees[name];
        if (!index) return;
        this.watchers[name] = fs.watch (index.file, { persistent: false }, evt => {
            void (async () => {
                console.log ('borg_backup_tree watch @' + evt);
                // A replaced file needs a new watcher.
                if (evt === 'rename') this.watch (name);
                // One change can raise several events; reload once more if another arrives meanwhile.
                this.reloads[name] = (this.reloads[name] ?? 0) + 1;
                if (this.reloads[name] === 1) {
                    do {
                        const current = this.trees[name];
                        // Requests of the bOt reader are serialized on its tree entry.
                        if (current) {
                            const entry = current.bot.entry;
                            await withTree (entry, () => this.load (entry.file, current));
                        }
                        this.reloads[name] = (this.reloads[name] ?? 0) > 1 ? 1 : 0;
                    } while (this.reloads[name]);
                }
            }) ().catch ((error: unknown) => {
                this.reloads[name] = 0;
                console.error ('Cannot reload tree ' + name, error);
            });
        });
    }
}
