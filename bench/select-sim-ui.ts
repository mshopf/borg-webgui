/**
 * The restore UI's selection logic for tools: the compiled browser modules `public/app/selection.js`
 * and `public/app/versions.js` (built from `web/` by `npm run build`), loaded as they are, not ported.
 * `UiTree` replays what the restore page does with server responses: all-versions mode loads a
 * directory's union listing (`browseFiles`), one-backup mode adds backup-first pages.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { restorePatterns } from '../restore-patterns';
import type { ArchivePage, IndexReader, PublicNode } from '../index/types';

// Shapes of web/selection.ts and web/versions.ts (the modules are loaded at run time and checked).
export interface UiNode { s?: number; t?: number; l?: string; C?: number; S?: number; a?: number[]; c?: Record<string, UiNode> | null }
export interface UiEntry {
    key: string;
    name: string;
    directory: boolean;
    parent?: UiEntry;
    node: UiNode;
    children?: Map<string, UiEntry>;
    next: number | null;
    selected: boolean | undefined;
    inferred?: boolean;
    unresolved?: boolean;
    open: boolean;
}
export interface SelectionSummary { archives: readonly number[] | null; count: number; size: number; sizeKnown: boolean }
export interface FromOption { id: number; count: number; last: number }
export interface SelectionModule {
    createRoot (node?: UiNode): UiEntry;
    addChildren (entry: UiEntry, children: Record<string, UiNode>, next?: number | null): void;
    ensureChild (entry: UiEntry, key: string): UiEntry;
    entryPath (entry: UiEntry): string;
    find (root: UiEntry, path: string): UiEntry | undefined;
    select (entry: UiEntry, on: boolean): void;
    clear (root: UiEntry): void;
    mergeArchives (archives: readonly number[] | null, other: readonly number[] | null): readonly number[] | null;
    summarize (root: UiEntry, history: boolean, archive?: number, latest?: number): SelectionSummary;
    selectedPaths (root: UiEntry, chosen?: boolean): string[];
    fromOptions (archives: readonly number[]): FromOption[];
}
export interface VersionsModule {
    present (history: readonly number[] | undefined, index: number): boolean;
    versions (history: readonly number[] | undefined): number;
    inLatestVersion (history: readonly number[] | undefined, index: number): boolean;
}
export interface UiModules { selection: SelectionModule; versions: VersionsModule; directory: string }

const SELECTION_FUNCTIONS = ['createRoot', 'addChildren', 'ensureChild', 'entryPath', 'find', 'select', 'clear', 'mergeArchives', 'summarize', 'selectedPaths', 'fromOptions'];
const VERSIONS_FUNCTIONS = ['present', 'versions', 'inLatestVersion'];

/** `public/app` of this checkout (`dist/bench/…` → `public/app`). */
export function uiDirectory (): string { return path.resolve (__dirname, '../../public/app'); }

async function loadModule (directory: string, name: string, functions: string[]): Promise<unknown> {
    const file = path.join (directory, name + '.js');
    if (!fs.existsSync (file)) throw Error (file + ' is missing; run npm run build');
    const module = await import (pathToFileURL (file).href) as Record<string, unknown>;
    for (const fn of functions) if (typeof module[fn] !== 'function') throw Error (file + ' does not export ' + fn);
    return module;
}

let cached: Promise<UiModules> | undefined;
/** Loads the compiled UI modules once. */
export function loadUi (directory = uiDirectory ()): Promise<UiModules> {
    cached ??= (async () => ({
        selection: await loadModule (directory, 'selection', SELECTION_FUNCTIONS) as SelectionModule,
        versions: await loadModule (directory, 'versions', VERSIONS_FUNCTIONS) as VersionsModule,
        directory
    })) ();
    return cached;
}

/** Path of a directory key (`/name`) or file key below `parent` (UI form: directories end with `/`). */
export function childPath (parent: string, key: string): string {
    return key.startsWith ('/') ? parent + key.slice (1) + '/' : parent + key;
}
/** Number of path components (`a/b/` → 2, `a/b/c` → 3, root → 0). */
export function pathDepth (path: string): number {
    return path.split ('/').filter (part => part !== '').length;
}
/** Parent directory of a UI path (`a/b/c` → `a/b/`, `a/b/` → `a/`, `a` → ``). */
export function parentPath (path: string): string {
    const trimmed = path.endsWith ('/') ? path.slice (0, -1) : path;
    const slash = trimmed.lastIndexOf ('/');
    return slash < 0 ? '' : trimmed.slice (0, slash + 1);
}

/** A browsed tree as the restore page holds it, driven by responses of any reader. */
export class UiTree {
    root: UiEntry;
    constructor (readonly ui: UiModules) { this.root = ui.selection.createRoot (); }

    /** All-versions mode: a directory's union listing. */
    loadUnion (entry: UiEntry, node: PublicNode): void {
        entry.node = { ...node, c: null };
        this.ui.selection.addChildren (entry, node.c ?? {});
    }
    /** One-backup mode: one page (the cursor itself does not matter to the selection rules, only whether there is one). */
    addPage (entry: UiEntry, page: ArchivePage): void {
        this.ui.selection.addChildren (entry, page.c, page.next === null ? null : 1);
    }
    find (path: string): UiEntry | undefined { return path === '' ? this.root : this.ui.selection.find (this.root, path); }
    /** The entry for `path`, created as an unresolved stub if its directory has not listed it (deep links). */
    ensure (path: string): UiEntry {
        let entry = this.root;
        const parts = path.split ('/');
        const file = path.endsWith ('/') || path === '' ? undefined : parts.pop ();
        for (const part of parts) if (part !== '') entry = this.ui.selection.ensureChild (entry, '/' + part);
        return file === undefined ? entry : this.ui.selection.ensureChild (entry, file);
    }
    select (path: string, on = true): boolean {
        const entry = this.find (path);
        if (!entry) return false;
        this.ui.selection.select (entry, on);
        return true;
    }
    clear (): void { this.ui.selection.clear (this.root); }
    summary (history: boolean, archive?: number, latest?: number): SelectionSummary {
        return this.ui.selection.summarize (this.root, history, archive, latest);
    }
    options (summary: SelectionSummary): FromOption[] { return summary.archives ? this.ui.selection.fromOptions (summary.archives) : []; }
    selectedPaths (): string[] { return this.ui.selection.selectedPaths (this.root); }
}

/** What `index-cli select` reports for a selection (plan §5, §7.2). */
export interface SelectionResult {
    /** Requested paths not in the index. */
    missing: string[];
    /** Archives that contain every selected entry; negative where a version starts. */
    archives: number[];
    /** The "From" options of the restore page: runs of archives with the same versions. */
    options: (FromOption & { from: string | null; to: string | null })[];
    /** The UI's estimates: entries (directories count everything they ever held) and size. */
    count: number;
    size: number;
    sizeKnown: boolean;
    /** With an archive: whether the selection can be restored from it. */
    restorable?: boolean;
    selected: string[];
    /** Borg patterns as the restore job writes them (`restore-patterns.ts`). */
    patterns: string;
    /** Listings loaded to resolve the paths. */
    listings: number;
}

/**
 * Selects `paths` (directories end with `/`; a path without `/` that names a directory is taken as the
 * directory) in the all-versions tree as the restore page does and summarizes the selection.
 * `archive`: the backup a restore would use (the "From" choice), for `sizeKnown` and `restorable`.
 */
export async function selectPaths (ui: UiModules, reader: IndexReader, paths: readonly string[], archive?: number): Promise<SelectionResult> {
    const names = reader.archives ();
    const latest = names.length - 1;
    if (archive !== undefined && (!Number.isInteger (archive) || archive < 1 || archive > latest)) throw Error ('archive ' + String (archive) + ' is not in the index (1…' + String (latest) + ')');
    const tree = new UiTree (ui);
    let listings = 0;
    const load = async (entry: UiEntry): Promise<boolean> => {
        if (entry.children) return true;
        const node = await reader.filesFirst (ui.selection.entryPath (entry));
        listings++;
        if (!node) return false;
        tree.loadUnion (entry, node);
        return true;
    };
    const missing: string[] = [];
    for (const raw of paths) {
        const wanted = raw.replace (/^\/+/, '');
        if (wanted === '') { missing.push (raw); continue; }
        const parts = wanted.split ('/');
        const last = wanted.endsWith ('/') ? undefined : parts.pop ();
        let entry: UiEntry | undefined = tree.root;
        for (const part of parts) {
            if (part === '' || !entry) continue;
            if (!await load (entry)) { entry = undefined; break; }
            entry = entry.children?.get ('/' + part);
        }
        if (entry && last !== undefined) {
            if (!await load (entry)) entry = undefined;
            else entry = entry.children?.get (last) ?? entry.children?.get ('/' + last);
        }
        if (!entry || entry === tree.root) { missing.push (raw); continue; }
        ui.selection.select (entry, true);
    }
    const summary = tree.summary (true, archive, latest);
    const archives = [...summary.archives ?? []];
    const selected = tree.selectedPaths ();
    const name = (index: number) => names[index] ?? null;
    return {
        missing, archives,
        options: tree.options (summary).map (option => ({ ...option, from: name (option.id), to: name (option.last) })),
        count: summary.count, size: summary.size, sizeKnown: summary.sizeKnown,
        ...archive === undefined ? {} : { restorable: selected.length > 0 && archives.some (value => Math.abs (value) === archive) },
        selected, patterns: restorePatterns (selected).patterns, listings
    };
}
