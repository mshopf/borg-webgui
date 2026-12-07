import path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { repositoryIdentity } from './backup-repository';

/** What locates a destination's restore index and binds it to a repository. */
export interface IndexTarget { id: string; indexFile?: string; repository: { location: string } }

export function treeFile (target: Pick<IndexTarget, 'id' | 'indexFile'>): string {
    return target.indexFile === undefined ? path.resolve ('data/managed', target.id + '-data-tree.bin') : path.resolve (target.indexFile);
}
/** The SQLite restore index of a destination (shadow mode): `ID-data-tree.sqlite` next to its bOt file. */
export function sqliteFile (target: Pick<IndexTarget, 'id' | 'indexFile'>): string {
    return treeFile (target).replace (/\.bin$/, '.sqlite');
}
/** The index `file` (default: the bOt file) exists and was built from this repository (sidecar `FILE.repository.json`). */
export async function indexMatchesRepository (target: IndexTarget, file = treeFile (target)): Promise<boolean> {
    try {
        const input: unknown = JSON.parse (await fs.readFile (file + '.repository.json', 'utf8'));
        if (typeof input !== 'object' || input === null || !('repository' in input) || input.repository !== repositoryIdentity (target.repository.location)) return false;
        await fs.access (file); return true;
    } catch (error) {
        if (error instanceof SyntaxError || (error instanceof Error && 'code' in error && error.code === 'ENOENT')) return false;
        throw error;
    }
}
export async function recordIndexRepository (target: IndexTarget, file = treeFile (target)): Promise<void> {
    const filename = file + '.repository.json';
    const temporary = filename + '.' + randomUUID () + '.tmp';
    try {
        await fs.writeFile (temporary, JSON.stringify ({ version: 1, repository: repositoryIdentity (target.repository.location) }) + '\n', { flag: 'wx', mode: 0o600 });
        await fs.rename (temporary, filename);
    } finally { await fs.rm (temporary, { force: true }); }
}
/** Unbinds an index file from its repository before it is rebuilt, so that nobody opens it meanwhile. */
export async function forgetIndexRepository (file: string): Promise<void> {
    await fs.rm (file + '.repository.json', { force: true });
}
