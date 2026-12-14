import express from 'express';
import { z } from 'zod';
import { withTree, browseArchive, browseFiles } from '../restore/archive-browse';
import type { AccessControl } from '../auth/access-control';
import type { RestoreTrees } from '../restore/trees';
import type { Config } from '../types';

const integer = z.string ().regex (/^\d+$/).transform (Number).pipe (z.number ().int ().min (0).max (Number.MAX_SAFE_INTEGER));
// Repeated or bracketed keys (`archive[]=1`) are rejected rather than ignored.
const browseQuery = z.strictObject ({ archive: integer.optional (), cursor: integer.optional (), revision: z.string ().regex (/^[0-9a-f]{1,64}$/).optional () });
/** The revision of the archive table that archive numbers, pages and cursors refer to. */
export const REVISION_HEADER = 'X-Index-Revision';

/** Archive names of a tree and directory listings: union history or a single archive, paged. */
export function browseRoutes ({ access, trees, config }: { access: AccessControl; trees: RestoreTrees; config: () => Config }): express.Router {
    const router = express.Router ();
    router.get ('/archives/:backup', (req, res) => {
        access.require (req, req.params.backup, 'browse');
        const entry = trees.get (req.params.backup);
        if (!entry) return res.status (404).send (null);
        res.setHeader (REVISION_HEADER, entry.revision);
        return res.json (entry.archives);
    });
    router.get ('/data/:backup/{*path}', async (req, res) => {
        access.require (req, req.params.backup, 'browse');
        const directory = req.params.path?.join ('/') ?? '';
        console.log (`* api/data ${req.params.backup} ${directory}`);
        const entry = trees.get (req.params.backup);
        if (entry === undefined) return res.status (404).send (null);
        const query = browseQuery.safeParse (req.query);
        // Archive numbers and cursors of another revision would name other archives.
        if (query.data?.revision !== undefined && query.data.revision !== entry.revision) {
            return res.status (409).json ({ error: 'The backups of this destination changed; load them again' });
        }
        const archive = query.data?.archive;
        if (!query.success || (archive !== undefined && (archive < 1 || archive >= entry.archives.length))) {
            return res.status (400).json ({ error: 'Invalid archive or cursor' });
        }
        res.setHeader (REVISION_HEADER, entry.revision);
        try {
            return await withTree (entry, async () => {
                if (trees.get (req.params.backup) !== entry) return res.status (409).json ({ error: 'The backups of this destination changed; load them again' });
                const result = archive === undefined ? await browseFiles (entry, directory, config ().max_cache_entries)
                    : await browseArchive (entry, directory, archive, query.data.cursor ?? 0);
                return result === null ? res.status (404).send (null) : res.json (result);
            });
        } catch (error) {
            console.error (error);
            return res.headersSent ? undefined : res.status (500).json ({ error: 'Cannot read backup data' });
        }
    });
    return router;
}
