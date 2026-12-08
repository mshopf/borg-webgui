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
    private reloads = Object.create (null) as Record<string, number>;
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
        const current = new Map<string, DestinationPlan> ();
        for (const plan of this.destinations ()) if (plan.index && await indexMatchesRepository (plan)) current.set (plan.id, plan);
        for (const [id, entry] of Object.entries (this.trees)) {
            const plan = current.get (id);
            if (plan && treeFile (plan) === entry.file) continue;
            this.watchers[id]?.close (); delete this.watchers[id];
            await withTree (entry, async () => { await entry.db.close (); delete this.trees[id]; });
        }
        for (const plan of current.values ()) {
            if (this.trees[plan.id]) continue;
            // A broken file must not stop the others.
            try { this.watch (await this.load (treeFile (plan))); }
            catch (error) { console.error ('opening ' + treeFile (plan) + ': ' + String (error)); }
        }
    }

    async close (): Promise<void> {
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

    private watch (name: string): void {
        this.reloads[name] ??= 0;
        this.watchers[name]?.close ();
        const entry = this.trees[name];
        if (!entry) return;
        this.watchers[name] = fs.watch (entry.file, { persistent: false }, evt => {
            void (async () => {
                console.log ('borg_backup_tree watch @' + evt);
                // A replaced file needs a new watcher.
                if (evt === 'rename') this.watch (name);
                // One change can raise several events; reload once more if another arrives meanwhile.
                this.reloads[name] = (this.reloads[name] ?? 0) + 1;
                if (this.reloads[name] === 1) {
                    do {
                        const current = this.trees[name];
                        if (current) await withTree (current, () => this.load (current.file, current));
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
