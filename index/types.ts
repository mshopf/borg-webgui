/**
 * Restore-index interfaces shared by the bOt format (tree.js + dbuffer.js) and the SQLite formats.
 *
 * Parity contract (VALIDATE_SQLITE_FOR_INDEX.md §3): every reader returns the same responses as the
 * bOt reader of a tree built with `tree.js -i` from the same listings:
 *
 * - `archives ()` is the archive table of the API: index 0 is `null`, then the archive names (the
 *   timestamp part of the Borg archive name) in the order they were added; positions are the archive
 *   numbers used everywhere else and change when an archive is removed.
 * - `filesFirst (path)` equals `browseFiles`: the directory node `{a,s,t,l,C,S,c}` and its children
 *   (the union of all archives) with history arrays `a` of positional archive numbers. A history entry
 *   is negative when a new version starts there: the first archive of a file or link, and every archive
 *   whose (size, mtime, link) differs from the latest metadata stored before it. Reappearing after a gap
 *   with the same metadata is positive. Removing an archive that started a version makes the next
 *   remaining archive of the entry negative; removing it while it was the entry's last archive clears
 *   `s/t/l`. Directory arrays are all negative, except the root's, which keeps the signs it had when each
 *   archive was added (negative when a top-level entry started a version there). Entries stay in the
 *   union with an empty history after their last archive is removed. Children keys are bOt keys: a
 *   directory name is prefixed with `/`.
 * - `C`/`S` of a directory: the maximum, over the adds so far, of the number of union entries below it
 *   (each child counts 1 plus its own `C`) and of the sum of the children's `S` (directories) or latest
 *   `s` (files). Removing an archive does not re-evaluate them.
 * - `snapshotPage (path, archive, cursor, limit)` returns, after following `next` until it is `null`, the
 *   same set of children `{s,c,C,S}` as `browseArchive`; the page order is format specific (bOt: presence
 *   start, SQLite: name). The cursor is an opaque string: decimal array positions for bOt, an encoded
 *   name for SQLite.
 *
 * Archive numbers in requests and responses are positional; pass `revision` to make a call fail with
 * {@link IndexRevisionError} instead of answering for a different archive table.
 */
import type { PublicNode, ArchivePage as NumericArchivePage } from '../types';

export type { PublicNode };

/**
 * One item of an archive listing, normalized exactly as tree.js reads `borg list --json-lines`.
 * `other` stands for every type tree.js does not index (devices, fifos, sockets): like tree.js, builders
 * only make sure its parent directories exist in the archive.
 */
export interface ListingEntry {
    type: 'd' | '-' | 'l' | 'other';
    /** As Borg prints it: relative, `/`-separated, never `.`. */
    path: string;
    /** Files only: `size`. */
    size?: number;
    /** Files only: `Date.parse (isomtime + 'Z')`, milliseconds. */
    mtime?: number;
    /** Links only: `linktarget`. */
    link?: string;
}

/**
 * One record of a change list (plan §6.6): `{"op","path","type","size","isomtime","linktarget"}` against the
 * previous archive. `add` and `modify` carry the new metadata; `delete` of a directory removes its subtree.
 * Directories that appear are listed with `add` like Borg lists them.
 */
export interface ChangeEntry extends ListingEntry {
    op: 'add' | 'modify' | 'delete';
}

/** An archive as the index knows it. */
export interface ArchiveRef {
    /** Timestamp part of the Borg archive name (`YYYY-MM-DD-HHMMSS`), as tree.js stores it. */
    name: string;
    /** Optional start time, milliseconds since the epoch. */
    started?: number;
}

/** Where the entries of one archive come from. */
export type ListingSource =
    /** A saved listing `NAME.json`, `NAME.json.gz` or `NAME.json.zst`. */
    | { kind: 'file'; path: string }
    /** `borg list --json-lines REPOSITORY::ARCHIVE`, as tree.js runs it. */
    | { kind: 'borg'; repository: string; archive: string; lockWait?: string }
    /** Entries from elsewhere (tests, generators). */
    | { kind: 'entries'; entries: AsyncIterable<ListingEntry> | Iterable<ListingEntry> };

/** Where a change list comes from. */
export type ChangeSource =
    /** `NAME.changes.json`, `.json.gz` or `.json.zst`. */
    | { kind: 'file'; path: string }
    | { kind: 'entries'; entries: AsyncIterable<ChangeEntry> | Iterable<ChangeEntry> };

/** Cost of one builder operation. Fields a format cannot measure are `null`. */
export interface BuildStats {
    /** Wall time of the operation. */
    ms: number;
    /** Listing or change records read (after skipping `.`). */
    entriesRead: number | null;
    /** Records of type `other`. */
    entriesSkipped: number | null;
    /** Rows inserted, updated or deleted. */
    rowsWritten: number | null;
    /** Index file size after the operation (SQLite: main file + WAL). */
    fileSize: number | null;
    /** Resource use of a child process doing the work (bOt: tree.js). */
    child?: ResourceMetrics;
}

/** Resource use of a process, as `--metrics` prints it. */
export interface ResourceMetrics {
    ms: number;
    cpuUserMs: number;
    cpuSystemMs: number;
    maxRssKiB: number;
    /** Storage reads/writes from `/proc/<pid>/io`; `null` where unavailable. */
    readBytes: number | null;
    writeBytes: number | null;
}

export type IndexFormat = 'bot' | 'sqlite';
/** `bot` = bOt1 (tree.js), `v1` = normalized SQLite schema (sq1), `v2` = clustered SQLite schema (sq2, sq2d). */
export type IndexSchema = 'bot' | 'v1' | 'v2';

/** Builds and updates one index file. Each operation is atomic for SQLite (one transaction). */
export interface IndexBuilder {
    readonly format: IndexFormat;
    readonly schema: IndexSchema;
    /** Live archive names in index order (without the leading `null`). */
    archives (): Promise<string[]>;
    /** Adds one archive at the end. Its name must not be in the index yet. */
    addArchive (archive: ArchiveRef, source: ListingSource): Promise<BuildStats>;
    /**
     * Adds one archive from a change list against the latest archive in the index (`base`, if given, must
     * be that archive). Only formats that can use change lists implement it.
     */
    addArchiveFromChanges? (archive: ArchiveRef, changes: ChangeSource, options?: { base?: string }): Promise<BuildStats>;
    /** Removes one archive by name. */
    removeArchive (name: string): Promise<BuildStats>;
    close (): Promise<void>;
}

/** A backup-first page with an opaque string cursor (see the parity contract above). */
export interface ArchivePage extends Omit<NumericArchivePage, 'next'> {
    next: string | null;
}

/** Options of every reader call. */
export interface ReadOptions {
    /** Fail with {@link IndexRevisionError} unless the archive table still has this revision. */
    revision?: string;
}

/** Reads one index file. Calls see one consistent state of the file. */
export interface IndexReader {
    readonly format: IndexFormat;
    readonly schema: IndexSchema;
    /** The archive table: `[null, name1, name2, …]`. */
    archives (): (string | null)[];
    /** Identifies the archive table (see trees.ts `indexRevision`); changes whenever archive numbers change. */
    revision (): string;
    /** Directory listing over all archives (`browseFiles`); `null` if the directory is not in the index. */
    filesFirst (path: string, options?: ReadOptions): Promise<PublicNode | null>;
    /** One page of the children present in archive number `archive` (`browseArchive`). */
    snapshotPage (path: string, archive: number, cursor?: string | null, limit?: number, options?: ReadOptions): Promise<ArchivePage | null>;
    /**
     * One entry with its history and latest metadata. Directories are addressed with a trailing `/`
     * (`home/user/`), files and links without; `''` is the root.
     */
    history (path: string, options?: ReadOptions): Promise<PublicNode | null>;
    close (): Promise<void>;
}

/** The archive table changed between the caller's view and the call. */
export class IndexRevisionError extends Error {
    constructor (readonly expected: string, readonly actual: string) {
        super ('The archives of this index changed');
    }
}

/** Default and maximum page size of backup-first listings, as in the bOt reader. */
export const PAGE_LIMIT = 200;
