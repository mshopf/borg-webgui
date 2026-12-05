import path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { repositoryIdentity } from './backup-repository';

/** What locates a destination's restore index and binds it to a repository. */
export interface IndexTarget { id: string; indexFile?: string; repository: { location: string } }

export function treeFile (target: Pick<IndexTarget, 'id' | 'indexFile'>): string {
    return target.indexFile === undefined ? path.resolve ('data/managed', target.id + '-data-tree.bin') : path.resolve (target.indexFile);
}
/** The index exists and was built from this repository (sidecar `TREE.repository.json`). */
export async function indexMatchesRepository (target: IndexTarget): Promise<boolean> {
    try {
        const input: unknown = JSON.parse (await fs.readFile (treeFile (target) + '.repository.json', 'utf8'));
        if (typeof input !== 'object' || input === null || !('repository' in input) || input.repository !== repositoryIdentity (target.repository.location)) return false;
        await fs.access (treeFile (target)); return true;
    } catch (error) {
        if (error instanceof SyntaxError || (error instanceof Error && 'code' in error && error.code === 'ENOENT')) return false;
        throw error;
    }
}
export async function recordIndexRepository (target: IndexTarget): Promise<void> {
    const filename = treeFile (target) + '.repository.json';
    const temporary = filename + '.' + randomUUID () + '.tmp';
    try {
        await fs.writeFile (temporary, JSON.stringify ({ version: 1, repository: repositoryIdentity (target.repository.location) }) + '\n', { flag: 'wx', mode: 0o600 });
        await fs.rename (temporary, filename);
    } finally { await fs.rm (temporary, { force: true }); }
}
