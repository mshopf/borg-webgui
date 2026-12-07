/**
 * `compare` (plan §4.8, §5): walks a seeded sample of directories in two indexes of any formats and
 * reports every difference of the parity contract (archive table, files-first nodes and children, the
 * set of backup-first children after following all pages, single-entry histories).
 */
import type { IndexReader, PublicNode } from './types';

export interface Difference {
    what: 'archives' | 'node' | 'child' | 'order' | 'page' | 'duplicate' | 'history';
    path: string;
    archive?: number;
    key?: string;
    a?: unknown;
    b?: unknown;
}
export interface CompareOptions {
    /** Visit every directory. */
    full?: boolean;
    /** Directories down to this depth are always visited (root = 0). Default 1. */
    depth?: number;
    /** Further directories, picked at random below that depth. Default 200. */
    sample?: number;
    /** Archives compared per directory (first, last and random ones); 0 = all. Default 3. */
    archives?: number;
    /** Children per directory whose `history` is compared; Infinity = all. Default 3. */
    histories?: number;
    seed?: number;
    /** Stop after this many differences. Default 1000. */
    maxDifferences?: number;
}
export interface CompareResult { directories: number; pages: number; histories: number; differences: Difference[] }

/** A small seeded PRNG (mulberry32) for reproducible samples. */
export function seededRandom (seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul (t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul (t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** JSON as the API sends it (undefined members dropped). */
export function apiJson (value: unknown): string { return JSON.stringify (value) ?? 'undefined'; }

/** All children of a directory in one archive, following the cursors; repeated names are reported. */
export async function allPages (reader: IndexReader, path: string, archive: number, limit?: number): Promise<{ children: Record<string, PublicNode>; pages: number; duplicates: string[] } | null> {
    const children = Object.create (null) as Record<string, PublicNode>;
    const duplicates: string[] = [];
    let cursor: string | null = null, pages = 0;
    do {
        const page = await reader.snapshotPage (path, archive, cursor, limit);
        if (!page) return null;
        pages++;
        for (const [key, node] of Object.entries (page.c)) {
            if (key in children) duplicates.push (key);
            children[key] = node;
        }
        if (page.next !== null && page.next === cursor) throw Error ('cursor does not advance at ' + path);
        cursor = page.next;
    } while (cursor !== null);
    return { children, pages, duplicates };
}

function childPath (path: string, key: string): string {
    return (path === '' ? '' : path + '/') + (key.startsWith ('/') ? key.slice (1) : key);
}

/** Compares two readers; see {@link CompareOptions}. */
export async function compareReaders (a: IndexReader, b: IndexReader, options: CompareOptions = {}): Promise<CompareResult> {
    const random = seededRandom (options.seed ?? 1);
    const maxDifferences = options.maxDifferences ?? 1000;
    const result: CompareResult = { directories: 0, pages: 0, histories: 0, differences: [] };
    const report = (difference: Difference) => { if (result.differences.length < maxDifferences) result.differences.push (difference); };
    const archivesA = a.archives (), archivesB = b.archives ();
    if (apiJson (archivesA) !== apiJson (archivesB)) report ({ what: 'archives', path: '', a: archivesA, b: archivesB });
    const count = Math.min (archivesA.length, archivesB.length) - 1;
    const depthLimit = options.depth ?? 1, sample = options.sample ?? 200;
    const shallow: { path: string; depth: number }[] = [{ path: '', depth: 0 }];
    const pool: { path: string; depth: number }[] = [];
    let sampled = 0;
    const pick = (list: number[]) => {
        const archives = options.archives ?? 3;
        if (archives === 0 || archives >= count) return Array.from ({ length: count }, (_, i) => i + 1);
        const chosen = new Set ([1, count]);
        while (chosen.size < Math.min (archives, count)) chosen.add (1 + Math.floor (random () * count));
        list.push (...chosen);
        return list;
    };
    while (result.differences.length < maxDifferences) {
        let next = shallow.shift ();
        if (!next) {
            if (pool.length === 0 || (!options.full && sampled >= sample)) break;
            const index = options.full ? 0 : Math.floor (random () * pool.length);
            next = pool.splice (index, 1)[0];
            sampled++;
            if (!next) break;
        }
        const { path, depth } = next;
        result.directories++;
        const nodeA = await a.filesFirst (path), nodeB = await b.filesFirst (path);
        if (!nodeA || !nodeB) {
            if (nodeA !== nodeB) report ({ what: 'node', path, a: nodeA, b: nodeB });
            continue;
        }
        const { c: childrenA, ...ownA } = nodeA, { c: childrenB, ...ownB } = nodeB;
        if (apiJson (ownA) !== apiJson (ownB)) report ({ what: 'node', path, a: ownA, b: ownB });
        const keysA = Object.keys (childrenA ?? {}), keysB = Object.keys (childrenB ?? {});
        const keys = new Set ([...keysA, ...keysB]);
        let sameChildren = true;
        for (const key of keys) {
            const childA = childrenA?.[key], childB = childrenB?.[key];
            if (apiJson (childA) !== apiJson (childB)) { report ({ what: 'child', path, key, a: childA, b: childB }); sameChildren = false; }
        }
        if (sameChildren && apiJson (keysA) !== apiJson (keysB)) report ({ what: 'order', path, a: keysA, b: keysB });
        for (const archive of pick ([])) {
            const pageA = await allPages (a, path, archive), pageB = await allPages (b, path, archive);
            result.pages += (pageA?.pages ?? 0) + (pageB?.pages ?? 0);
            if (!pageA || !pageB) {
                if (pageA !== pageB) report ({ what: 'page', path, archive, a: pageA, b: pageB });
                continue;
            }
            for (const key of pageA.duplicates) report ({ what: 'duplicate', path, archive, key, a: true });
            for (const key of pageB.duplicates) report ({ what: 'duplicate', path, archive, key, b: true });
            for (const key of new Set ([...Object.keys (pageA.children), ...Object.keys (pageB.children)])) {
                const childA = pageA.children[key], childB = pageB.children[key];
                if (apiJson (childA) !== apiJson (childB)) report ({ what: 'page', path, archive, key, a: childA, b: childB });
            }
        }
        const histories = [...keys];
        const wanted = options.histories ?? 3;
        while (histories.length > wanted) histories.splice (Math.floor (random () * histories.length), 1);
        for (const key of histories) {
            const target = childPath (path, key) + (key.startsWith ('/') ? '/' : '');
            const historyA = await a.history (target), historyB = await b.history (target);
            result.histories++;
            if (apiJson (historyA) !== apiJson (historyB)) report ({ what: 'history', path: target, a: historyA, b: historyB });
        }
        for (const key of keys) {
            if (!key.startsWith ('/')) continue;
            const child = { path: childPath (path, key), depth: depth + 1 };
            if (depth + 1 <= depthLimit) shallow.push (child); else pool.push (child);
        }
    }
    return result;
}

/**
 * Every response of an index as JSON strings, keyed by request: the archive table, files-first listings
 * of every directory, the merged backup-first children of every directory in every archive (keys
 * sorted), and the history of every entry. Meant for small indexes (tests); `diffDumps` compares two.
 */
export async function dumpIndex (reader: IndexReader, limit?: number): Promise<Map<string, string>> {
    const dump = new Map<string, string> ();
    const archives = reader.archives ();
    dump.set ('archives', apiJson (archives));
    const queue = [''];
    for (let path = queue.shift (); path !== undefined; path = queue.shift ()) {
        const node = await reader.filesFirst (path);
        dump.set ('files:' + path, apiJson (node));
        if (!node) continue;
        const keys = Object.keys (node.c ?? {});
        for (let archive = 1; archive < archives.length; archive++) {
            const pages = await allPages (reader, path, archive, limit);
            if (!pages) { dump.set (`page:${path}:${archive}`, 'null'); continue; }
            const sorted = Object.keys (pages.children).sort ().map (key => [key, pages.children[key]]);
            dump.set (`page:${path}:${archive}`, apiJson ({ children: sorted, duplicates: pages.duplicates }));
        }
        for (const key of keys) {
            const target = childPath (path, key) + (key.startsWith ('/') ? '/' : '');
            dump.set ('history:' + target, apiJson (await reader.history (target)));
            if (key.startsWith ('/')) queue.push (childPath (path, key));
        }
    }
    return dump;
}

/** Differences between two dumps of {@link dumpIndex}, at most `max`. */
export function diffDumps (a: Map<string, string>, b: Map<string, string>, max = 20): { key: string; a?: string; b?: string }[] {
    const result: { key: string; a?: string; b?: string }[] = [];
    for (const key of new Set ([...a.keys (), ...b.keys ()])) {
        if (a.get (key) !== b.get (key)) result.push ({ key, a: a.get (key), b: b.get (key) });
        if (result.length >= max) break;
    }
    return result;
}
