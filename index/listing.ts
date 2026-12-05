/**
 * Listing input adapters (plan §4.4): `borg list --json-lines`, saved listings and change lists, each as
 * an async iterable of normalized entries. Parsing follows tree.js `read_tree` exactly.
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { pipeline, type Readable } from 'node:stream';
import zlib from 'node:zlib';
import type { ChangeEntry, ChangeSource, ListingEntry, ListingSource } from './types';

/** tree.js: `+FILE` / `-NAME` parameters; group 4 is the archive name (timestamp part). */
const LISTING_NAME = /^((.*\/)?([^/]*-)?(\d{4}-\d{2}-\d{2}-\d{6})(\.json(?:\.gz|\.zst)?)?)$/;
const CHANGES_NAME = /^(.*\/)?([^/]*-)?(\d{4}-\d{2}-\d{2}-\d{6})\.changes\.json(?:\.gz|\.zst)?$/;
/** tree.js `/REGEX` mode: Borg archive names; group 1 is matched against the filter, group 4 is the index name. */
export const BORG_ARCHIVE_NAME = /^((.*\/)?([^/]*-)?(\d{4}-\d{2}-\d{2}-\d{6})(\.json)?)$/;

/** The archive name tree.js derives from a listing file or archive parameter, or `null`. */
export function archiveNameFromListing (file: string): string | null {
    return LISTING_NAME.exec (file)?.[4] ?? null;
}
/** The archive name of a change-list file `[PREFIX-]YYYY-MM-DD-HHMMSS.changes.json[.gz|.zst]`, or `null`. */
export function archiveNameFromChanges (file: string): string | null {
    return CHANGES_NAME.exec (file)?.[3] ?? null;
}
/** True for `NAME.json`, `NAME.json.gz` and `NAME.json.zst` (the files tree.js reads instead of Borg). */
export function isListingFile (file: string): boolean {
    return file.endsWith ('.json') || file.endsWith ('.json.gz') || file.endsWith ('.json.zst');
}

/** Lines of a (possibly compressed) text file; read and decompression errors reach the iterator. */
export function fileLines (file: string): AsyncIterable<string> {
    let input: Readable = fs.createReadStream (file);
    if (file.endsWith ('.gz')) input = pipeline (input, zlib.createGunzip (), () => {});
    else if (file.endsWith ('.zst')) input = pipeline (input, zlib.createZstdDecompress (), () => {});
    return readline.createInterface ({ input, crlfDelay: Infinity, terminal: false });
}

interface RawItem { type?: unknown; path?: unknown; size?: unknown; isomtime?: unknown; linktarget?: unknown; op?: unknown }

/**
 * One listing line as tree.js reads it. Returns `null` for the archive root `.`; types tree.js skips
 * (anything but `d`, `-` and `l`) become `other`.
 */
export function parseListingLine (line: string): ListingEntry | null {
    const item = JSON.parse (line) as RawItem;
    return normalize (item);
}

function normalize (item: RawItem): ListingEntry | null {
    if (item.path === '.') return null;
    const path = String (item.path);
    if (item.type === 'd') return { type: 'd', path };
    if (item.type === '-') {
        const entry: ListingEntry = { type: '-', path, mtime: Date.parse (String (item.isomtime) + 'Z') };
        if (typeof item.size === 'number') entry.size = item.size;
        return entry;
    }
    if (item.type === 'l') {
        const entry: ListingEntry = { type: 'l', path };
        if (typeof item.linktarget === 'string') entry.link = item.linktarget;
        return entry;
    }
    return { type: 'other', path };
}

/** Counts of one read, filled while iterating. */
export interface ReadCounters { read: number; skipped: number }

async function* parseLines (lines: AsyncIterable<string>, counters: ReadCounters): AsyncGenerator<ListingEntry> {
    let number = 0;
    for await (const line of lines) {
        number++;
        let entry: ListingEntry | null;
        try { entry = parseListingLine (line); }
        catch (error) { throw Error ('listing line ' + number + ': ' + String (error), { cause: error }); }
        if (entry === null) continue;
        if (entry.type === 'other') counters.skipped++;
        else counters.read++;
        yield entry;
    }
}

/** Entries of a saved listing `NAME.json[.gz|.zst]`. */
export function readListingFile (file: string, counters: ReadCounters = { read: 0, skipped: 0 }): AsyncIterable<ListingEntry> {
    return parseLines (fileLines (file), counters);
}

/**
 * Entries of `borg list --json-lines REPOSITORY::ARCHIVE` with tree.js's arguments; Borg's messages go to
 * stderr. The environment (passphrase etc.) is inherited. Fails after the last entry if Borg failed.
 */
export async function* readBorgListing (repository: string, archive: string, lockWait = process.env.BORG_WEBGUI_LOCK_WAIT ?? '600',
    counters: ReadCounters = { read: 0, skipped: 0 }): AsyncGenerator<ListingEntry> {
    const args = ['list', '--lock-wait', lockWait, '--format', '"{type} {path} {size} {isomtime}"', '--json-lines', repository + '::' + archive];
    console.error ('borg ' + args.join (' '));
    const child = spawn ('borg', args, { stdio: ['ignore', 'pipe', 'inherit'] });
    const exit = new Promise<number | null> ((resolve, reject) => {
        child.on ('error', reject);
        child.on ('close', resolve);
    });
    try {
        yield* parseLines (readline.createInterface ({ input: child.stdout, crlfDelay: Infinity, terminal: false }), counters);
    } finally {
        if (child.exitCode === null) child.kill ();
    }
    const code = await exit;
    if (code) throw Error ('subprocess error exit ' + String (code));
}

/** Archive names of a repository as tree.js `/REGEX` selects them: index name → Borg archive name. */
export async function borgArchives (repository: string, match: RegExp, lockWait = process.env.BORG_WEBGUI_LOCK_WAIT ?? '600'): Promise<Map<string, string>> {
    const output = await new Promise<string> ((resolve, reject) => {
        const child = spawn ('borg', ['list', '--lock-wait', lockWait, '--json', repository], { stdio: ['ignore', 'pipe', 'inherit'] });
        const chunks: Buffer[] = [];
        child.stdout.on ('data', (chunk: Buffer) => chunks.push (chunk));
        child.on ('error', reject);
        child.on ('close', code => code ? reject (Error ('borg list exit ' + String (code))) : resolve (Buffer.concat (chunks).toString ('utf8')));
    });
    const parsed = JSON.parse (output) as { archives?: { name?: unknown }[] };
    const result = new Map<string, string> ();
    for (const archive of parsed.archives ?? []) {
        const name = String (archive.name);
        const parts = BORG_ARCHIVE_NAME.exec (name);
        if (!parts) { console.error ('unknown archive naming scheme ' + name); continue; }
        if (match.test (parts[1] ?? '') && parts[4] !== undefined) result.set (parts[4], name);
    }
    return result;
}

/** Entries of any listing source. */
export function listingEntries (source: ListingSource, counters: ReadCounters = { read: 0, skipped: 0 }): AsyncIterable<ListingEntry> {
    if (source.kind === 'file') return readListingFile (source.path, counters);
    if (source.kind === 'borg') return readBorgListing (source.repository, source.archive, source.lockWait, counters);
    return countEntries (source.entries, counters);
}

async function* countEntries<T extends ListingEntry> (entries: AsyncIterable<T> | Iterable<T>, counters: ReadCounters): AsyncGenerator<T> {
    for await (const entry of entries) {
        if (entry.path === '.') continue;
        if (entry.type === 'other') counters.skipped++;
        else counters.read++;
        yield entry;
    }
}

/** One change-list line; `null` for `.`, other types as for listings. */
export function parseChangeLine (line: string): ChangeEntry | null {
    const item = JSON.parse (line) as RawItem;
    const op = item.op;
    if (op !== 'add' && op !== 'modify' && op !== 'delete') throw Error ('unknown change op ' + String (op));
    const entry = normalize (item);
    return entry ? { op, ...entry } : entry;
}

async function* parseChangeLines (lines: AsyncIterable<string>, counters: ReadCounters): AsyncGenerator<ChangeEntry> {
    let number = 0;
    for await (const line of lines) {
        number++;
        let entry: ChangeEntry | null;
        try { entry = parseChangeLine (line); }
        catch (error) { throw Error ('change line ' + number + ': ' + String (error), { cause: error }); }
        if (entry === null) continue;
        if (entry.type === 'other') counters.skipped++;
        else counters.read++;
        yield entry;
    }
}

/** Records of a change-list file `NAME.changes.json[.gz|.zst]`. */
export function readChangeFile (file: string, counters: ReadCounters = { read: 0, skipped: 0 }): AsyncIterable<ChangeEntry> {
    return parseChangeLines (fileLines (file), counters);
}

/** Records of any change source. */
export function changeEntries (source: ChangeSource, counters: ReadCounters = { read: 0, skipped: 0 }): AsyncIterable<ChangeEntry> {
    if (source.kind === 'file') return readChangeFile (source.path, counters);
    return countEntries (source.entries, counters);
}

/** Splits a listing path like tree.js: parent directory keys (`/name`) and the entry's own key. */
export function splitPath (entry: ListingEntry): { parents: string[]; key: string } {
    const path = '/' + entry.path;
    const index = path.lastIndexOf ('/');
    const parents = path.slice (0, index).split ('/').filter (part => part !== '').map (part => '/' + part);
    return { parents, key: entry.type === 'd' ? path.slice (index) : path.slice (index + 1) };
}
