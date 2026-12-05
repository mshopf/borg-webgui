/**
 * `convert` (plan §5): builds an SQLite index from an existing bOt file by walking it with `DBuffer`,
 * without Borg. The result carries exactly bOt's information and equals a direct build from the same
 * listings (histories, latest metadata, `C`/`S`), including the state later adds and removals need.
 */
import fs from 'node:fs';
import type { DiskNode } from '../dbuffer';
import { openTreeEntry } from './bot-reader';
import type { History, Run } from './history';
import { Kind, ROOT_PARENT } from './sqlite-schema';
import { SqliteBuilder, type SqliteBuilderOptions } from './sqlite-builder';
import { newNode, type NodeState } from './sqlite-store';
import type { BuildStats } from './types';

/** Runs and version starts of a bOt history array (positions = ordinals of the converted file). */
export function historyFromBot (a: readonly number[], latest: number, explicit: boolean): History {
    const runs: Run[] = [];
    const starts: number[] = [];
    let allNegative = true;
    for (const value of a) {
        const ordinal = Math.abs (value);
        const run = runs[runs.length - 1];
        if (run && run.last === ordinal - 1) run.last = ordinal;
        else runs.push ({ first: ordinal, last: ordinal });
        if (value < 0) starts.push (ordinal);
        else allNegative = false;
    }
    const last = runs[runs.length - 1];
    if (last && last.last === latest) last.last = null;
    return { runs, starts: explicit || !allNegative ? starts : null };
}

/** Ordinals at which a child's history changes (run bounds and starts): the V2 removal hints. */
function changeOrdinals (history: History, into: Set<number>): void {
    for (const run of history.runs) {
        into.add (run.first);
        if (run.last !== null) into.add (run.last);
    }
    for (const start of history.starts ?? []) into.add (start);
}

/** Effective version starts (directories without explicit starts: every present archive). */
function effectiveStarts (history: History, latest: number): number[] {
    if (history.starts) return history.starts;
    const result: number[] = [];
    for (const run of history.runs) for (let o = run.first; o <= (run.last ?? latest); o++) result.push (o);
    return result;
}

/** Converts `botFile` into a new SQLite index `target`. */
export async function convertFromBot (botFile: string, target: string, options: SqliteBuilderOptions = {}): Promise<BuildStats & { archives: number }> {
    const start = performance.now ();
    if (fs.existsSync (target)) throw Error (target + ' already exists');
    const entry = await openTreeEntry (botFile);
    const builder = SqliteBuilder.open (target, options);
    const db = builder.database, store = builder.rowStore;
    let entries = 0;
    try {
        db.exec ('BEGIN IMMEDIATE');
        const names = entry.archives.slice (1);
        const latest = names.length;
        const insert = db.prepare ('INSERT INTO archive (ordinal, name) VALUES (?, ?)');
        names.forEach ((name, index) => insert.run (index + 1, name ?? ''));

        const state = (disk: DiskNode, parent: number, key: string): NodeState => {
            const directory = disk.c !== undefined;
            const root = parent === ROOT_PARENT;
            const history = historyFromBot (disk.a, latest, root || !directory);
            const kind = directory ? (history.starts === null ? Kind.Dir : Kind.DirExplicit) : typeof disk.l === 'string' ? Kind.Link : Kind.File;
            const node = newNode (parent, key, kind, disk.s ?? null, disk.t ?? null, disk.l ?? null);
            node.hist = history;
            node.aggCount = disk.C ?? 0;
            node.aggSize = disk.S ?? 0;
            return node;
        };
        const walk = async (disk: DiskNode, node: NodeState): Promise<void> => {
            entries++;
            store.insertFull (node);
            if (disk.c === undefined) return;
            let count = 0, size = 0;
            const changed = new Set<number> ();
            const topStarts = new Set<number> ();
            for (const name of Object.keys (disk.c).sort ()) {
                const reference = disk.c[name];
                if (!reference) continue;
                const child = await entry.db.read_tree (reference.o);
                const childNode = state (child, node.id, name);
                await walk (child, childNode);
                // consolidate_dirs: each child counts 1 plus its C; sizes are S of directories, s of files.
                count += (child.C ?? 0) + 1;
                size += child.S !== undefined ? child.S ?? 0 : child.s ?? 0;
                if (childNode.hist) {
                    changeOrdinals (childNode.hist, changed);
                    if (node.parent === ROOT_PARENT) for (const ordinal of effectiveStarts (childNode.hist, latest)) topStarts.add (ordinal);
                }
            }
            node.curCount = count;
            node.curSize = size;
            store.setAggregates (node);
            store.flush (node);
            for (const ordinal of changed) store.recordChanged (ordinal, node.id);
            if (node.parent === ROOT_PARENT) {
                // Top-level starts the root has not taken over yet (it does at the next add).
                const rootStarts = new Set (node.hist?.starts ?? []);
                const pending = [...topStarts].filter (ordinal => !rootStarts.has (ordinal)).sort ((a, b) => a - b);
                db.prepare ("INSERT OR REPLACE INTO meta (key, value) VALUES ('root_pending', ?)").run (JSON.stringify (pending));
            }
        };
        const root = await entry.db.read_tree (entry.offset);
        await walk (root, state (root, ROOT_PARENT, ''));
        db.prepare ("INSERT OR REPLACE INTO meta (key, value) VALUES ('converted_from', ?)").run (botFile);
        db.exec ('COMMIT');
    } catch (error) {
        if (db.isTransaction) db.exec ('ROLLBACK');
        await builder.close ();
        await entry.db.close ();
        fs.rmSync (target, { force: true });
        throw error;
    }
    await builder.close ();
    await entry.db.close ();
    let fileSize: number | null = null;
    try { fileSize = fs.statSync (target).size; } catch { /* none */ }
    return { ms: performance.now () - start, entriesRead: entries, entriesSkipped: 0, rowsWritten: store.rows, fileSize, archives: entry.archives.length - 1 };
}
