/**
 * SQLite index files (plan §4.3): schema V1 (`sq1`, normalized) and V2 (`sq2`/`sq2d`, clustered with
 * packed histories), the common `meta` and `archive` tables, and connection settings.
 */
import type { DatabaseSync } from 'node:sqlite';

/** `meta.format`: identifies the file; readers refuse anything else. */
export const FORMAT_NAME = 'borg-webgui-restore-index';
/** `meta.version`: incremented on incompatible changes. */
export const FORMAT_VERSION = 1;
export type SqliteSchema = 'v1' | 'v2';
/** Benchmark ids of the schemas. */
export const SCHEMA_IDS: Record<SqliteSchema, string> = { v1: 'sq1', v2: 'sq2' };

/** Entry kinds. Directories have one version start per present archive unless their starts are explicit (the root). */
export const Kind = { File: 0, Dir: 1, Link: 2, DirExplicit: 3 } as const;
export type Kind = typeof Kind[keyof typeof Kind];
/** True for both directory kinds. */
export function isDir (kind: number): boolean { return kind === Kind.Dir || kind === Kind.DirExplicit; }
/** Container id of the root directory; the root row itself has parent -1 and name ''. */
export const ROOT = 0;
export const ROOT_PARENT = -1;

/** Connection settings of builders; defaults as plan §4.3. */
export interface SqliteOptions {
    /** Bytes; applies when the file is created. */
    pageSize?: number;
    /** KiB of page cache (positive) — stored as a negative `cache_size`. */
    cacheKiB?: number;
    journalMode?: 'WAL' | 'DELETE' | 'TRUNCATE' | 'OFF' | 'MEMORY';
    synchronous?: 'OFF' | 'NORMAL' | 'FULL';
    /** One-shot build: journal and synchronous writes off; the file is switched to WAL when closed. */
    bulk?: boolean;
}
export const DEFAULT_OPTIONS: Required<Omit<SqliteOptions, 'bulk'>> = { pageSize: 8192, cacheKiB: 262144, journalMode: 'WAL', synchronous: 'NORMAL' };

const COMMON = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
CREATE TABLE archive (ordinal INTEGER PRIMARY KEY, name TEXT NOT NULL, started INTEGER, live INTEGER NOT NULL DEFAULT 1);
CREATE UNIQUE INDEX archive_live_name ON archive (name) WHERE live = 1;
`;

const V1 = `
CREATE TABLE entry (id INTEGER PRIMARY KEY, parent INTEGER NOT NULL, name TEXT NOT NULL, kind INTEGER NOT NULL,
                    size INTEGER, mtime INTEGER, link TEXT,
                    agg_count INTEGER, agg_size INTEGER, cur_count INTEGER, cur_size INTEGER,
                    UNIQUE (parent, name));
CREATE TABLE presence (entry INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER, PRIMARY KEY (entry, first)) WITHOUT ROWID;
CREATE INDEX presence_by_first ON presence (first);
CREATE INDEX presence_by_last ON presence (last) WHERE last IS NOT NULL;
CREATE TABLE version_start (entry INTEGER NOT NULL, ordinal INTEGER NOT NULL, PRIMARY KEY (entry, ordinal)) WITHOUT ROWID;
CREATE INDEX version_start_by_ordinal ON version_start (ordinal, entry);
INSERT INTO entry (id, parent, name, kind, agg_count, agg_size, cur_count, cur_size) VALUES (0, -1, '', 3, 0, 0, 0, 0);
`;

const V2 = `
CREATE TABLE node (parent INTEGER NOT NULL, name TEXT NOT NULL, dir_id INTEGER, kind INTEGER NOT NULL,
                   size INTEGER, mtime INTEGER, link TEXT,
                   agg_count INTEGER, agg_size INTEGER, cur_count INTEGER, cur_size INTEGER,
                   hist BLOB NOT NULL, PRIMARY KEY (parent, name)) WITHOUT ROWID;
CREATE TABLE dir (id INTEGER PRIMARY KEY, parent INTEGER NOT NULL, name TEXT NOT NULL);
CREATE TABLE changed (ordinal INTEGER NOT NULL, parent INTEGER NOT NULL, PRIMARY KEY (ordinal, parent)) WITHOUT ROWID;
INSERT INTO dir (id, parent, name) VALUES (0, -1, '');
INSERT INTO node (parent, name, dir_id, kind, agg_count, agg_size, cur_count, cur_size, hist) VALUES (-1, '', 0, 3, 0, 0, 0, 0, X'0100');
`;

/** Creates the tables of a new index file. */
export function createSchema (db: DatabaseSync, schema: SqliteSchema): void {
    db.exec ('BEGIN');
    db.exec (COMMON + (schema === 'v1' ? V1 : V2));
    const insert = db.prepare ('INSERT INTO meta (key, value) VALUES (?, ?)');
    insert.run ('format', FORMAT_NAME);
    insert.run ('version', String (FORMAT_VERSION));
    insert.run ('schema', schema);
    insert.run ('created', new Date ().toISOString ());
    insert.run ('root_pending', '[]');
    db.exec ('COMMIT');
}

/** The schema of an index file; throws for anything that is not a readable index of this version. */
export function readSchema (db: DatabaseSync): SqliteSchema {
    let rows: { key: string; value: string | null }[];
    try { rows = db.prepare ('SELECT key, value FROM meta').all () as typeof rows; }
    catch { throw Error ('not a restore index (no meta table)'); }
    const meta = new Map (rows.map (row => [row.key, row.value]));
    if (meta.get ('format') !== FORMAT_NAME) throw Error ('not a restore index');
    if (meta.get ('version') !== String (FORMAT_VERSION)) throw Error ('unsupported restore index version ' + String (meta.get ('version')));
    const schema = meta.get ('schema');
    if (schema !== 'v1' && schema !== 'v2') throw Error ('unknown restore index schema ' + String (schema));
    return schema;
}

/** Applies connection settings of a builder. */
export function applyOptions (db: DatabaseSync, options: SqliteOptions, created: boolean): void {
    // Options left undefined (e.g. CLI flags not given) keep the defaults.
    const given = Object.fromEntries (Object.entries (options).filter (([, value]) => value !== undefined)) as SqliteOptions;
    const settings = { ...DEFAULT_OPTIONS, ...given };
    if (created) db.exec ('PRAGMA page_size = ' + String (Math.trunc (settings.pageSize)));
    db.exec ('PRAGMA cache_size = ' + String (-Math.trunc (settings.cacheKiB)));
    db.exec ('PRAGMA temp_store = FILE');
    db.exec ('PRAGMA busy_timeout = 10000');
    if (options.bulk) {
        db.exec ('PRAGMA journal_mode = OFF');
        db.exec ('PRAGMA synchronous = OFF');
    } else {
        db.exec ('PRAGMA journal_mode = ' + settings.journalMode);
        db.exec ('PRAGMA synchronous = ' + settings.synchronous);
    }
}

/** True if the file starts with the SQLite header. */
export function isSqliteHeader (header: Buffer): boolean {
    return header.subarray (0, 16).toString ('latin1') === 'SQLite format 3\0';
}
