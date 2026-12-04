import fs from 'node:fs';
import { promises as fs_p } from 'node:fs';
import path from 'node:path';
import DBuffer from './dbuffer';
import { withTree } from './archive-browse';
import { indexMatchesRepository, treeFile } from './backup-index';
import type { BackupDefinition } from './management-schema';
import type { DataConfig, TreeEntry } from './types';

/**
 * Open restore trees by name: legacy `config.data` files and the indexes of managed destinations.
 * A tree is reopened when its file is replaced, so a running index refresh becomes visible.
 */
export class RestoreTrees {
    private trees = Object.create (null) as Record<string, TreeEntry>;
    private managed = new Set<string> ();
    private reloads = Object.create (null) as Record<string, number>;
    private watchers = Object.create (null) as Record<string, fs.FSWatcher>;
    constructor (private backups: () => BackupDefinition[]) {}

    get (name: string): TreeEntry | undefined { return this.trees[name]; }
    entries (): [string, TreeEntry][] { return Object.entries (this.trees); }

    /** Opens the enabled legacy trees, then the managed ones; a broken legacy file does not stop the others. */
    async open (data: readonly DataConfig[]): Promise<void> {
        for (const conf of data) {
            if (!conf.enable) continue;
            try {
                this.watch (await this.load (conf));
            } catch (error) {
                console.error ('opening ' + conf.file + ': ' + String (error));
            }
        }
        await this.syncManaged ();
        console.log ('All data opened successfully');
        console.log ('Memory Usage: ' + process.memoryUsage ().heapUsed / (1024 * 1024) + ' MB');
    }

    /** Follow the management configuration: open new indexes, drop removed ones, update restore targets. */
    async syncManaged (): Promise<void> {
        const definitions: BackupDefinition[] = [];
        for (const backup of this.backups ()) if (backup.index && await indexMatchesRepository (backup)) definitions.push (backup);
        const ids = new Set (definitions.map (backup => backup.id));
        for (const id of this.managed) if (!ids.has (id)) {
            this.watchers[id]?.close (); delete this.watchers[id];
            const entry = this.trees[id];
            if (entry) await withTree (entry, async () => { await entry.db.close (); delete this.trees[id]; });
            this.managed.delete (id);
        }
        for (const backup of definitions) {
            const file = treeFile (backup);
            try { await fs_p.access (file); } catch { continue; }
            const previous = this.trees[backup.id];
            const conf: DataConfig = { file, restore: path.resolve (backup.restoreDirectory, backup.id), enable: true, borg_repo: backup.repository, credentialId: backup.credentialId };
            if (previous) {
                previous.restore = conf.restore; previous.borg_repo = backup.repository; previous.credentialId = backup.credentialId;
            } else { await this.load (conf); this.watch (backup.id); }
            this.managed.add (backup.id);
        }
    }

    async close (): Promise<void> {
        for (const watcher of Object.values (this.watchers)) watcher.close ();
        for (const entry of Object.values (this.trees)) await entry.db.close ();
    }

    private async load (conf: DataConfig & { db?: DBuffer }): Promise<string> {
        const name = conf.file.match (/^(.*?)([^/]*)-data-tree.bin$/)?.[2];
        if (!name) throw Error (conf.file + ' does not match file pattern');

        console.error ('Opening data ' + name + ': ' + conf.file);
        const fh = await fs_p.open (conf.file, 'r');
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
        if (conf.db) await conf.db.close ();

        console.error ('Done reading ' + name + ': ' + JSON.stringify (archives));
        this.trees[name] = { ...conf, archives, db, offset, cache: new Map () };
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
                        if (current) await withTree (current, () => this.load (current));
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
