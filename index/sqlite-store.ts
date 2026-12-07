/**
 * Row access of the two SQLite schemas behind one interface, so that the ingest and removal algorithms
 * (sqlite-builder.ts) are shared. V1 writes each change immediately as rows of `entry`, `presence` and
 * `version_start`; V2 keeps a node's packed history in memory and writes the row once in `flush`.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { decodeHistory, encodeHistory, type History, type Run } from './history';
import { Kind, ROOT, ROOT_PARENT, isDir, type SqliteSchema } from './sqlite-schema';

/** One entry as the algorithms see it. */
export interface NodeState {
    /** Container id of the parent directory; -1 for the root. */
    parent: number;
    /** bOt key: a directory's name starts with `/`. */
    key: string;
    /** Container id: V1 entry id (every entry), V2 directory id (-1 for files and links). */
    id: number;
    kind: Kind;
    size: number | null;
    mtime: number | null;
    link: string | null;
    /** Directories: `C`, `S` and the current sums they are the maximum of. */
    aggCount: number;
    aggSize: number;
    curCount: number;
    curSize: number;
    /** Has an open presence run (is in the latest archive). */
    open: boolean;
    /** Runs and starts; V2 always, V1 only where loaded for a removal. */
    hist: History | null;
    /** Present in the archive being added. */
    seen: boolean;
    /** V2: the row must be written. */
    dirty: boolean;
}

export interface Store {
    readonly schema: SqliteSchema;
    /** Rows inserted, updated or deleted so far. */
    rows: number;
    /** Forgets per-transaction state; called when an operation starts. */
    reset (): void;
    loadRoot (): NodeState;
    loadChildren (container: number): NodeState[];
    lookup (container: number, key: string): NodeState | undefined;
    /** Inserts a new entry present from `ordinal` (a version start unless it is a plain directory); sets `id`. */
    insert (node: NodeState, ordinal: number): void;
    openRun (node: NodeState, ordinal: number): void;
    addStart (node: NodeState, ordinal: number): void;
    closeRun (node: NodeState, last: number): void;
    /** Writes kind and latest metadata. */
    setMeta (node: NodeState): void;
    setAggregates (node: NodeState): void;
    flush (node: NodeState): void;
    /** Remembers that children of `container` changed at `ordinal` (V2 removal hint). */
    recordChanged (ordinal: number, container: number): void;
    /** Entries whose history mentions `ordinal`, or ends at `newLatest`; with `hist`. */
    affectedByRemoval (ordinal: number, newLatest: number | null): NodeState[];
    /** Writes the history of a node changed from `before`. */
    writeHistory (node: NodeState, before: History): void;
    forgetOrdinal (ordinal: number): void;
    adjustCurSize (container: number, delta: number): void;
    /** Inserts (or, for the root, updates) an entry with its complete history. */
    insertFull (node: NodeState): void;
}

/** A fresh node for `insert`. */
export function newNode (parent: number, key: string, kind: Kind, size: number | null = null, mtime: number | null = null, link: string | null = null): NodeState {
    return { parent, key, id: -1, kind, size, mtime, link, aggCount: 0, aggSize: 0, curCount: 0, curSize: 0,
        open: false, hist: null, seen: false, dirty: false };
}

/** Starts of a new entry at `ordinal`. */
function initialHistory (kind: Kind, ordinal: number): History {
    return { runs: [{ first: ordinal, last: null }], starts: kind === Kind.Dir ? null : [ordinal] };
}

/** Inserts into an ascending list unless present; true if inserted. */
export function insertSorted (list: number[], value: number): boolean {
    let i = list.length;
    while (i > 0 && (list[i - 1] ?? 0) > value) i--;
    if (list[i - 1] === value) return false;
    list.splice (i, 0, value);
    return true;
}

interface V1Row {
    id: number; parent: number; name: string; kind: number; size: number | null; mtime: number | null; link: string | null;
    agg_count: number | null; agg_size: number | null; cur_count: number | null; cur_size: number | null; open: number;
}

function fromV1 (row: V1Row): NodeState {
    return { parent: row.parent, key: row.name, id: row.id, kind: row.kind as Kind, size: row.size, mtime: row.mtime, link: row.link,
        aggCount: row.agg_count ?? 0, aggSize: row.agg_size ?? 0, curCount: row.cur_count ?? 0, curSize: row.cur_size ?? 0,
        open: row.open === 1, hist: null, seen: false, dirty: false };
}

const V1_COLUMNS = `e.id, e.parent, e.name, e.kind, e.size, e.mtime, e.link, e.agg_count, e.agg_size, e.cur_count, e.cur_size,
    EXISTS (SELECT 1 FROM presence p WHERE p.entry = e.id AND p.last IS NULL) AS open`;

/** Schema V1: normalized rows. */
export class V1Store implements Store {
    readonly schema = 'v1';
    rows = 0;
    private s: Record<string, StatementSync>;
    constructor (private db: DatabaseSync) {
        const p = (sql: string) => db.prepare (sql);
        this.s = {
            root: p (`SELECT ${V1_COLUMNS} FROM entry e WHERE e.id = 0`),
            children: p (`SELECT ${V1_COLUMNS} FROM entry e WHERE e.parent = ?`),
            lookup: p (`SELECT ${V1_COLUMNS} FROM entry e WHERE e.parent = ? AND e.name = ?`),
            byId: p (`SELECT ${V1_COLUMNS} FROM entry e WHERE e.id = ?`),
            insert: p ('INSERT INTO entry (parent, name, kind, size, mtime, link, agg_count, agg_size, cur_count, cur_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
            openRun: p ('INSERT INTO presence (entry, first, last) VALUES (?, ?, NULL)'),
            insertRun: p ('INSERT INTO presence (entry, first, last) VALUES (?, ?, ?)'),
            updateRun: p ('UPDATE presence SET last = ? WHERE entry = ? AND first = ?'),
            deleteRun: p ('DELETE FROM presence WHERE entry = ? AND first = ?'),
            closeRun: p ('UPDATE presence SET last = ? WHERE entry = ? AND last IS NULL'),
            addStart: p ('INSERT OR IGNORE INTO version_start (entry, ordinal) VALUES (?, ?)'),
            deleteStart: p ('DELETE FROM version_start WHERE entry = ? AND ordinal = ?'),
            meta: p ('UPDATE entry SET kind = ?, size = ?, mtime = ?, link = ? WHERE id = ?'),
            aggregates: p ('UPDATE entry SET agg_count = ?, agg_size = ?, cur_count = ?, cur_size = ? WHERE id = ?'),
            curSize: p ('UPDATE entry SET cur_size = cur_size + ? WHERE id = ?'),
            runs: p ('SELECT first, last FROM presence WHERE entry = ? ORDER BY first'),
            starts: p ('SELECT ordinal FROM version_start WHERE entry = ? ORDER BY ordinal'),
            affected: p (`SELECT entry FROM presence WHERE first = ?1 UNION SELECT entry FROM presence WHERE last = ?1
                UNION SELECT entry FROM version_start WHERE ordinal = ?1 UNION SELECT entry FROM presence WHERE last = ?2`),
            rootUpdate: p ('UPDATE entry SET kind = ?, agg_count = ?, agg_size = ?, cur_count = ?, cur_size = ? WHERE id = 0')
        };
    }
    private st (name: string): StatementSync {
        const statement = this.s[name];
        if (!statement) throw Error ('no statement ' + name);
        return statement;
    }
    private run (name: string, ...values: (number | string | null)[]): number {
        const changes = Number (this.st (name).run (...values).changes);
        this.rows += changes;
        return changes;
    }
    reset (): void { /* no per-transaction state */ }

    loadRoot (): NodeState {
        const row = this.st ('root').get () as V1Row | undefined;
        if (!row) throw Error ('index has no root entry');
        return fromV1 (row);
    }
    loadChildren (container: number): NodeState[] {
        return (this.st ('children').all (container) as unknown as V1Row[]).map (fromV1);
    }
    lookup (container: number, key: string): NodeState | undefined {
        const row = this.st ('lookup').get (container, key) as V1Row | undefined;
        return row ? fromV1 (row) : undefined;
    }
    insert (node: NodeState, ordinal: number): void {
        const directory = isDir (node.kind);
        const result = this.st ('insert').run (node.parent, node.key, node.kind, node.size, node.mtime, node.link,
            directory ? node.aggCount : null, directory ? node.aggSize : null, directory ? node.curCount : null, directory ? node.curSize : null);
        this.rows++;
        node.id = Number (result.lastInsertRowid);
        this.run ('openRun', node.id, ordinal);
        if (node.kind !== Kind.Dir) this.run ('addStart', node.id, ordinal);
        node.open = true;
    }
    openRun (node: NodeState, ordinal: number): void { this.run ('openRun', node.id, ordinal); node.open = true; }
    addStart (node: NodeState, ordinal: number): void { if (node.kind !== Kind.Dir) this.run ('addStart', node.id, ordinal); }
    closeRun (node: NodeState, last: number): void { this.run ('closeRun', last, node.id); node.open = false; }
    setMeta (node: NodeState): void { this.run ('meta', node.kind, node.size, node.mtime, node.link, node.id); }
    setAggregates (node: NodeState): void { this.run ('aggregates', node.aggCount, node.aggSize, node.curCount, node.curSize, node.id); }
    flush (_node: NodeState): void { /* V1 writes immediately */ }
    recordChanged (_ordinal: number, _container: number): void { /* V1 finds changes through its indexes */ }

    private loadHistory (node: NodeState): NodeState {
        const runs = (this.st ('runs').all (node.id) as unknown as Run[]).map (run => ({ first: run.first, last: run.last }));
        const starts = node.kind === Kind.Dir ? null : (this.st ('starts').all (node.id) as unknown as { ordinal: number }[]).map (row => row.ordinal);
        node.hist = { runs, starts };
        return node;
    }
    affectedByRemoval (ordinal: number, newLatest: number | null): NodeState[] {
        const ids = (this.st ('affected').all (ordinal, newLatest ?? -1) as unknown as { entry: number }[]).map (row => row.entry);
        const result: NodeState[] = [];
        for (const id of ids) {
            const row = this.st ('byId').get (id) as V1Row | undefined;
            if (row) result.push (this.loadHistory (fromV1 (row)));
        }
        return result;
    }
    writeHistory (node: NodeState, before: History): void {
        const after = node.hist;
        if (!after) return;
        const old = new Map (before.runs.map (run => [run.first, run.last]));
        const now = new Map (after.runs.map (run => [run.first, run.last]));
        for (const first of old.keys ()) if (!now.has (first)) this.run ('deleteRun', node.id, first);
        for (const [first, last] of now) {
            if (!old.has (first)) this.run ('insertRun', node.id, first, last);
            else if (old.get (first) !== last) this.run ('updateRun', last, node.id, first);
        }
        if (after.starts && before.starts) {
            const was = new Set (before.starts), is = new Set (after.starts);
            for (const start of was) if (!is.has (start)) this.run ('deleteStart', node.id, start);
            for (const start of is) if (!was.has (start)) this.run ('addStart', node.id, start);
        }
        node.open = after.runs[after.runs.length - 1]?.last === null;
    }
    forgetOrdinal (_ordinal: number): void { /* rows at the ordinal were rewritten by writeHistory */ }
    adjustCurSize (container: number, delta: number): void { this.run ('curSize', delta, container); }
    insertFull (node: NodeState): void {
        const hist = node.hist ?? { runs: [], starts: [] };
        if (node.parent === ROOT_PARENT) {
            node.id = ROOT;
            this.run ('rootUpdate', node.kind, node.aggCount, node.aggSize, node.curCount, node.curSize);
        } else {
            const directory = isDir (node.kind);
            const result = this.st ('insert').run (node.parent, node.key, node.kind, node.size, node.mtime, node.link,
                directory ? node.aggCount : null, directory ? node.aggSize : null, directory ? node.curCount : null, directory ? node.curSize : null);
            this.rows++;
            node.id = Number (result.lastInsertRowid);
        }
        for (const run of hist.runs) this.run ('insertRun', node.id, run.first, run.last);
        if (node.kind !== Kind.Dir) for (const start of hist.starts ?? []) this.run ('addStart', node.id, start);
        node.open = hist.runs[hist.runs.length - 1]?.last === null;
    }
}

interface V2Row {
    parent: number; name: string; dir_id: number | null; kind: number; size: number | null; mtime: number | null; link: string | null;
    agg_count: number | null; agg_size: number | null; cur_count: number | null; cur_size: number | null; hist: Uint8Array;
}

function fromV2 (row: V2Row): NodeState {
    const hist = decodeHistory (row.hist);
    return { parent: row.parent, key: row.name, id: row.dir_id ?? -1, kind: row.kind as Kind, size: row.size, mtime: row.mtime, link: row.link,
        aggCount: row.agg_count ?? 0, aggSize: row.agg_size ?? 0, curCount: row.cur_count ?? 0, curSize: row.cur_size ?? 0,
        open: hist.runs[hist.runs.length - 1]?.last === null, hist, seen: false, dirty: false };
}

const V2_COLUMNS = 'parent, name, dir_id, kind, size, mtime, link, agg_count, agg_size, cur_count, cur_size, hist';

/** Schema V2: one clustered row per entry with a packed history. */
export class V2Store implements Store {
    readonly schema = 'v2';
    rows = 0;
    private s: Record<string, StatementSync>;
    private changedSeen = new Set<string> ();
    constructor (private db: DatabaseSync) {
        const p = (sql: string) => db.prepare (sql);
        this.s = {
            root: p (`SELECT ${V2_COLUMNS} FROM node WHERE parent = -1 AND name = ''`),
            children: p (`SELECT ${V2_COLUMNS} FROM node WHERE parent = ?`),
            lookup: p (`SELECT ${V2_COLUMNS} FROM node WHERE parent = ? AND name = ?`),
            insertDir: p ('INSERT INTO dir (parent, name) VALUES (?, ?)'),
            insert: p (`INSERT INTO node (${V2_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
            update: p (`UPDATE node SET kind = ?, size = ?, mtime = ?, link = ?, agg_count = ?, agg_size = ?, cur_count = ?, cur_size = ?, hist = ?
                WHERE parent = ? AND name = ?`),
            changed: p ('INSERT OR IGNORE INTO changed (ordinal, parent) VALUES (?, ?)'),
            changedDirs: p ('SELECT parent FROM changed WHERE ordinal = ?1 UNION SELECT parent FROM changed WHERE ordinal = ?2'),
            forget: p ('DELETE FROM changed WHERE ordinal = ?'),
            dirKey: p ('SELECT parent, name FROM dir WHERE id = ?'),
            curSize: p ('UPDATE node SET cur_size = cur_size + ? WHERE parent = ? AND name = ?')
        };
    }
    private st (name: string): StatementSync {
        const statement = this.s[name];
        if (!statement) throw Error ('no statement ' + name);
        return statement;
    }
    reset (): void { this.changedSeen.clear (); }

    loadRoot (): NodeState {
        const row = this.st ('root').get () as V2Row | undefined;
        if (!row) throw Error ('index has no root entry');
        return fromV2 (row);
    }
    loadChildren (container: number): NodeState[] {
        return (this.st ('children').all (container) as unknown as V2Row[]).map (fromV2);
    }
    lookup (container: number, key: string): NodeState | undefined {
        const row = this.st ('lookup').get (container, key) as V2Row | undefined;
        return row ? fromV2 (row) : undefined;
    }
    private insertRow (node: NodeState): void {
        if (isDir (node.kind)) {
            node.id = Number (this.st ('insertDir').run (node.parent, node.key).lastInsertRowid);
            this.rows++;
        }
        const directory = isDir (node.kind);
        this.st ('insert').run (node.parent, node.key, directory ? node.id : null, node.kind, node.size, node.mtime, node.link,
            directory ? node.aggCount : null, directory ? node.aggSize : null, directory ? node.curCount : null, directory ? node.curSize : null,
            encodeHistory (node.hist ?? { runs: [], starts: [] }));
        this.rows++;
        node.dirty = false;
    }
    insert (node: NodeState, ordinal: number): void {
        node.hist = initialHistory (node.kind, ordinal);
        node.open = true;
        this.insertRow (node);
    }
    private history (node: NodeState): History {
        if (!node.hist) throw Error ('history of ' + node.key + ' not loaded');
        return node.hist;
    }
    openRun (node: NodeState, ordinal: number): void {
        this.history (node).runs.push ({ first: ordinal, last: null });
        node.open = true;
        node.dirty = true;
    }
    addStart (node: NodeState, ordinal: number): void {
        const starts = this.history (node).starts;
        if (starts && insertSorted (starts, ordinal)) node.dirty = true;
    }
    closeRun (node: NodeState, last: number): void {
        const run = this.history (node).runs.at (-1);
        if (run && run.last === null) { run.last = last; node.dirty = true; }
        node.open = false;
    }
    setMeta (node: NodeState): void { node.dirty = true; }
    setAggregates (node: NodeState): void { node.dirty = true; }
    flush (node: NodeState): void {
        if (!node.dirty) return;
        const directory = isDir (node.kind);
        this.rows += Number (this.st ('update').run (node.kind, node.size, node.mtime, node.link,
            directory ? node.aggCount : null, directory ? node.aggSize : null, directory ? node.curCount : null, directory ? node.curSize : null,
            encodeHistory (this.history (node)), node.parent, node.key).changes);
        node.dirty = false;
    }
    recordChanged (ordinal: number, container: number): void {
        const key = ordinal + ':' + container;
        if (this.changedSeen.has (key)) return;
        if (this.changedSeen.size > 100000) this.changedSeen.clear ();
        this.changedSeen.add (key);
        this.rows += Number (this.st ('changed').run (ordinal, container).changes);
    }
    affectedByRemoval (ordinal: number, newLatest: number | null): NodeState[] {
        const result = [this.loadRoot ()];
        const containers = (this.st ('changedDirs').all (ordinal, newLatest ?? -1) as unknown as { parent: number }[]).map (row => row.parent);
        for (const container of containers) {
            if (container === ROOT_PARENT) continue;
            for (const node of this.loadChildren (container)) {
                const hist = this.history (node);
                const last = hist.runs.at (-1);
                if (hist.runs.some (run => run.first === ordinal || run.last === ordinal) || hist.starts?.includes (ordinal)
                    || (newLatest !== null && last?.last === newLatest)) result.push (node);
            }
        }
        return result;
    }
    writeHistory (node: NodeState, _before: History): void {
        node.dirty = true;
        node.open = this.history (node).runs.at (-1)?.last === null;
        this.flush (node);
    }
    forgetOrdinal (ordinal: number): void {
        this.rows += Number (this.st ('forget').run (ordinal).changes);
        this.changedSeen.clear ();
    }
    adjustCurSize (container: number, delta: number): void {
        const key = this.st ('dirKey').get (container) as { parent: number; name: string } | undefined;
        if (!key) throw Error ('unknown directory ' + container);
        this.rows += Number (this.st ('curSize').run (delta, key.parent, key.name).changes);
    }
    insertFull (node: NodeState): void {
        node.open = node.hist?.runs.at (-1)?.last === null;
        if (node.parent === ROOT_PARENT) {
            node.id = ROOT;
            node.dirty = true;
            this.flush (node);
        } else this.insertRow (node);
    }
}

/** The store of a schema. */
export function createStore (db: DatabaseSync, schema: SqliteSchema): Store {
    return schema === 'v1' ? new V1Store (db) : new V2Store (db);
}
