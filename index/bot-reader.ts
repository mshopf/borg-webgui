/**
 * The bOt reader behind the index interface: `DBuffer` plus `browseFiles`/`browseArchive` of
 * archive-browse.ts, unchanged (bOt0 files stay readable). Requests sharing a file are serialized with
 * `withTree`, keyed by the same `TreeEntry` object the server uses.
 */
import { promises as fs } from 'node:fs';
import DBuffer from '../dbuffer';
import type { DiskNode } from '../dbuffer';
import { browseArchive, browseFiles, withTree } from '../archive-browse';
import { indexRevision } from './revision';
import type { TreeEntry } from '../types';
import { IndexRevisionError, PAGE_LIMIT, type ArchivePage, type IndexReader, type PublicNode, type ReadOptions } from './types';

/** Opens a bOt file like the server does: header, root offset and archive table. */
export async function openTreeEntry (file: string): Promise<TreeEntry> {
    const db = new DBuffer (await fs.open (file, 'r'));
    try {
        const offset = await db.read_header ();
        if (typeof offset !== 'number' || !Number.isSafeInteger (offset) || offset < 0x20) throw Error ('Invalid root offset');
        const archives = await db.read_archives (0x20);
        return { file, db, offset, archives, revision: indexRevision (archives), cache: new Map () };
    } catch (error) {
        await db.close ();
        throw error;
    }
}

/** Parses a bOt page cursor (a decimal array position). */
export function parseBotCursor (cursor: string | null | undefined): number {
    if (cursor === null || cursor === undefined) return 0;
    if (!/^\d{1,15}$/.test (cursor)) throw Error ('invalid cursor');
    return Number (cursor);
}

export class BotReader implements IndexReader {
    readonly format = 'bot';
    readonly schema = 'bot';
    /** Wraps an open tree; `maxCacheEntries` is the server's `max_cache_entries` for `browseFiles` (a function: read at every call). */
    constructor (readonly entry: TreeEntry, private maxCacheEntries: number | (() => number) = 0) {}

    static async open (file: string, maxCacheEntries: number | (() => number) = 0): Promise<BotReader> {
        return new BotReader (await openTreeEntry (file), maxCacheEntries);
    }

    private check (options?: ReadOptions): void {
        if (options?.revision !== undefined && options.revision !== this.entry.revision) throw new IndexRevisionError (options.revision, this.entry.revision);
    }
    archives (): (string | null)[] { return [...this.entry.archives]; }
    revision (): string { return this.entry.revision; }

    async filesFirst (path: string, options?: ReadOptions): Promise<PublicNode | null> {
        this.check (options);
        const limit = this.maxCacheEntries;
        return await withTree (this.entry, () => browseFiles (this.entry, path, typeof limit === 'function' ? limit () : limit));
    }

    async snapshotPage (path: string, archive: number, cursor: string | null = null, limit = PAGE_LIMIT, options?: ReadOptions): Promise<ArchivePage | null> {
        this.check (options);
        const position = parseBotCursor (cursor);
        const page = await withTree (this.entry, () => browseArchive (this.entry, path, archive, position, limit));
        return page && { c: page.c, next: page.next === null ? null : String (page.next) };
    }

    async history (path: string, options?: ReadOptions): Promise<PublicNode | null> {
        this.check (options);
        return await withTree (this.entry, async () => {
            const parts = path.split ('/');
            const directory = path === '' || path.endsWith ('/');
            const last = directory ? undefined : parts.pop ();
            let node: DiskNode = await this.entry.db.read_tree (this.entry.offset);
            for (const part of parts) {
                if (part === '') continue;
                const reference = node.c?.['/' + part];
                if (!reference) return null;
                node = await this.entry.db.read_tree (reference.o);
            }
            if (last !== undefined) {
                const reference = node.c && Object.hasOwn (node.c, last) ? node.c[last] : undefined;
                if (!reference) return null;
                node = await this.entry.db.read_tree (reference.o);
            }
            return { a: node.a, s: node.s, t: node.t, l: node.l, C: node.C, S: node.S, c: node.c === undefined ? undefined : null };
        });
    }

    close (): Promise<void> {
        return withTree (this.entry, () => this.entry.db.close ());
    }
}
