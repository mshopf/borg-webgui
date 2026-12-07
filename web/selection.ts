// The browsed tree and its tri-state selection. The rules are those of the original restore page:
// a selected directory restores all of it, including children not loaded yet; a directory becomes
// selected when all its children are, but only once its last page is loaded. Such a directory is only
// selected in this tree: another backup may hold more entries, so the selection carried over to another
// tree keeps the entries chosen in it.
import { inLatestVersion } from './versions.js';
import type { TreeNode } from './types.js';

/** true: selected; false: partly selected (some descendants); undefined: not selected. */
export type Selected = boolean | undefined;

export interface Entry {
    /** Name as the tree keys it: directories start with "/". Empty for the root. */
    key: string;
    name: string;
    directory: boolean;
    parent?: Entry;
    node: TreeNode;
    /** Loaded children; undefined until the directory is loaded. */
    children?: Map<string, Entry>;
    /** Opaque cursor of the next page in one-backup mode; null when every child is loaded. */
    next: string | null;
    selected: Selected;
    /** Selected because all its children are (in this tree), not chosen itself. */
    inferred?: boolean;
    /** Not listed by the loaded pages of its directory yet: it may not be in this backup. */
    unresolved?: boolean;
    open: boolean;
    /** Entries of other backups shown beside the children in one-backup mode; never selectable. */
    ghosts?: Entry[];
}

export function createRoot (node: TreeNode = { c: null }): Entry {
    // The root is always "partly selected", so the restore list is built from its children.
    return { key: '', name: '', directory: true, node, next: null, selected: false, open: true };
}
function createEntry (key: string, node: TreeNode, parent: Entry): Entry {
    const directory = key.startsWith ('/');
    return { key, name: directory ? key.slice (1) : key, directory, parent, node, next: null,
        // Children of a selected directory are selected as well.
        selected: parent.selected === true ? true : undefined, open: false };
}
/** Adds a page of children; entries already present keep their state and loaded children. */
export function addChildren (entry: Entry, children: Record<string, TreeNode>, next: string | null = null): void {
    entry.children ??= new Map ();
    for (const [key, node] of Object.entries (children)) {
        const existing = entry.children.get (key);
        if (existing) { existing.node = { ...node, c: existing.node.c ?? node.c }; existing.unresolved = undefined; }
        else entry.children.set (key, createEntry (key, node, entry));
    }
    entry.next = next;
}
/** A child of a partly loaded directory, known before the page that lists it is loaded (deep links in one-backup mode). */
export function ensureChild (entry: Entry, key: string): Entry {
    entry.children ??= new Map ();
    let child = entry.children.get (key);
    if (!child) {
        child = { ...createEntry (key, key.startsWith ('/') ? { c: null } : {}, entry), unresolved: true };
        entry.children.set (key, child);
    }
    return child;
}
/**
 * Removes unresolved entries of directories whose last page is loaded now without them; returns how
 * many of them were selected.
 */
export function dropUnresolved (root: Entry): number {
    let dropped = 0;
    const visit = (entry: Entry) => {
        let removed = false;
        for (const [key, child] of entry.children ?? []) {
            if (child.unresolved && entry.next === null) {
                entry.children?.delete (key);
                removed = true;
                if (child.selected === true) dropped++;
            } else if (child.directory) visit (child);
        }
        if (removed && entry.parent && entry.selected === false) {
            entry.selected = entry.children?.size ? parentState (entry) : undefined;
            entry.inferred = entry.selected === true;
            propagateUp (entry);
        }
    };
    visit (root);
    return dropped;
}
/** Selected entries whose presence in this backup is not known yet. */
export function unresolvedCount (root: Entry): number {
    let count = 0;
    const visit = (entry: Entry) => {
        for (const child of entry.children?.values () ?? []) {
            if (child.unresolved && child.selected === true) count++;
            else if (child.selected !== undefined) visit (child);
        }
    };
    visit (root);
    return count;
}
export function byName (a: Entry, b: Entry): number { return a.name.localeCompare (b.name); }
export function sortedChildren (entry: Entry): Entry[] { return [...entry.children?.values () ?? []].sort (byName); }

/** Path below the tree root: "srv/projects/" for a directory, "srv/notes.md" for a file. */
export function entryPath (entry: Entry): string {
    let path = '';
    for (let item: Entry | undefined = entry; item?.parent; item = item.parent) path = item.name + (item.directory ? '/' : '') + path;
    return path;
}
/** The entry at `path` among loaded entries, if any. */
export function find (root: Entry, path: string): Entry | undefined {
    let entry: Entry | undefined = root;
    const parts = path.split ('/');
    const file = path.endsWith ('/') ? undefined : parts.pop ();
    for (const part of parts) {
        if (!part) continue;
        entry = entry?.children?.get ('/' + part);
    }
    return file === undefined ? entry : entry?.children?.get (file);
}

function parentState (parent: Entry): Selected {
    let selected = 0, count = 0;
    for (const child of parent.children?.values () ?? []) {
        count++;
        if (child.selected === false) return false;
        if (child.selected === true) selected++;
    }
    if (selected === count && parent.next === null) return true;
    return selected === 0 ? undefined : false;
}
/** Recomputes the ancestors of `entry` from their children. */
export function propagateUp (entry: Entry): void {
    for (let parent = entry.parent; parent?.parent; parent = parent.parent) {
        parent.selected = parentState (parent);
        parent.inferred = parent.selected === true;
    }
}
/** Sets `selected` on an entry and every loaded descendant; a partial state is never pushed down. */
export function propagateDown (entry: Entry, selected: Selected): void {
    if (selected === false) return;
    entry.selected = selected;
    entry.inferred = false;
    for (const child of entry.children?.values () ?? []) propagateDown (child, selected);
}
/** A click on the checkbox: unselected becomes selected, anything else unselected. */
export function toggle (entry: Entry): void {
    select (entry, entry.selected === undefined);
}
export function select (entry: Entry, on: boolean): void {
    const selected = on ? true : undefined;
    propagateDown (entry, selected);
    entry.selected = selected;
    propagateUp (entry);
}
export function clear (root: Entry): void {
    for (const child of root.children?.values () ?? []) propagateDown (child, undefined);
}

/**
 * Intersection of two archive histories. Where either side starts a new version, the result does too.
 * null stands for "no restriction yet".
 */
export function mergeArchives (archives: readonly number[] | null, other: readonly number[] | null): readonly number[] | null {
    if (archives === null) return other;
    if (other === null || other.length === 0) return other ?? archives;
    const merged: number[] = [];
    let j = 0;
    for (const value of other) {
        while (j < archives.length && Math.abs (archives[j] ?? 0) < Math.abs (value)) j++;
        const current = archives[j];
        if (current === value) { merged.push (value); j++; }
        else if (current === -value) { merged.push (-Math.abs (value)); j++; }
    }
    return merged;
}

export interface SelectionSummary {
    /** Archives that contain every selected entry, with version starts negative (all-versions mode only). */
    archives: readonly number[] | null;
    /** Upper bounds: directories count all entries and the size they ever had. */
    count: number;
    size: number;
    /** False when the backup restored from has older versions of selected entries: the index keeps only the newest size. */
    sizeKnown: boolean;
}
/**
 * What a restore of the current selection covers. `history`: the entries carry archive histories.
 * `archive`: the backup it would use, and `latest` the newest backup; without `archive` sizes count as known.
 */
export function summarize (root: Entry, history: boolean, archive?: number, latest?: number): SelectionSummary {
    let sizeKnown = true;
    // A directory's history marks every change below it, so its newest version has its newest sizes too.
    const newest = (entry: Entry): boolean => {
        if (archive === undefined) return true;
        if (entry.unresolved) return false;
        const own = entry.node.a;
        return own?.length ? inLatestVersion (own, archive) : archive === latest;
    };
    const visit = (entry: Entry, archives: readonly number[] | null): [readonly number[] | null, number, number] => {
        if (entry.selected === true) {
            if (!newest (entry)) sizeKnown = false;
            const own = entry.node.a?.length ? entry.node.a : null;
            return [history ? mergeArchives (archives, own) : null, entry.node.C !== undefined ? entry.node.C + 1 : 1, entry.node.S ?? entry.node.s ?? 0];
        }
        if (entry.selected === undefined) return [archives, 0, 0];
        let count = entry === root ? 0 : 1, size = 0;
        for (const child of entry.children?.values () ?? []) {
            const [childArchives, childCount, childSize] = visit (child, archives);
            archives = mergeArchives (archives, childArchives);
            count += childCount;
            size += childSize;
        }
        return [archives, count, size];
    };
    const [archives, count, size] = visit (root, null);
    return { archives, count, size, sizeKnown };
}

/**
 * Paths to restore: fully selected directories (ending with "/") and files, sorted. `chosen`: the
 * selection as chosen, for another tree: directories selected only because all their children are
 * list those children instead.
 */
export function selectedPaths (root: Entry, chosen = false): string[] {
    const paths: string[] = [];
    const visit = (entry: Entry, path: string) => {
        if (entry.selected === true && !(chosen && entry.inferred)) { paths.push (path); return; }
        if (entry.selected === undefined) return;
        for (const child of entry.children?.values () ?? []) visit (child, path + child.name + (child.directory ? '/' : ''));
    };
    visit (root, '');
    return paths.sort ();
}
/** Open directories among the loaded ones (also below the shown folder's ancestors), parents first. */
export function openPaths (root: Entry): string[] {
    const paths: string[] = [];
    const visit = (entry: Entry) => {
        for (const child of entry.children?.values () ?? []) {
            if (!child.directory || !child.children) continue;
            if (child.open) paths.push (entryPath (child));
            visit (child);
        }
    };
    visit (root);
    return paths;
}

/** A backup the selection can be restored from: `id` and the following `count - 1` archives hold the same versions. */
export interface FromOption { id: number; count: number; last: number }
/** One option per run of consecutive archives without a version change, oldest first. */
export function fromOptions (archives: readonly number[]): FromOption[] {
    const options: FromOption[] = [];
    let current: FromOption | undefined;
    for (const value of archives) {
        if (current && value === current.last + 1) { current.last = value; current.count++; continue; }
        // A first positive "1" continues from the empty archive 0, as on the original page.
        if (!current && value === 1) { current = { id: 1, count: 1, last: 1 }; continue; }
        if (current) options.push (current);
        current = { id: Math.abs (value), count: 1, last: Math.abs (value) };
    }
    if (current) options.push (current);
    return options;
}
