/**
 * What select-sim talks to: an index file through `IndexReader` (in-process, the pure index cost) or a
 * running server through the API the restore page uses (session cookie, `X-Requested-With`, archive
 * table revision on every request). Every call is timed; in-process calls also report how long they
 * held the event loop before yielding (`syncMs`), which for the synchronous SQLite reader is the whole call.
 */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openReader } from '../index/open';
import { IndexRevisionError, type ArchivePage, type IndexReader, type PublicNode, type ReadOptions } from '../index/types';

export interface Timed<T> { value: T; ms: number; syncMs: number | null; bytes: number }

/** The archive table changed under a run (HTTP 409 or `IndexRevisionError`). */
export class RevisionChanged extends Error {}

export interface Target {
    readonly label: string;
    /** The archive table `[null, name…]` as of the last `refresh`. */
    archives (): (string | null)[];
    /** Reloads the archive table (and reopens a replaced bOt file when following). */
    refresh (): Promise<void>;
    filesFirst (path: string): Promise<Timed<PublicNode | null>>;
    page (path: string, archive: number, cursor: string | null): Promise<Timed<ArchivePage | null>>;
    /** Closes and opens the reader again (cold runs start with a fresh reader). */
    reopen (): Promise<void>;
    close (): Promise<void>;
    /** Files to evict from the page cache for cold runs (in-process only). */
    readonly files: string[];
    /** `sqlite` file and schema, if this is a local SQLite index (W5 discovery, W6 exact counts). */
    readonly sqlite?: string;
}

function bytesOf (value: unknown): number {
    return value === null || value === undefined ? 0 : Buffer.byteLength (JSON.stringify (value));
}

async function timed<T> (call: () => Promise<T>): Promise<Timed<T>> {
    const start = performance.now ();
    const promise = call ();
    const sync = performance.now () - start;
    const value = await promise;
    return { value, ms: performance.now () - start, syncMs: sync, bytes: bytesOf (value) };
}

/** An index file read in this process. */
export class ReaderTarget implements Target {
    private table: (string | null)[];
    private tableRevision: string;
    private identity: string;
    readonly files: string[];
    readonly sqlite?: string;
    private constructor (public label: string, readonly file: string, private reader: IndexReader, private options: ReaderOptions) {
        this.files = [file, file + '-wal'];
        if (reader.format === 'sqlite') this.sqlite = file;
        this.table = reader.archives ();
        this.tableRevision = reader.revision ();
        this.identity = ReaderTarget.stamp (file);
    }
    /** `botCache`: the server's `max_cache_entries` for bOt files (default 5000); `follow`: reopen replaced bOt files and pass the revision. */
    static async open (label: string, file: string, options: ReaderOptions = {}): Promise<ReaderTarget> {
        const identity = ReaderTarget.stamp (file);
        const target = new ReaderTarget (label, file, await openReader (file, options.format ?? null, options.botCache ?? 5000), options);
        target.identity = identity;
        return target;
    }
    get format (): string { return this.reader.format; }
    get schema (): string { return this.reader.schema; }
    private static stamp (file: string): string {
        try { const stat = fs.statSync (file); return String (stat.ino) + ':' + String (stat.mtimeMs); } catch { return ''; }
    }
    async reopen (): Promise<void> {
        await this.reader.close ();
        this.identity = ReaderTarget.stamp (this.file);
        this.reader = await openReader (this.file, this.options.format ?? null, this.options.botCache ?? 5000);
        this.table = this.reader.archives ();
        this.tableRevision = this.reader.revision ();
    }
    async refresh (): Promise<void> {
        // A bOt file is replaced (rename) by every change; the server reopens it, and so does a following reader.
        if (this.options.follow && this.reader.format === 'bot' && ReaderTarget.stamp (this.file) !== this.identity) await this.reopen ();
        this.table = this.reader.archives ();
        this.tableRevision = this.reader.revision ();
    }
    archives (): (string | null)[] { return this.table; }
    private read<T> (call: (options?: ReadOptions) => Promise<T>): Promise<Timed<T>> {
        // Like the restore page, a following run names the archive table its archive numbers refer to.
        const options = this.options.follow ? { revision: this.tableRevision } : undefined;
        return timed (() => call (options)).catch ((error: unknown) => {
            if (error instanceof IndexRevisionError) throw new RevisionChanged (error.message);
            throw error;
        });
    }
    filesFirst (path: string): Promise<Timed<PublicNode | null>> { return this.read (options => this.reader.filesFirst (path, options)); }
    page (path: string, archive: number, cursor: string | null): Promise<Timed<ArchivePage | null>> {
        return this.read (options => this.reader.snapshotPage (path, archive, cursor, undefined, options));
    }
    async close (): Promise<void> { await this.reader.close (); }
}
export interface ReaderOptions { format?: 'bot' | 'sqlite' | null; botCache?: number; follow?: boolean }

/** `/api/data/web/` + segments (`srv/my dir/` → `srv/my%20dir/`), as web/api.ts `pathUrl`. */
export function pathUrl (path: string): string { return path.split ('/').map (encodeURIComponent).join ('/'); }

/** A server, as the restore page calls it. */
export class HttpTarget implements Target {
    readonly files: string[] = [];
    private table: (string | null)[] = [null];
    private revision: string | undefined;
    private constructor (readonly label: string, private base: string, private backup: string, private cookie: string) {}

    /** Signs in like the web UI (`POST /api/session`) and loads the archive table. */
    static async connect (label: string, base: string, backup: string, user: string, password: string): Promise<HttpTarget> {
        const url = base.replace (/\/+$/, '');
        const response = await fetch (url + '/api/session', {
            method: 'POST', headers: { 'X-Requested-With': 'borg-webgui', Accept: 'application/json', 'Content-Type': 'application/json' },
            body: JSON.stringify ({ user, password })
        });
        await response.text ();
        if (!response.ok) throw Error ('sign-in failed with HTTP ' + String (response.status));
        const cookie = response.headers.getSetCookie ().map (value => value.split (';')[0] ?? '').filter (value => value !== '').join ('; ');
        if (cookie === '') throw Error ('sign-in returned no session cookie');
        const target = new HttpTarget (label, url, backup, cookie);
        await target.refresh ();
        return target;
    }
    private async get (path: string): Promise<{ status: number; text: string; revision: string | null }> {
        const response = await fetch (this.base + path, { headers: { 'X-Requested-With': 'borg-webgui', Accept: 'application/json', Cookie: this.cookie }, cache: 'no-store' });
        return { status: response.status, text: await response.text (), revision: response.headers.get ('X-Index-Revision') };
    }
    async refresh (): Promise<void> {
        const response = await this.get ('/api/archives/' + encodeURIComponent (this.backup));
        if (response.status !== 200) throw Error ('archives: HTTP ' + String (response.status));
        this.table = JSON.parse (response.text) as (string | null)[];
        this.revision = response.revision ?? undefined;
    }
    archives (): (string | null)[] { return this.table; }
    private query (parameters: Record<string, string | number | undefined>): string {
        const search = new URLSearchParams ();
        for (const [key, value] of Object.entries (parameters)) if (value !== undefined) search.set (key, String (value));
        const text = search.toString ();
        return text ? '?' + text : '';
    }
    private async call<T> (path: string, parameters: Record<string, string | number | undefined>): Promise<Timed<T | null>> {
        const start = performance.now ();
        const response = await this.get ('/api/data/' + encodeURIComponent (this.backup) + '/' + pathUrl (path) + this.query ({ ...parameters, revision: this.revision }));
        const ms = performance.now () - start;
        if (response.status === 404) return { value: null, ms, syncMs: null, bytes: response.text.length };
        if (response.status === 409) throw new RevisionChanged ('HTTP 409');
        if (response.status !== 200) throw Error (path + ': HTTP ' + String (response.status));
        return { value: JSON.parse (response.text) as T, ms, syncMs: null, bytes: Buffer.byteLength (response.text) };
    }
    filesFirst (path: string): Promise<Timed<PublicNode | null>> { return this.call<PublicNode> (path, {}); }
    page (path: string, archive: number, cursor: string | null): Promise<Timed<ArchivePage | null>> {
        return this.call<ArchivePage> (path, { archive, cursor: cursor ?? undefined });
    }
    async reopen (): Promise<void> { await this.refresh (); }
    async close (): Promise<void> { await Promise.resolve (); }
}

/** How cold runs empty the page cache: `drop_caches` (root, writable /proc/sys), `dd iflag=nocache` per file, or not at all. */
export type EvictMethod = 'drop_caches' | 'fadvise' | 'none';

let method: EvictMethod | undefined;
/** The best eviction available here. */
export function evictMethod (): EvictMethod {
    if (method !== undefined) return method;
    try { fs.accessSync ('/proc/sys/vm/drop_caches', fs.constants.W_OK); }
    catch { method = spawnSync ('dd', ['--version'], { stdio: 'ignore' }).status === 0 ? 'fadvise' : 'none'; return method; }
    // A read-only /proc/sys passes access () but fails on write.
    const probe = spawnSync ('sh', ['-c', 'sync; echo 1 > /proc/sys/vm/drop_caches'], { stdio: 'ignore' });
    method = probe.status === 0 ? 'drop_caches' : spawnSync ('dd', ['--version'], { stdio: 'ignore' }).status === 0 ? 'fadvise' : 'none';
    return method;
}
/** Drops `files` (or the whole page cache) from memory. `fadvise`: `dd iflag=nocache count=0` = POSIX_FADV_DONTNEED for the whole file. */
export function evict (files: readonly string[]): EvictMethod {
    const how = evictMethod ();
    if (how === 'drop_caches') spawnSync ('sh', ['-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'], { stdio: 'ignore' });
    else if (how === 'fadvise') {
        for (const file of files) if (fs.existsSync (file)) spawnSync ('dd', ['if=' + file, 'iflag=nocache', 'count=0', 'status=none'], { stdio: 'ignore' });
    }
    return how;
}

/** The `k` directories with the most children of an SQLite index (UI paths, ending with `/`), widest first. */
export function widestDirectories (file: string, k: number): { path: string; children: number }[] {
    const db = new DatabaseSync (file, { readOnly: true });
    try {
        const schema = (db.prepare ("SELECT value FROM meta WHERE key = 'schema'").get () as { value: string } | undefined)?.value;
        const table = schema === 'v1' ? 'entry' : 'node';
        const rows = db.prepare (`SELECT parent, count (*) AS n FROM ${table} WHERE parent >= 0 GROUP BY parent ORDER BY n DESC LIMIT ?`).all (k) as { parent: number; n: number }[];
        const up = db.prepare (schema === 'v1' ? 'SELECT parent, name FROM entry WHERE id = ?' : 'SELECT parent, name FROM dir WHERE id = ?');
        return rows.map (row => {
            let path = '';
            for (let id = row.parent; id > 0;) {
                const dir = up.get (id) as { parent: number; name: string } | undefined;
                if (!dir) break;
                path = dir.name.replace (/^\//, '') + '/' + path;
                id = dir.parent;
            }
            return { path, children: row.n };
        });
    } finally { db.close (); }
}
