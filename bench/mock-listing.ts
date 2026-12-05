// Encodes listings (borg list --json-lines as tree.js reads it), change lists and truth files.
// The listing encoder writes bytes directly into large chunks; it is the generator's hot loop.
import { GONE } from './mock-state';
import type { ArchiveChanges, MockState, TruthPath } from './mock-state';
import { MAX_PATH, TYPE_DIR, TYPE_FILE, TYPE_LINK, mode, modeBytes } from './mock-names';

const CHUNK = 4 << 20;
/** Room for the longest possible line: escaped 4 KB path, 4 KB link target, fixed fields. */
const LINE_RESERVE = 6 * MAX_PATH + MAX_PATH + 512;

const ascii = (text: string): Uint8Array => Buffer.from (text, 'latin1');
const OPEN = ascii ('{"type":"');
const MODE = ascii ('","mode":"');
const PATH = ascii ('","path":"');
const SIZE = ascii ('","size":');
const TIME = ascii (',"isomtime":"');
const LINK = ascii ('","linktarget":"');
const CLOSE = ascii ('"}\n');
const TYPE_CHAR = [45, 108, 100];      // '-', 'l', 'd'

/** "YYYY-MM-DD" of every day from 1970 to 2106 (uint32 seconds), 10 bytes each. */
const DAYS = ((): Uint8Array => {
    const days = Math.ceil (4294967296 / 86400) + 1;
    const table = new Uint8Array (days * 10);
    for (let d = 0; d < days; d++) table.set (ascii (new Date (d * 86_400_000).toISOString ().slice (0, 10)), d * 10);
    return table;
}) ();

function put (buf: Uint8Array, p: number, bytes: Uint8Array): number {
    for (let i = 0; i < bytes.length; i++) buf[p + i] = bytes[i] ?? 0;
    return p + bytes.length;
}
function putNumber (buf: Uint8Array, p: number, value: number): number {
    if (value < 10) { buf[p] = 48 + value; return p + 1; }
    let digits = 1;
    for (let v = value; v >= 10; v = Math.floor (v / 10)) digits++;
    for (let i = digits - 1, v = value; i >= 0; i--, v = Math.floor (v / 10)) buf[p + i] = 48 + v % 10;
    return p + digits;
}
/** Writes Borg's isomtime ("2025-03-01T12:34:56.000000") of whole seconds. */
function putTime (buf: Uint8Array, p: number, seconds: number): number {
    const day = Math.floor (seconds / 86400);
    let rest = seconds - day * 86400;
    for (let i = 0; i < 10; i++) buf[p + i] = DAYS[day * 10 + i] ?? 48;
    const h = Math.floor (rest / 3600); rest -= h * 3600;
    const m = Math.floor (rest / 60); const s = rest - m * 60;
    buf[p + 10] = 84;
    buf[p + 11] = 48 + Math.floor (h / 10); buf[p + 12] = 48 + h % 10; buf[p + 13] = 58;
    buf[p + 14] = 48 + Math.floor (m / 10); buf[p + 15] = 48 + m % 10; buf[p + 16] = 58;
    buf[p + 17] = 48 + Math.floor (s / 10); buf[p + 18] = 48 + s % 10; buf[p + 19] = 46;
    for (let i = 20; i < 26; i++) buf[p + i] = 48;
    return p + 26;
}
/** Borg's isomtime of whole seconds as text. */
export function isomtime (seconds: number): string { return new Date (seconds * 1000).toISOString ().slice (0, 19) + '.000000'; }

/** Counters of one encoded listing. */
export interface ListingCounts { lines: number; bytes: number; files: number; links: number; dirs: number; fileBytes: number; }

/**
 * Yields the listing of the current archive in chunks of about 4 MiB: a directory, then its contents
 * depth first, children in the stored (pseudo-random, scandir-like) order. Each chunk is a new buffer.
 */
export function* listingChunks (state: MockState, counts?: ListingCounts, chunkSize = CHUNK): Generator<Buffer> {
    const names = state.names;
    const { nameSeed, nameLen, sizeLo, sizeHi, mtime, kind } = state;
    const childStart = state.childStart, children = state.children;
    let buf = Buffer.allocUnsafeSlow (chunkSize);
    let p = 0;
    const path = new Uint8Array (8 * MAX_PATH);
    let lines = 0, files = 0, links = 0, dirs = 0, fileBytes = 0, bytes = 0;

    // Stack of directories: slot, next child index, path length (bytes of the escaped path).
    const stackSlot: number[] = [], stackNext: number[] = [], stackLen: number[] = [];
    const rootName = ascii (state.rootName);
    let pathLen = put (path, 0, rootName);

    const line = (id: number, type: number, plen: number): void => {
        let q = put (buf, p, OPEN);
        buf[q++] = TYPE_CHAR[type] ?? 45;
        q = put (buf, q, MODE);
        q = put (buf, q, modeBytes (type, nameSeed[id] ?? 0));
        q = put (buf, q, PATH);
        for (let i = 0; i < plen; i++) buf[q + i] = path[i] ?? 0;
        q += plen;
        q = put (buf, q, SIZE);
        const size = type === TYPE_DIR ? 0 : (sizeLo[id] ?? 0) + (sizeHi[id] ?? 0) * 4294967296;
        q = putNumber (buf, q, size);
        q = put (buf, q, TIME);
        q = putTime (buf, q, mtime[id] ?? 0);
        q = put (buf, q, LINK);
        if (type === TYPE_LINK) q = names.writeLink (buf, q, state.linkSeed (id), size);
        q = put (buf, q, CLOSE);
        lines++;
        if (type === TYPE_FILE) { files++; fileBytes += size; } else if (type === TYPE_LINK) links++; else dirs++;
        p = q;
    };

    line (0, TYPE_DIR, pathLen);
    stackSlot.push (0); stackNext.push (childStart[0] ?? 0); stackLen.push (pathLen);
    while (stackSlot.length > 0) {
        const top = stackSlot.length - 1;
        const slot = stackSlot[top] ?? 0;
        const index = stackNext[top] ?? 0;
        if (index >= (childStart[slot + 1] ?? 0)) {
            stackSlot.pop (); stackNext.pop (); stackLen.pop ();
            continue;
        }
        stackNext[top] = index + 1;
        const id = children[index] ?? 0;
        const k = kind[id] ?? GONE;
        if ((k & GONE) !== 0) continue;
        if (p + LINE_RESERVE > buf.length) {
            bytes += p;
            yield buf.subarray (0, p);
            buf = Buffer.allocUnsafeSlow (chunkSize);
            p = 0;
        }
        const type = k & 3;
        const base = stackLen[top] ?? 0;
        path[base] = 47;
        pathLen = names.write (path, base + 1, type, nameSeed[id] ?? 0, nameLen[id] ?? 1);
        line (id, type, pathLen);
        if (type === TYPE_DIR) {
            const dirSlot = sizeLo[id] ?? 0;
            stackSlot.push (dirSlot); stackNext.push (childStart[dirSlot] ?? 0); stackLen.push (pathLen);
        }
    }
    bytes += p;
    if (counts !== undefined) Object.assign (counts, { lines, bytes, files, links, dirs, fileBytes });
    if (p > 0) yield buf.subarray (0, p);
}

/** One record of a change list (§6.6). */
export interface ChangeRecord {
    op: 'add' | 'modify' | 'delete';
    path: string;
    type: string;
    mode?: string;
    size?: number;
    isomtime?: string;
    linktarget?: string;
}

const TYPE_TEXT = ['-', 'l', 'd'];

/** The listing fields of an entry, as a change record. */
export function entryRecord (state: MockState, op: 'add' | 'modify', id: number): ChangeRecord {
    const type = state.type (id);
    return {
        op, path: state.pathOf (id), type: TYPE_TEXT[type] ?? '-', mode: mode (type, state.nameSeed[id] ?? 0),
        size: type === TYPE_DIR ? 0 : state.size (id), isomtime: isomtime (state.mtime[id] ?? 0),
        linktarget: type === TYPE_LINK ? state.linkTarget (id) : ''
    };
}

/**
 * The change list of archive k against k-1: deletes first (a directory stands for its subtree), then adds
 * and modifies; both parts sorted by path, so a directory precedes its contents.
 */
export function changeRecords (state: MockState, changes: ArchiveChanges): ChangeRecord[] {
    const byPath = (a: ChangeRecord, b: ChangeRecord): number => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    const deletes: ChangeRecord[] = changes.deleted.map (d => ({ op: 'delete', path: d.path, type: TYPE_TEXT[d.type] ?? '-' }));
    deletes.sort (byPath);
    const rest: ChangeRecord[] = [];
    for (const id of changes.added) if (state.visible (id)) rest.push (entryRecord (state, 'add', id));
    for (const id of changes.modified) if (state.visible (id) && !changes.added.has (id)) rest.push (entryRecord (state, 'modify', id));
    rest.sort (byPath);
    return [...deletes, ...rest];
}

/** Change records as JSON lines. */
export function* changeChunks (records: ChangeRecord[]): Generator<Buffer> {
    let text = '';
    for (const record of records) {
        text += JSON.stringify (record) + '\n';
        if (text.length > 1 << 20) { yield Buffer.from (text, 'utf8'); text = ''; }
    }
    if (text.length > 0) yield Buffer.from (text, 'utf8');
}

/** Header line of a truth file. */
export interface TruthHeader { truth: 1; space: string; seed: number; scale: number; changeScale: number; archives: string[]; }

/** Truth file: a header with the archive names (archive k = archives[k-1]), then one line per path, sorted. */
export function* truthChunks (state: MockState): Generator<Buffer> {
    const header: TruthHeader = {
        truth: 1, space: state.space.profile.id, seed: state.space.seed, scale: state.space.scale, changeScale: state.space.changeScale,
        archives: Array.from ({ length: state.archive }, (_, i) => state.archiveName (i + 1))
    };
    let text = JSON.stringify (header) + '\n';
    const records = [...state.truth.values ()].sort ((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    for (const record of records) {
        text += JSON.stringify (truthLine (record)) + '\n';
        if (text.length > 1 << 20) { yield Buffer.from (text, 'utf8'); text = ''; }
    }
    yield Buffer.from (text, 'utf8');
}

const CLASS_TEXT = ['never', 'once', 'few', 'often', 'always'];
function truthLine (record: TruthPath): object {
    return {
        path: record.path, type: TYPE_TEXT[record.type] ?? '-', id: record.id, class: CLASS_TEXT[record.cls] ?? 'never',
        archives: record.archives, versions: record.versions, size: record.size, mtime: record.mtime, link: record.link
    };
}
