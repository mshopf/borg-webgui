import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { promises as fs_p } from 'node:fs';
import DBuffer from '../bot/dbuffer';
import { withTree } from './archive-browse';
import { indexMatchesRepository, treeFile } from '../backup/backup-index';
import type { DestinationPlan } from '../config/destinations';
import type { TreeEntry } from '../types';

/**
 * The revision of a tree's archive table. Pruning renumbers the archives, and a prune plus a new backup
 * keeps their count, so the names themselves identify it.
 */
export function indexRevision (archives: readonly (string | null)[]): string {
    return createHash ('sha256').update (JSON.stringify (archives)).digest ('hex').slice (0, 16);
}

/**
 * Open restore trees by destination ID: the indexes of destinations with `index`, built from their
 * current repository. A tree is reopened when its file is replaced, so a running index refresh becomes visible.
 */
export class RestoreTrees {
    private trees = Object.create (null) as Record<string, TreeEntry>;
    private retries = new Map<string, NodeJS.Timeout> ();
    private closed = false;
    private watchers = Object.create (null) as Record<string, fs.FSWatcher>;
    private syncing: Promise<void> = Promise.resolve ();
    constructor (private destinations: () => DestinationPlan[]) {}

    get (name: string): TreeEntry | undefined { return this.trees[name]; }
    entries (): [string, TreeEntry][] { return Object.entries (this.trees); }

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
        if (this.closed) return;
        const current = new Map<string, DestinationPlan> ();
        for (const plan of this.destinations ()) if (plan.index && await indexMatchesRepository (plan)) current.set (plan.id, plan);
        for (const [id, entry] of Object.entries (this.trees)) {
            const plan = current.get (id);
            if (plan && treeFile (plan) === entry.file) continue;
            clearTimeout (this.retries.get (id)); this.retries.delete (id);
            this.watchers[id]?.close (); delete this.watchers[id];
            await withTree (entry, async () => { await entry.db.close (); delete this.trees[id]; });
        }
        for (const plan of current.values ()) {
            if (this.trees[plan.id]) continue;
            // A broken file must not stop the others.
            try { this.watch (await this.load (treeFile (plan))); }
            catch (error) { this.retry (plan.id, error); }
        }
    }

    async close (): Promise<void> {
        this.closed = true;
        await this.syncing.catch (() => {});
        for (const timer of this.retries.values ()) clearTimeout (timer);
        for (const watcher of Object.values (this.watchers)) watcher.close ();
        for (const entry of Object.values (this.trees)) await entry.db.close ();
    }

    /** Opens (or reopens) a tree file; its name is the destination ID. */
    private async load (file: string, previous?: TreeEntry): Promise<string> {
        const name = file.match (/^(.*?)([^/]*)-data-tree.bin$/)?.[2];
        if (!name) throw Error (file + ' does not match file pattern');

        console.error ('Opening data ' + name + ': ' + file);
        const fh = await fs_p.open (file, 'r');
        const db = new DBuffer (fh);
        let offset: number;
        let archives: (string | null)[];
        try {
            const rootOffset = await db.read_header ();
            if (typeof rootOffset !== 'number' || !Number.isSafeInteger (rootOffset) || rootOffset < 0x20) throw Error ('Invalid root offset');
            offset = rootOffset;
            archives = await db.read_archives (0x20);
        } catch (error) {
            await db.close ();
            throw error;
        }
        if (previous) await previous.db.close ();

        console.error ('Done reading ' + name + ': ' + JSON.stringify (archives));
        this.trees[name] = { file, archives, revision: indexRevision (archives), db, offset, cache: new Map () };
        return name;
    }

    private retry (name: string, error: unknown): void {
        if (this.closed) return;
        console.error ('Cannot reload tree ' + name, error);
        clearTimeout (this.retries.get (name));
        this.retries.set (name, setTimeout (() => { this.reload (name); }, 5000).unref ());
    }

    /** Serialize watcher events with configuration changes. Watch before reopening so a second
     * replacement during the read queues another reload. Keep the last good tree on read failure. */
    private reload (name: string): void {
        if (this.closed) return;
        this.syncing = this.syncing.catch (() => {}).then (async () => {
            const entry = this.trees[name];
            if (!entry) { await this.synchronize (); return; }
            this.watch (name);
            await withTree (entry, () => this.load (entry.file, entry));
        }).catch ((error: unknown) => { this.retry (name, error); });
    }

    private watch (name: string): void {
        clearTimeout (this.retries.get (name)); this.retries.delete (name);
        this.watchers[name]?.close ();
        const entry = this.trees[name];
        if (!entry || this.closed) return;
        const watcher = fs.watch (entry.file, { persistent: false }, () => { this.reload (name); });
        watcher.once ('error', error => { this.retry (name, error); });
        this.watchers[name] = watcher;
    }
}
