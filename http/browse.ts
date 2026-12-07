import express from 'express';
import { z } from 'zod';
import { indexFormatSchema } from '../management-schema';
import { IndexRevisionError, PAGE_LIMIT } from '../index/types';
import type { IndexFormat, IndexReader } from '../index/types';
import type { AccessControl } from '../access-control';
import { readerSnapshot } from '../trees';
import type { RestoreTrees, TreeIndex } from '../trees';

const integer = z.string ().regex (/^\d+$/).transform (Number).pipe (z.number ().int ().min (0).max (Number.MAX_SAFE_INTEGER));
/** Page cursors are opaque: absent or `0` for the first page, then the `next` of the previous page. */
const cursor = z.string ().regex (/^[A-Za-z0-9_-]{1,512}$/);
// Repeated or bracketed keys (`archive[]=1`) are rejected rather than ignored.
const browseQuery = z.strictObject ({ archive: integer.optional (), cursor: cursor.optional (), revision: z.string ().regex (/^[0-9a-f]{1,64}$/).optional (),
    index: indexFormatSchema.optional () });
/** Other parameters of the archive list stay ignored, as before. */
const archivesQuery = z.object ({ index: indexFormatSchema.optional () });
/** The revision of the archive table that archive numbers, pages and cursors refer to. */
export const REVISION_HEADER = 'X-Index-Revision';
const CHANGED = 'The backups of this destination changed; load them again';

/**
 * The reader's cursor for an API cursor (`null`: first page), or undefined if the reader did not issue
 * it. bOt cursors are decimal array positions, as before; SQLite cursors get an `s` prefix, so that
 * neither reader takes the other's cursor for its own.
 */
export function readerCursor (format: IndexFormat, value: string | undefined): string | null | undefined {
    if (value === undefined || value === '0') return null;
    if (format === 'bot') return /^\d{1,15}$/.test (value) ? value : undefined;
    return value.length > 1 && value.startsWith ('s') ? value.slice (1) : undefined;
}
/** The API cursor of a reader's `next`. */
export function apiCursor (format: IndexFormat, next: string | null): string | null {
    return next === null || format === 'bot' ? next : 's' + next;
}

type View = 'files' | 'backup';
/** Browse requests per reader and view since the start: count, total and longest duration. */
export class BrowseTiming {
    private stats = new Map<string, { format: IndexFormat; view: View; count: number; seconds: number; max: number }> ();
    record (format: IndexFormat, view: View, ms: number): void {
        const key = format + ':' + view;
        const entry = this.stats.get (key) ?? { format, view, count: 0, seconds: 0, max: 0 };
        entry.count++;
        entry.seconds += ms / 1000;
        entry.max = Math.max (entry.max, ms / 1000);
        this.stats.set (key, entry);
    }
    samples (): { format: IndexFormat; view: View; count: number; seconds: number; max: number }[] {
        return [...this.stats.values ()].map (entry => ({ ...entry }));
    }
}

export interface BrowseDependencies {
    access: AccessControl;
    trees: RestoreTrees;
    timing?: BrowseTiming;
}

/**
 * Archive names of a tree and directory listings: union history or a single archive, paged. Requests read
 * the destination's served index; administrators may name one (`?index=bot|sqlite`) to compare them.
 */
export function browseRoutes ({ access, trees, timing = new BrowseTiming () }: BrowseDependencies): express.Router {
    const router = express.Router ();
    /** The reader a request names (or the served one), or the status and message why there is none. */
    const choose = (index: TreeIndex, format: IndexFormat | undefined, admin: boolean): IndexReader | [number, string] => {
        if (format === undefined) return index.served;
        if (!admin) return [403, 'Only administrators choose the index'];
        return index.reader (format) ?? [404, 'This index is not available'];
    };
    router.get ('/archives/:backup', (req, res) => {
        const user = access.require (req, req.params.backup, 'browse');
        const index = trees.get (req.params.backup);
        if (!index) return res.status (404).send (null);
        const query = archivesQuery.safeParse (req.query);
        if (!query.success) return res.status (400).json ({ error: 'Invalid index' });
        const reader = choose (index, query.data.index, user.admin);
        if (Array.isArray (reader)) return res.status (reader[0]).json ({ error: reader[1] });
        const { archives, revision } = readerSnapshot (reader);
        res.setHeader (REVISION_HEADER, revision);
        return res.json (archives);
    });
    router.get ('/data/:backup/{*path}', async (req, res) => {
        const user = access.require (req, req.params.backup, 'browse');
        const directory = req.params.path?.join ('/') ?? '';
        const start = performance.now ();
        let measured: { format: IndexFormat; view: View } | undefined;
        try {
            const index = trees.get (req.params.backup);
            if (index === undefined) return res.status (404).send (null);
            const query = browseQuery.safeParse (req.query);
            const reader = choose (index, query.data?.index, user.admin);
            if (Array.isArray (reader)) return res.status (reader[0]).json ({ error: reader[1] });
            const { archives, native, revision } = readerSnapshot (reader);
            // Archive numbers and cursors of another revision would name other archives.
            if (query.data?.revision !== undefined && query.data.revision !== revision) return res.status (409).json ({ error: CHANGED });
            const archive = query.data?.archive;
            const position = query.data ? readerCursor (reader.format, query.data.cursor) : undefined;
            if (!query.success || position === undefined || (archive !== undefined && (archive < 1 || archive >= archives.length))) {
                return res.status (400).json ({ error: 'Invalid archive or cursor' });
            }
            res.setHeader (REVISION_HEADER, revision);
            measured = { format: reader.format, view: archive === undefined ? 'files' : 'backup' };
            try {
                // `native`: the reader fails instead of answering for an archive table that changed meanwhile.
                if (archive === undefined) {
                    const node = await reader.filesFirst (directory, { revision: native });
                    return node === null ? res.status (404).send (null) : res.json (node);
                }
                const page = await reader.snapshotPage (directory, archive, position, PAGE_LIMIT, { revision: native });
                return page === null ? res.status (404).send (null) : res.json ({ c: page.c, next: apiCursor (reader.format, page.next) });
            } catch (error) {
                if (error instanceof IndexRevisionError) return res.status (409).json ({ error: CHANGED });
                console.error (error);
                return res.headersSent ? undefined : res.status (500).json ({ error: 'Cannot read backup data' });
            }
        } finally {
            // One line per request; with the reader and the time when an index was read.
            const ms = performance.now () - start;
            console.log (`* api/data ${req.params.backup} ${directory}` + (measured ? ` ${measured.format} ${ms.toFixed (1)} ms` : ''));
            if (measured) timing.record (measured.format, measured.view, ms);
        }
    });
    return router;
}
