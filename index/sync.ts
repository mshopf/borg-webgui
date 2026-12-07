/**
 * `sync` for any builder: brings an index to the archives of a repository like tree.js `/REGEX`
 * (removes archives that vanished, then adds missing ones in name order).
 */
import { borgArchives } from './listing';
import type { BuildStats, IndexBuilder } from './types';

export interface SyncOptions {
    repository: string;
    /** Matched against the Borg archive name (tree.js `/REGEX`). */
    match: RegExp;
    /** Seconds Borg waits for a repository lock. */
    lockWait?: string;
    /** Called before each step. */
    onStep?: (action: 'add' | 'remove', name: string) => void;
}
export interface SyncResult {
    added: string[];
    removed: string[];
    steps: (BuildStats & { action: 'add' | 'remove'; archive: string })[];
}

/** Adds missing and removes vanished archives; stops at the first failure (earlier steps stay applied). */
export async function syncIndex (builder: IndexBuilder, options: SyncOptions): Promise<SyncResult> {
    const wanted = await borgArchives (options.repository, options.match, options.lockWait);
    const current = await builder.archives ();
    const result: SyncResult = { added: [], removed: [], steps: [] };
    for (const name of [...current].reverse ()) {
        if (wanted.has (name)) continue;
        options.onStep?.('remove', name);
        result.steps.push ({ ...await builder.removeArchive (name), action: 'remove', archive: name });
        result.removed.push (name);
    }
    const present = new Set (current);
    for (const name of [...wanted.keys ()].sort ()) {
        if (present.has (name)) continue;
        const archive = wanted.get (name) ?? name;
        options.onStep?.('add', name);
        result.steps.push ({ ...await builder.addArchive ({ name }, { kind: 'borg', repository: options.repository, archive, lockWait: options.lockWait }), action: 'add', archive: name });
        result.added.push (name);
    }
    return result;
}
