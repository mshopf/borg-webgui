/**
 * SQLite index reader (plan §4.6) for both schemas: positional archive numbers from the live ordinals,
 * files-first listings as `browseFiles` returns them, and backup-first pages by name with an opaque
 * cursor (the base64url name of the last child of the page). Every call runs in one read transaction,
 * so it sees one state of the file while a builder writes (WAL).
 */
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { indexRevision } from './revision';
import { covers, decodeHistory, LiveOrdinals, positions, type History, type Run } from './history';
import { isDir, Kind, readSchema, type SqliteSchema } from './sqlite-schema';
import { IndexRevisionError, PAGE_LIMIT, type ArchivePage, type IndexReader, type PublicNode, type ReadOptions } from './types';

interface Row {
    key: string; container: number; kind: number; size: number | null; mtime: number | null; link: string | null;
    agg_count: number | null; agg_size: number | null;
}
interface Entry extends Row { history: History }

/** The result of a synchronous call as a promise; exceptions become rejections. */
function settle<T> (action: () => T): Promise<T> {
    try { return Promise.resolve (action ()); }
    catch (error) { return Promise.reject (error instanceof Error ? error : Error (String (error))); }
}

/** Encodes a page cursor (the last name of a page). */
export function encodeCursor (name: string): string { return Buffer.from (name, 'utf8').toString ('base64url'); }
/** Decodes a page cursor; throws for anything a reader did not produce. */
export function decodeCursor (cursor: string): string {
    if (!/^[A-Za-z0-9_-]{1,1400}$/.test (cursor)) throw Error ('invalid cursor');
    return Buffer.from (cursor, 'base64url').toString ('utf8');
}

/** Row access of a schema. */
interface Queries {
    root (): Row | undefined;
    child (container: number, key: string): Row | undefined;
    history (row: Row): History;
    children (container: number): Entry[];
    /** Children present at `ordinal`, in name order, after `after` (null: from the start), at most `limit`. */
    page (container: number, ordinal: number, after: string | null, limit: number): Row[];
}

class V1Queries implements Queries {
    private s: Record<string, StatementSync>;
    constructor (db: DatabaseSync) {
        const columns = 'id AS container, name AS key, kind, size, mtime, link, agg_count, agg_size';
        const present = 'EXISTS (SELECT 1 FROM presence p WHERE p.entry = e.id AND p.first <= ?2 AND (p.last IS NULL OR p.last >= ?2))';
        this.s = {
            root: db.prepare (`SELECT ${columns} FROM entry WHERE id = 0`),
            child: db.prepare (`SELECT ${columns} FROM entry WHERE parent = ? AND name = ?`),
            runs: db.prepare ('SELECT first, last FROM presence WHERE entry = ? ORDER BY first'),
            starts: db.prepare ('SELECT ordinal FROM version_start WHERE entry = ? ORDER BY ordinal'),
            children: db.prepare (`SELECT ${columns} FROM entry WHERE parent = ?`),
            childRuns: db.prepare ('SELECT p.entry, p.first, p.last FROM entry e JOIN presence p ON p.entry = e.id WHERE e.parent = ? ORDER BY p.entry, p.first'),
            childStarts: db.prepare ('SELECT v.entry, v.ordinal FROM entry e JOIN version_start v ON v.entry = e.id WHERE e.parent = ? ORDER BY v.entry, v.ordinal'),
            first: db.prepare (`SELECT e.id AS container, e.name AS key, e.kind, e.size, e.agg_count, e.agg_size FROM entry e
                WHERE e.parent = ?1 AND ${present} ORDER BY e.name LIMIT ?3`),
            next: db.prepare (`SELECT e.id AS container, e.name AS key, e.kind, e.size, e.agg_count, e.agg_size FROM entry e
                WHERE e.parent = ?1 AND e.name > ?4 AND ${present} ORDER BY e.name LIMIT ?3`)
        };
    }
    private st (name: string): StatementSync {
        const statement = this.s[name];
        if (!statement) throw Error ('no statement ' + name);
        return statement;
    }
    root (): Row | undefined { return this.st ('root').get () as Row | undefined; }
    child (container: number, key: string): Row | undefined { return this.st ('child').get (container, key) as Row | undefined; }
    history (row: Row): History {
        const runs = (this.st ('runs').all (row.container) as unknown as Run[]).map (run => ({ first: run.first, last: run.last }));
        const starts = row.kind === Kind.Dir ? null : (this.st ('starts').all (row.container) as unknown as { ordinal: number }[]).map (start => start.ordinal);
        return { runs, starts };
    }
    children (container: number): Entry[] {
        const entries = new Map<number, Entry> ();
        for (const row of this.st ('children').all (container) as unknown as Row[]) {
            entries.set (row.container, { ...row, history: { runs: [], starts: row.kind === Kind.Dir ? null : [] } });
        }
        for (const run of this.st ('childRuns').all (container) as unknown as { entry: number; first: number; last: number | null }[]) {
            entries.get (run.entry)?.history.runs.push ({ first: run.first, last: run.last });
        }
        for (const start of this.st ('childStarts').all (container) as unknown as { entry: number; ordinal: number }[]) {
            entries.get (start.entry)?.history.starts?.push (start.ordinal);
        }
        return [...entries.values ()];
    }
    page (container: number, ordinal: number, after: string | null, limit: number): Row[] {
        return (after === null ? this.st ('first').all (container, ordinal, limit) : this.st ('next').all (container, ordinal, limit, after)) as unknown as Row[];
    }
}

interface V2Row extends Row { hist: Uint8Array }

class V2Queries implements Queries {
    private s: Record<string, StatementSync>;
    constructor (db: DatabaseSync) {
        const columns = 'dir_id AS container, name AS key, kind, size, mtime, link, agg_count, agg_size, hist';
        this.s = {
            root: db.prepare (`SELECT ${columns} FROM node WHERE parent = -1 AND name = ''`),
            child: db.prepare (`SELECT ${columns} FROM node WHERE parent = ? AND name = ?`),
            children: db.prepare (`SELECT ${columns} FROM node WHERE parent = ?`),
            first: db.prepare ('SELECT dir_id AS container, name AS key, kind, size, agg_count, agg_size, hist FROM node WHERE parent = ? ORDER BY name'),
            next: db.prepare ('SELECT dir_id AS container, name AS key, kind, size, agg_count, agg_size, hist FROM node WHERE parent = ? AND name > ? ORDER BY name')
        };
    }
    private st (name: string): StatementSync {
        const statement = this.s[name];
        if (!statement) throw Error ('no statement ' + name);
        return statement;
    }
    root (): Row | undefined { return this.st ('root').get () as V2Row | undefined; }
    child (container: number, key: string): Row | undefined { return this.st ('child').get (container, key) as V2Row | undefined; }
    history (row: Row): History { return decodeHistory ((row as V2Row).hist); }
    children (container: number): Entry[] {
        return (this.st ('children').all (container) as unknown as V2Row[]).map (row => ({ ...row, history: decodeHistory (row.hist) }));
    }
    page (container: number, ordinal: number, after: string | null, limit: number): Row[] {
        const rows: Row[] = [];
        const iterator = (after === null ? this.st ('first').iterate (container) : this.st ('next').iterate (container, after)) as IterableIterator<V2Row>;
        for (const row of iterator) {
            if (!covers (decodeHistory (row.hist).runs, ordinal)) continue;
            rows.push (row);
            if (rows.length >= limit) break;
        }
        // Stop the statement early so that it releases its read state.
        iterator.return?.();
        return rows;
    }
}

/** Reads an SQLite restore index of either schema. */
export class SqliteReader implements IndexReader {
    readonly format = 'sqlite';
    private queries: Queries;
    private live = new LiveOrdinals ([]);
    private names: (string | null)[] = [null];
    private rev = indexRevision ([null]);
    private dataVersion = -1;
    private versionStatement: StatementSync;
    private archiveStatement: StatementSync;

    private constructor (private db: DatabaseSync, readonly schema: SqliteSchema) {
        this.queries = schema === 'v1' ? new V1Queries (db) : new V2Queries (db);
        this.versionStatement = db.prepare ('PRAGMA data_version');
        this.archiveStatement = db.prepare ('SELECT ordinal, name FROM archive WHERE live = 1 ORDER BY ordinal');
        this.read (() => undefined);
    }

    /** Opens an index file read-only. */
    static open (file: string): SqliteReader {
        const db = new DatabaseSync (file, { readOnly: true, timeout: 10000 });
        try { return new SqliteReader (db, readSchema (db)); }
        catch (error) { db.close (); throw error; }
    }

    /** Runs `action` in a read transaction after reloading the archive table if another connection changed the file. */
    private read<T> (action: () => T, options?: ReadOptions): T {
        this.db.exec ('BEGIN');
        try {
            const version = (this.versionStatement.get () as { data_version: number }).data_version;
            if (version !== this.dataVersion) {
                const rows = this.archiveStatement.all () as { ordinal: number; name: string }[];
                this.live = new LiveOrdinals (rows.map (row => row.ordinal));
                this.names = [null, ...rows.map (row => row.name)];
                this.rev = indexRevision (this.names);
                this.dataVersion = version;
            }
            if (options?.revision !== undefined && options.revision !== this.rev) throw new IndexRevisionError (options.revision, this.rev);
            return action ();
        } finally {
            this.db.exec ('COMMIT');
        }
    }

    archives (): (string | null)[] { return this.read (() => [...this.names]); }
    revision (): string { return this.read (() => this.rev); }

    /** The directory at `path` (directory names without the `/` prefix), or undefined. */
    private directory (path: string): Row | undefined {
        let row = this.queries.root ();
        for (const part of path.split ('/')) {
            if (part === '' || !row) continue;
            row = this.queries.child (row.container, '/' + part);
        }
        return row;
    }

    private node (row: Row, history: History): PublicNode {
        const directory = isDir (row.kind);
        return { a: positions (history.runs, history.starts, this.live), s: row.size ?? undefined, t: row.mtime ?? undefined,
            l: row.link ?? undefined, C: directory ? row.agg_count ?? undefined : undefined, S: directory ? row.agg_size ?? undefined : undefined,
            c: directory ? null : undefined };
    }

    filesFirst (path: string, options?: ReadOptions): Promise<PublicNode | null> {
        return settle (() => this.read (() => {
            const row = this.directory (path);
            if (!row) return null;
            const entries = this.queries.children (row.container);
            // Same key order as bOt: names sorted as JavaScript strings.
            entries.sort ((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
            const children = Object.create (null) as Record<string, PublicNode>;
            for (const entry of entries) children[entry.key] = this.node (entry, entry.history);
            return { ...this.node (row, this.queries.history (row)), c: children };
        }, options));
    }

    snapshotPage (path: string, archive: number, cursor: string | null = null, limit = PAGE_LIMIT, options?: ReadOptions): Promise<ArchivePage | null> {
        return settle (() => this.read (() => {
            const after = cursor === null ? null : decodeCursor (cursor);
            const row = this.directory (path);
            if (!row) return null;
            const ordinal = this.live.ordinal (archive);
            const children = Object.create (null) as Record<string, PublicNode>;
            if (ordinal === null) return { c: children, next: null };
            const rows = this.queries.page (row.container, ordinal, after, limit + 1);
            const more = rows.length > limit;
            if (more) rows.length = limit;
            for (const child of rows) {
                const directory = isDir (child.kind);
                children[child.key] = { s: child.size ?? undefined, c: directory ? null : undefined,
                    C: directory ? child.agg_count ?? undefined : undefined, S: directory ? child.agg_size ?? undefined : undefined };
            }
            const last = rows[rows.length - 1];
            return { c: children, next: more && last ? encodeCursor (last.key) : null };
        }, options));
    }

    history (path: string, options?: ReadOptions): Promise<PublicNode | null> {
        return settle (() => this.read (() => {
            const parts = path.split ('/');
            const directory = path === '' || path.endsWith ('/');
            const last = directory ? undefined : parts.pop ();
            let row = this.directory (parts.join ('/'));
            if (row && last !== undefined) row = this.queries.child (row.container, last);
            return row ? this.node (row, this.queries.history (row)) : null;
        }, options));
    }

    async close (): Promise<void> {
        if (this.db.isOpen) this.db.close ();
        await Promise.resolve ();
    }
}

