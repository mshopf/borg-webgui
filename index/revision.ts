/** Revision of an archive table (shared by the server and the readers, without the server's modules). */
import { createHash } from 'node:crypto';

/**
 * The revision of a tree's archive table. Pruning renumbers the archives, and a prune plus a new backup
 * keeps their count, so the names themselves identify it.
 */
export function indexRevision (archives: readonly (string | null)[]): string {
    return createHash ('sha256').update (JSON.stringify (archives)).digest ('hex').slice (0, 16);
}
