/**
 * SQLite index builder (plan §4.5) for both schemas: full-listing ingest out of core like `tree.js -i`,
 * change-list ingest, and removal proportional to the changes at the removed archive. Every operation
 * is one transaction: a failure (or a killed process) leaves the previous state.
 *
 * bOt rules reproduced here (see index/types.ts for the contract): signs from metadata changes
 * against the latest stored metadata; entries never leave the union; directory histories all negative;
 * the root's signs fixed when an archive is added (negative if a top-level entry starts a version, OR-ed
 * with top-level starts that a removal created since the previous add, "pending"); `C`/`S` re-evaluated
 * as maxima after each add only; removing a version start moves it to the next present archive, or
 * clears the latest metadata when there is none.
 */
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { nextPresent, removeFromRuns, LiveOrdinals, type History } from './history';
import { changeEntries, listingEntries, splitPath, type ReadCounters } from './listing';
import { applyOptions, createSchema, isDir, Kind, readSchema, ROOT, ROOT_PARENT, type SqliteOptions, type SqliteSchema } from './sqlite-schema';
import { createStore, insertSorted, newNode, type NodeState, type Store } from './sqlite-store';
import type { ArchiveRef, BuildStats, ChangeEntry, ChangeSource, IndexBuilder, ListingEntry, ListingSource } from './types';

/**
 * A change list cannot be applied: entries present in the latest archive lost their latest metadata when
 * the archive after it was removed (bOt clears `s/t/l`, and tree.js starts a new version at their next
 * occurrence), and the change list has no record with their metadata. Add the archive from a full
 * listing instead (or include `modify` records for {@link paths}).
 */
export class ChangeListIncompleteError extends Error {
    constructor (readonly paths: string[]) {
        super (`the change list lacks the metadata of ${paths.length} entries whose latest version was in a removed archive (e.g. ${paths.slice (0, 3).join (', ')}); add this archive from a full listing`);
    }
}

export interface SqliteBuilderOptions extends SqliteOptions {
    /** Schema of a new file; must match an existing file when given. Default `v2`. */
    schema?: SqliteSchema;
    /** Stop at listing anomalies tree.js reports and skips (like `tree.js -s`). */
    strict?: boolean;
}

/** Shared state of one add. */
class Ingest {
    topStart = false;
    constructor (protected store: Store, protected ordinal: number, protected previous: number | null, protected strict: boolean) {}

    protected problem (message: string, path: string): void {
        console.error ('* ' + message + ' for path ' + path);
        if (this.strict) throw Error (message + ' for path ' + path);
    }
    protected get prev (): number {
        if (this.previous === null) throw Error ('open history without a previous archive');
        return this.previous;
    }
    /** Closes the open runs of everything below a directory that vanished. */
    protected closeSubtree (directory: NodeState): void {
        let closed = false;
        for (const node of this.store.loadChildren (directory.id)) {
            if (!node.open) continue;
            this.store.closeRun (node, this.prev);
            closed = true;
            if (isDir (node.kind)) this.closeSubtree (node);
            this.store.flush (node);
        }
        if (closed) this.store.recordChanged (this.prev, directory.id);
    }
    /** Applies the sum changes of a directory; returns the changes of its `C`/`S` for the parent's sums. */
    protected finishDirectory (node: NodeState, count: number, size: number): [number, number] {
        const oldCount = node.aggCount, oldSize = node.aggSize;
        if (count !== 0 || size !== 0) {
            node.curCount += count;
            node.curSize += size;
            node.aggCount = Math.max (node.aggCount, node.curCount);
            node.aggSize = Math.max (node.aggSize, node.curSize);
            this.store.setAggregates (node);
        }
        return [node.aggCount - oldCount, node.aggSize - oldSize];
    }
    /** Presence, signs and sums of the root at the end of an add. */
    protected finishRoot (root: NodeState, count: number, size: number, present: boolean, pending: number[]): void {
        if (present) {
            if (!root.open) this.store.openRun (root, this.ordinal);
            if (this.topStart) this.store.addStart (root, this.ordinal);
        } else if (root.open) this.store.closeRun (root, this.prev);
        for (const start of pending) this.store.addStart (root, start);
        pending.length = 0;
        this.finishDirectory (root, count, size);
        this.store.flush (root);
    }
}

interface Frame {
    node: NodeState;
    children: Map<string, NodeState> | null;
    /** Child directories already finished in this archive. */
    left: Set<string>;
    count: number;
    size: number;
    /** A child started a presence run or a version here. */
    changedNow: boolean;
    /** A child's run was closed at the previous archive. */
    closedPrev: boolean;
    /** A child is present in this archive. */
    seenAny: boolean;
}

function frame (node: NodeState, children: Map<string, NodeState> | null): Frame {
    return { node, children, left: new Set (), count: 0, size: 0, changedNow: false, closedPrev: false, seenAny: false };
}

function metadata (entry: ListingEntry): { kind: Kind; size: number | null; mtime: number | null; link: string | null } {
    return entry.type === '-' ? { kind: Kind.File, size: entry.size ?? null, mtime: entry.mtime ?? null, link: null }
        : { kind: Kind.Link, size: null, mtime: null, link: entry.link ?? null };
}

/**
 * Full-listing ingest. Keeps only the directories of the current path (with their children); a
 * directory is finished when the listing leaves it, as Borg lists a directory before its contents.
 */
class ListingIngest extends Ingest {
    private stack: Frame[];
    constructor (store: Store, ordinal: number, previous: number | null, strict: boolean, private pending: number[]) {
        super (store, ordinal, previous, strict);
        this.stack = [frame (store.loadRoot (), null)];
    }
    private get top (): Frame {
        const top = this.stack[this.stack.length - 1];
        if (!top) throw Error ('empty directory stack');
        return top;
    }
    private children (current: Frame): Map<string, NodeState> {
        current.children ??= new Map (this.store.loadChildren (current.node.id).map (node => [node.key, node]));
        return current.children;
    }

    entry (entry: ListingEntry): void {
        const { parents, key } = splitPath (entry);
        let depth = 0;
        while (depth < parents.length && depth + 1 < this.stack.length && this.stack[depth + 1]?.node.key === parents[depth]) depth++;
        while (this.stack.length > depth + 1) this.leave ();
        for (let i = depth; i < parents.length; i++) {
            if (!this.enter (parents[i] ?? '', entry.path)) return;
        }
        if (entry.type === 'other') return;
        if (entry.type === 'd') this.enter (key, entry.path);
        else this.leaf (key, entry);
    }

    private enter (key: string, path: string): boolean {
        const current = this.top;
        if (current.left.has (key)) {
            this.problem (`re-occurance of already processed dir '${key}'`, path);
            return false;
        }
        const children = this.children (current);
        let node = children.get (key);
        let created = false;
        if (!node) {
            node = newNode (current.node.id, key, Kind.Dir);
            this.store.insert (node, this.ordinal);
            children.set (key, node);
            current.count++;
            current.changedNow = true;
            created = true;
        } else if (!node.seen) {
            if (!node.open) { this.store.openRun (node, this.ordinal); current.changedNow = true; }
            // tree.js adds every present archive of a directory as a version start.
            if (node.kind === Kind.DirExplicit) { this.store.addStart (node, this.ordinal); current.changedNow = true; }
        }
        node.seen = true;
        current.seenAny = true;
        if (this.stack.length === 1) this.topStart = true;
        this.stack.push (frame (node, created ? new Map () : null));
        return true;
    }

    private leaf (key: string, entry: ListingEntry): void {
        const current = this.top;
        const children = this.children (current);
        const meta = metadata (entry);
        const topLevel = this.stack.length === 1;
        current.seenAny = true;
        let node = children.get (key);
        if (!node) {
            node = newNode (current.node.id, key, meta.kind, meta.size, meta.mtime, meta.link);
            this.store.insert (node, this.ordinal);
            node.seen = true;
            children.set (key, node);
            current.count++;
            current.size += meta.size ?? 0;
            current.changedNow = true;
            if (topLevel) this.topStart = true;
            return;
        }
        if (node.seen) {
            // tree.js keeps the history but takes the metadata of the later record.
            this.problem (`duplicate archive in node '${key}'`, entry.path);
            current.size += (meta.size ?? 0) - (node.size ?? 0);
            Object.assign (node, meta);
            this.store.setMeta (node);
            this.store.flush (node);
            return;
        }
        node.seen = true;
        if (!node.open) { this.store.openRun (node, this.ordinal); current.changedNow = true; }
        if (node.size !== meta.size || node.mtime !== meta.mtime || node.link !== meta.link) {
            this.store.addStart (node, this.ordinal);
            current.size += (meta.size ?? 0) - (node.size ?? 0);
            Object.assign (node, meta);
            this.store.setMeta (node);
            current.changedNow = true;
            if (topLevel) this.topStart = true;
        }
        this.store.flush (node);
    }

    private closeUnseen (current: Frame): void {
        for (const node of this.children (current).values ()) {
            if (node.seen || !node.open) continue;
            this.store.closeRun (node, this.prev);
            current.closedPrev = true;
            if (isDir (node.kind)) this.closeSubtree (node);
            this.store.flush (node);
        }
    }
    private record (current: Frame): void {
        if (current.changedNow) this.store.recordChanged (this.ordinal, current.node.id);
        if (current.closedPrev) this.store.recordChanged (this.prev, current.node.id);
    }

    private leave (): void {
        const current = this.stack.pop ();
        if (!current) return;
        const parent = this.top;
        this.closeUnseen (current);
        const [count, size] = this.finishDirectory (current.node, current.count, current.size);
        parent.count += count;
        parent.size += size;
        this.store.flush (current.node);
        this.record (current);
        parent.left.add (current.node.key);
    }

    finish (): void {
        while (this.stack.length > 1) this.leave ();
        const root = this.top;
        this.closeUnseen (root);
        this.finishRoot (root.node, root.count, root.size, root.seenAny, this.pending);
        this.record (root);
    }
}

interface Pending { node: NodeState; depth: number; count: number; size: number }

/** Change-list ingest: point updates for the changed paths; unchanged entries keep their open runs. */
class ChangeIngest extends Ingest {
    /** Entries without latest metadata that the change list must cover: [container, key]. */
    unknown: [number, string][] = [];
    private nodes = new Map<string, NodeState> ();
    private directories = new Map<number, { node: NodeState; depth: number }> ();
    private sums = new Map<number, Pending> ();
    private changedNow = new Set<number> ();
    private closedPrev = new Set<number> ();
    private root: NodeState;
    constructor (store: Store, ordinal: number, previous: number | null, strict: boolean, private pending: number[]) {
        super (store, ordinal, previous, strict);
        this.root = store.loadRoot ();
        this.directories.set (ROOT, { node: this.root, depth: 0 });
    }
    private get (container: number, key: string): NodeState | undefined {
        const id = container + '\0' + key;
        let node = this.nodes.get (id);
        if (!node) {
            node = this.store.lookup (container, key);
            if (node) this.nodes.set (id, node);
        }
        return node;
    }
    private sum (container: number): Pending {
        let sum = this.sums.get (container);
        if (!sum) {
            const directory = this.directories.get (container);
            if (!directory) throw Error ('unknown directory ' + container);
            sum = { node: directory.node, depth: directory.depth, count: 0, size: 0 };
            this.sums.set (container, sum);
        }
        return sum;
    }

    apply (change: ChangeEntry): void {
        const { parents, key } = splitPath (change);
        if (change.op === 'delete') {
            let container = ROOT;
            for (const part of parents) {
                const node = this.get (container, part);
                if (!node) return;
                container = node.id;
            }
            const node = this.get (container, key);
            if (!node?.open) return;
            if (node.seen) { this.problem ('deleted after it was added in the same change list', change.path); return; }
            this.store.closeRun (node, this.prev);
            this.closedPrev.add (container);
            if (isDir (node.kind)) this.closeSubtree (node);
            return;
        }
        let container = ROOT;
        let depth = 0;
        for (const part of parents) container = this.directory (container, part, depth++);
        if (change.type === 'other') return;
        if (change.type === 'd') { this.directory (container, key, depth); return; }
        const meta = metadata (change);
        let node = this.get (container, key);
        if (!node) {
            node = newNode (container, key, meta.kind, meta.size, meta.mtime, meta.link);
            this.store.insert (node, this.ordinal);
            node.seen = true;
            this.nodes.set (container + '\0' + key, node);
            const sum = this.sum (container);
            sum.count++;
            sum.size += meta.size ?? 0;
            this.changedNow.add (container);
            if (depth === 0) this.topStart = true;
            return;
        }
        if (!node.open) { this.store.openRun (node, this.ordinal); this.changedNow.add (container); }
        node.seen = true;
        if (node.size !== meta.size || node.mtime !== meta.mtime || node.link !== meta.link) {
            this.store.addStart (node, this.ordinal);
            this.sum (container).size += (meta.size ?? 0) - (node.size ?? 0);
            Object.assign (node, meta);
            this.store.setMeta (node);
            this.changedNow.add (container);
            if (depth === 0) this.topStart = true;
        }
    }

    /** Makes a directory present in the new archive; returns its container id. */
    private directory (container: number, key: string, depth: number): number {
        let node = this.get (container, key);
        if (!node) {
            node = newNode (container, key, Kind.Dir);
            this.store.insert (node, this.ordinal);
            this.nodes.set (container + '\0' + key, node);
            this.sum (container).count++;
            this.changedNow.add (container);
        } else if (!node.seen) {
            if (!node.open) { this.store.openRun (node, this.ordinal); this.changedNow.add (container); }
            if (node.kind === Kind.DirExplicit) { this.store.addStart (node, this.ordinal); this.changedNow.add (container); }
        }
        node.seen = true;
        this.directories.set (node.id, { node, depth: depth + 1 });
        return node.id;
    }

    finish (): void {
        const missing: string[] = [];
        for (const [container, key] of this.unknown) {
            const node = this.get (container, key);
            if (node?.open && !node.seen) missing.push (container + ':' + key);
        }
        if (missing.length) throw new ChangeListIncompleteError (missing);
        let depth = 0;
        for (const sum of this.sums.values ()) depth = Math.max (depth, sum.depth);
        for (; depth >= 1; depth--) {
            for (const sum of [...this.sums.values ()]) {
                if (sum.depth !== depth) continue;
                const [count, size] = this.finishDirectory (sum.node, sum.count, sum.size);
                if (count !== 0 || size !== 0) {
                    const parent = this.sum (sum.node.parent);
                    parent.count += count;
                    parent.size += size;
                }
            }
        }
        for (const node of this.nodes.values ()) this.store.flush (node);
        let present = false;
        for (const loaded of this.store.loadChildren (ROOT)) {
            const node = this.nodes.get (ROOT + '\0' + loaded.key) ?? loaded;
            if (!node.open) continue;
            present = true;
            if (isDir (node.kind)) this.topStart = true;
        }
        const rootSum = this.sums.get (ROOT);
        this.finishRoot (this.root, rootSum?.count ?? 0, rootSum?.size ?? 0, present, this.pending);
        for (const container of this.changedNow) this.store.recordChanged (this.ordinal, container);
        for (const container of this.closedPrev) this.store.recordChanged (this.prev, container);
    }
}

function cloneHistory (history: History): History {
    return { runs: history.runs.map (run => ({ ...run })), starts: history.starts && [...history.starts] };
}

/** Builds and updates an SQLite restore index (schema V1 or V2). */
export class SqliteBuilder implements IndexBuilder {
    readonly format = 'sqlite';
    private store: Store;
    private constructor (private db: DatabaseSync, readonly schema: SqliteSchema, private file: string, private options: SqliteBuilderOptions) {
        this.store = createStore (db, schema);
    }

    /** Opens an index file, creating it (with `options.schema`) if it does not exist. */
    static open (file: string, options: SqliteBuilderOptions = {}): SqliteBuilder {
        const created = !fs.existsSync (file);
        const db = new DatabaseSync (file);
        try {
            applyOptions (db, options, created);
            if (created) createSchema (db, options.schema ?? 'v2');
            const schema = readSchema (db);
            if (options.schema && options.schema !== schema) throw Error (`${file} has schema ${schema}, not ${options.schema}`);
            return new SqliteBuilder (db, schema, file, options);
        } catch (error) {
            db.close ();
            throw error;
        }
    }

    private live (): LiveOrdinals {
        return new LiveOrdinals ((this.db.prepare ('SELECT ordinal FROM archive WHERE live = 1 ORDER BY ordinal').all () as { ordinal: number }[]).map (row => row.ordinal));
    }
    private pending (): number[] {
        const row = this.db.prepare ("SELECT value FROM meta WHERE key = 'root_pending'").get () as { value: string } | undefined;
        return JSON.parse (row?.value ?? '[]') as number[];
    }
    private savePending (pending: number[]): void {
        this.db.prepare ("INSERT OR REPLACE INTO meta (key, value) VALUES ('root_pending', ?)").run (JSON.stringify (pending));
    }
    /** Present entries whose latest metadata a removal cleared (see {@link ChangeListIncompleteError}). */
    private unknownMetadata (): [number, string][] {
        const row = this.db.prepare ("SELECT value FROM meta WHERE key = 'unknown_metadata'").get () as { value: string } | undefined;
        return JSON.parse (row?.value ?? '[]') as [number, string][];
    }
    private saveUnknownMetadata (entries: [number, string][]): void {
        this.db.prepare ("INSERT OR REPLACE INTO meta (key, value) VALUES ('unknown_metadata', ?)").run (JSON.stringify (entries));
    }
    private async transaction (action: () => Promise<void>): Promise<void> {
        this.db.exec ('BEGIN IMMEDIATE');
        this.store.reset ();
        try {
            await action ();
            this.db.exec ('COMMIT');
        } catch (error) {
            if (this.db.isTransaction) this.db.exec ('ROLLBACK');
            throw error;
        }
    }
    private fileSize (): number {
        let size = 0;
        for (const suffix of ['', '-wal']) {
            try { size += fs.statSync (this.file + suffix).size; } catch { /* no WAL */ }
        }
        return size;
    }
    private stats (start: number, rows: number, counters: ReadCounters | null): BuildStats {
        return { ms: performance.now () - start, entriesRead: counters?.read ?? null, entriesSkipped: counters?.skipped ?? null,
            rowsWritten: this.store.rows - rows, fileSize: this.fileSize () };
    }
    /** Allocates the ordinal of a new archive. */
    private newArchive (archive: ArchiveRef): number {
        if (this.db.prepare ('SELECT 1 FROM archive WHERE name = ? AND live = 1').get (archive.name)) throw Error ('archive ' + archive.name + ' is already in the index');
        const row = this.db.prepare ('SELECT COALESCE (max (ordinal), 0) + 1 AS ordinal FROM archive').get () as { ordinal: number };
        this.db.prepare ('INSERT INTO archive (ordinal, name, started) VALUES (?, ?, ?)').run (row.ordinal, archive.name, archive.started ?? null);
        this.store.rows++;
        return row.ordinal;
    }

    async archives (): Promise<string[]> {
        return Promise.resolve ((this.db.prepare ('SELECT name FROM archive WHERE live = 1 ORDER BY ordinal').all () as { name: string }[]).map (row => row.name));
    }

    async addArchive (archive: ArchiveRef, source: ListingSource): Promise<BuildStats> {
        const start = performance.now (), rows = this.store.rows;
        const counters: ReadCounters = { read: 0, skipped: 0 };
        await this.transaction (async () => {
            const previous = this.live ().latest;
            const ordinal = this.newArchive (archive);
            const pending = this.pending ();
            const ingest = new ListingIngest (this.store, ordinal, previous, this.options.strict ?? false, pending);
            for await (const entry of listingEntries (source, counters)) ingest.entry (entry);
            ingest.finish ();
            this.savePending (pending);
            // A full listing carries the metadata of every present entry.
            this.saveUnknownMetadata ([]);
        });
        return this.stats (start, rows, counters);
    }

    async addArchiveFromChanges (archive: ArchiveRef, changes: ChangeSource, options: { base?: string } = {}): Promise<BuildStats> {
        const start = performance.now (), rows = this.store.rows;
        const counters: ReadCounters = { read: 0, skipped: 0 };
        await this.transaction (async () => {
            const live = this.live ();
            const previous = live.latest;
            if (options.base !== undefined) {
                const row = previous === null ? undefined : this.db.prepare ('SELECT name FROM archive WHERE ordinal = ?').get (previous) as { name: string } | undefined;
                if (row?.name !== options.base) throw Error (`the change list is based on ${options.base}, but the latest archive is ${row?.name ?? 'none'}`);
            }
            const ordinal = this.newArchive (archive);
            const pending = this.pending ();
            const ingest = new ChangeIngest (this.store, ordinal, previous, this.options.strict ?? false, pending);
            ingest.unknown = this.unknownMetadata ();
            for await (const change of changeEntries (changes, counters)) ingest.apply (change);
            ingest.finish ();
            this.savePending (pending);
            this.saveUnknownMetadata ([]);
        });
        return this.stats (start, rows, counters);
    }

    async removeArchive (name: string): Promise<BuildStats> {
        const start = performance.now (), rows = this.store.rows;
        await this.transaction (async () => {
            const row = this.db.prepare ('SELECT ordinal FROM archive WHERE name = ? AND live = 1').get (name) as { ordinal: number } | undefined;
            if (!row) throw Error ('not part of archives: ' + name);
            const removed = row.ordinal;
            const wasLatest = this.live ().latest === removed;
            this.db.prepare ('UPDATE archive SET live = 0 WHERE ordinal = ?').run (removed);
            this.store.rows++;
            const live = this.live ();
            const pending = this.pending ().filter (ordinal => ordinal !== removed);
            const affected = this.store.affectedByRemoval (removed, wasLatest ? live.latest : null);
            const unknown = this.unknownMetadata ();
            const sizes = new Map<number, number> ();
            const writes: { node: NodeState; before: History; meta: boolean }[] = [];
            for (const node of affected) {
                const history = node.hist;
                if (!history) continue;
                const before = cloneHistory (history);
                const result = removeFromRuns (history.runs, removed, live, wasLatest);
                let changed = result.changed, meta = false;
                const index = history.starts?.indexOf (removed) ?? -1;
                if (history.starts && index >= 0) {
                    history.starts.splice (index, 1);
                    changed = true;
                    const next = nextPresent (history.runs, removed, live);
                    if (next !== null) {
                        insertSorted (history.starts, next);
                        result.moved.push (next);
                        if (node.parent === ROOT) insertSorted (pending, next);
                    } else if (node.parent !== ROOT_PARENT) {
                        // The removed archive held the only remaining occurrence of the latest version.
                        if (node.size) sizes.set (node.parent, (sizes.get (node.parent) ?? 0) - node.size);
                        node.size = node.mtime = node.link = null;
                        meta = true;
                        // Still present (the removed archive was the latest): its metadata is unknown until the next full listing.
                        if (history.runs.at (-1)?.last === null) unknown.push ([node.parent, node.key]);
                    }
                }
                if (!changed) continue;
                writes.push ({ node, before, meta });
                if (node.parent !== ROOT_PARENT) for (const ordinal of result.moved) this.store.recordChanged (ordinal, node.parent);
            }
            for (const node of affected) {
                const delta = isDir (node.kind) ? sizes.get (node.id) : undefined;
                if (delta === undefined) continue;
                node.curSize += delta;
                this.store.setAggregates (node);
                sizes.delete (node.id);
                if (!writes.some (write => write.node === node)) this.store.flush (node);
            }
            for (const write of writes) {
                if (write.meta) this.store.setMeta (write.node);
                this.store.writeHistory (write.node, write.before);
            }
            for (const [container, delta] of sizes) this.store.adjustCurSize (container, delta);
            this.store.forgetOrdinal (removed);
            this.savePending (pending);
            this.saveUnknownMetadata (unknown);
            await Promise.resolve ();
        });
        return this.stats (start, rows, null);
    }

    /** The store of this builder (convert). */
    get rowStore (): Store { return this.store; }
    get database (): DatabaseSync { return this.db; }

    async close (): Promise<void> {
        if (!this.db.isOpen) return;
        if (this.options.bulk) this.db.exec ('PRAGMA journal_mode = WAL');
        try { this.db.exec ('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* readers may hold the WAL */ }
        this.db.close ();
        await Promise.resolve ();
    }
}
