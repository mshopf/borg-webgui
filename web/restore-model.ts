// The restore browser's state without the DOM: which tree is shown (all versions, or one backup), the
// pinned backup, the shown folder, loading, and carrying the selection over when the tree changes.
import { parseArchives } from './archives.js';
import { addChildren, createRoot, dropUnresolved, ensureChild, entryPath, fromOptions, openPaths, select, selectedPaths, summarize, toggle, clear, unresolvedCount } from './selection.js';
import { present } from './versions.js';
import type { Entry, FromOption, SelectionSummary } from './selection.js';
import type { Archive } from './archives.js';
import type { RestoreMode } from './route.js';
import type { ArchivePage, TreeNode } from './types.js';

export interface Loader {
    /** The archive table (index 0 is empty) and its revision. */
    archives: () => Promise<{ names: (string | null)[]; revision?: string }>;
    /** A directory with all its children and their histories; null when it does not exist. */
    union: (path: string, revision?: string) => Promise<TreeNode | null>;
    /** One page of a directory in one backup (`cursor`: {@link FIRST_PAGE} or the `next` of the previous page); null when the directory is not in that backup. */
    page: (path: string, archive: number, cursor: string, revision?: string) => Promise<ArchivePage | null>;
}
/** The archive table changed (a prune, a new backup): archive numbers of `revision` name other backups now. */
export class IndexChanged extends Error {
    constructor (readonly revision: string | undefined) { super ('The backups changed meanwhile.'); }
}
/** The cursor of a directory's first page; later cursors are opaque (the `next` of the previous page). */
export const FIRST_PAGE = '0';
/** Pages loaded at most while looking for a selected entry in a large directory of another backup. */
const SEARCH_PAGES = 20;

class Missing extends Error {}

export class RestoreModel {
    mode: RestoreMode = 'all';
    /** Archive index of the pinned backup; in one-backup mode the backup that is shown. */
    pin: number;
    root: Entry = createRoot ();
    /** The folder shown as the table's top ("" for the tree root), and its entry once loaded. */
    path = '';
    base?: Entry;
    /** The shown folder does not exist (in this backup). */
    missing = false;
    /** The backup chosen in the "From" menu (all-versions mode). */
    from?: number;
    /** Selected entries that the last change of backup or mode could not carry over. */
    dropped = 0;
    /** The tree is being rebuilt; the old one stays visible but inert. */
    busy = false;
    error?: string;
    /** Something the user should know about the last rebuild. */
    notice?: string;
    readonly loading = new Set<Entry> ();
    archives: readonly Archive[] = [];
    private positions = new Map<number, number> ();
    private generation = 0;
    private refreshing = false;
    private listener: () => void = () => {};

    /** `revision`: of the archive table `archives` come from; every request names it. */
    constructor (archives: readonly Archive[], private loader: Loader, private revision?: string) {
        this.setArchives (archives, revision);
        this.pin = this.latest ();
    }
    private setArchives (archives: readonly Archive[], revision: string | undefined): void {
        this.archives = archives;
        this.revision = revision;
        this.positions = new Map (archives.map ((archive, position) => [archive.index, position]));
    }
    /** Index of the newest backup. */
    latest (): number { return this.archives.at (-1)?.index ?? 0; }
    onChange (listener: () => void): void { this.listener = listener; }
    private changed (): void { this.listener (); }

    /** 0-based position of an archive on the ruler. */
    position (index: number): number | undefined { return this.positions.get (index); }
    archive (index: number | undefined): Archive | undefined {
        const position = index === undefined ? undefined : this.positions.get (index);
        return position === undefined ? undefined : this.archives[position];
    }
    indexByName (name: string | undefined): number | undefined { return this.archives.find (archive => archive.name === name)?.index; }

    private async load (entry: Entry, root: Entry): Promise<void> {
        const path = entryPath (entry);
        if (this.mode === 'all') {
            const node = await this.loader.union (path, this.revision);
            if (!node) throw new Missing ();
            entry.node = { ...node, c: null };
            addChildren (entry, node.c ?? {});
            return;
        }
        const page = await this.loader.page (path, this.pin, FIRST_PAGE, this.revision);
        if (!page) throw new Missing ();
        addChildren (entry, page.c, page.next);
        if (page.next === null) await this.decorate (entry, root);
    }
    /**
     * A complete directory of one backup gets the histories of its entries, and the entries of other
     * backups as ghosts. Large directories stay without, so they remain fast.
     */
    private async decorate (entry: Entry, root: Entry): Promise<void> {
        // Without histories the directory still works; a changed archive table does not.
        const node = await this.loader.union (entryPath (entry), this.revision).catch ((error: unknown) => {
            if (error instanceof IndexChanged) throw error;
            return null;
        });
        if (!node?.c || !this.live (root)) return;
        entry.ghosts = [];
        for (const [key, child] of Object.entries (node.c)) {
            const present = entry.children?.get (key);
            // An unresolved entry that the complete listing lacks is one of another backup.
            if (present && !present.unresolved) present.node = { ...present.node, a: child.a, t: child.t };
            else entry.ghosts.push ({ key, name: key.replace (/^\//, ''), directory: key.startsWith ('/'), parent: entry, node: child, next: null, selected: undefined, open: false });
        }
    }
    /** The root a running rebuild works on. */
    private building?: Entry;
    private live (root: Entry): boolean { return root === this.root || root === this.building; }

    /** Loads the children of a directory once; reports errors on the model. */
    async ensureLoaded (entry: Entry): Promise<void> {
        if (entry.children || this.loading.has (entry)) return;
        const root = this.root;
        this.loading.add (entry);
        this.changed ();
        try { await this.load (entry, root); }
        catch (error) {
            entry.open = false;
            this.error = error instanceof Missing ? 'This folder is not in this backup.' : this.failure (error);
        } finally {
            this.loading.delete (entry);
            this.changed ();
        }
    }
    async toggleOpen (entry: Entry): Promise<void> {
        entry.open = !entry.open;
        this.changed ();
        if (entry.open) await this.ensureLoaded (entry);
    }
    /** The next page of a large directory (one-backup mode). */
    async loadMore (entry: Entry): Promise<void> {
        if (entry.next === null || this.loading.has (entry)) return;
        const root = this.root;
        this.loading.add (entry);
        this.changed ();
        try {
            await this.more (entry, root);
            if (root === this.root) this.dropped += dropUnresolved (root);
        } catch (error) { this.error = this.failure (error); }
        finally {
            this.loading.delete (entry);
            this.changed ();
        }
    }
    private async more (entry: Entry, root: Entry): Promise<void> {
        if (entry.next === null) return;
        const page = await this.loader.page (entryPath (entry), this.pin, entry.next, this.revision);
        if (!page) throw new Missing ();
        addChildren (entry, page.c, page.next);
        if (page.next === null) await this.decorate (entry, root);
    }
    /**
     * The entry at `path`, loading what is needed on the way; undefined when it does not exist.
     * `unresolved`: a file in a directory too large to search becomes an unresolved entry instead.
     */
    private async locate (root: Entry, path: string, unresolved = false): Promise<Entry | undefined> {
        const parts = path.split ('/');
        const file = path.endsWith ('/') || path === '' ? [] : [parts.pop () ?? ''];
        const keys = [...parts.filter (part => part !== '').map (part => '/' + part), ...file];
        let entry = root;
        for (const key of keys) {
            try {
                if (!entry.children) await this.load (entry, root);
                let child = entry.children?.get (key);
                for (let pages = 0; !child && entry.next !== null && pages < SEARCH_PAGES; pages++) {
                    await this.more (entry, root);
                    child = entry.children?.get (key);
                }
                // A directory in a parent too large to search: loading it tells whether it exists.
                if (!child && entry.next !== null && key.startsWith ('/')) {
                    const guess = ensureChild (entry, key);
                    try {
                        await this.load (guess, root);
                        // The index finds directories of every backup: an empty page may mean it is not in this one.
                        if (!guess.children?.size && guess.next === null && !await this.inBackup (guess)) throw new Missing ();
                    } catch (error) { entry.children?.delete (key); throw error; }
                    guess.unresolved = undefined;
                    child = guess;
                }
                // A file there stays until a page lists it, or the last page does not.
                if (!child && entry.next !== null && unresolved && !key.startsWith ('/')) child = ensureChild (entry, key);
                if (!child) return undefined;
                entry = child;
            } catch (error) {
                if (error instanceof Missing) return undefined;
                throw error;
            }
        }
        return entry;
    }
    /** Whether the pinned backup holds a directory, from its history. */
    private async inBackup (entry: Entry): Promise<boolean> {
        const node = await this.loader.union (entryPath (entry), this.revision);
        return node !== null && present (node.a, this.pin);
    }

    /** Shows another folder of the same tree. */
    async enter (path: string): Promise<void> {
        this.path = path;
        const root = this.root;
        try {
            const base = await this.locate (root, path);
            if (root !== this.root || this.path !== path) return;
            if (base?.directory && !base.children) await this.load (base, root);
            if (root !== this.root || this.path !== path) return;
            this.dropped += dropUnresolved (root);
            this.base = base?.directory ? base : undefined;
            this.missing = !this.base;
        } catch (error) {
            this.error = error instanceof Missing ? undefined : this.failure (error);
            this.base = undefined;
            this.missing = true;
        }
        this.changed ();
    }
    /** The message for a failed load; a changed archive table loads the backups again instead. */
    private failure (error: unknown): string | undefined {
        if (error instanceof IndexChanged) {
            if (error.revision === this.revision) void this.refresh ();
            return undefined;
        }
        return error instanceof Error ? error.message : String (error);
    }
    /**
     * Loads the backups again after the archive table changed and rebuilds the tree for the same backup
     * (by name), keeping the selection and open folders where they still exist.
     */
    private async refresh (): Promise<void> {
        if (this.refreshing) return;
        this.refreshing = true;
        this.busy = true;
        this.changed ();
        try {
            const pinned = this.archive (this.pin)?.name;
            const { names, revision } = await this.loader.archives ();
            this.setArchives (parseArchives (names), revision);
            this.refreshing = false;
            await this.rebuild (this.mode, this.indexByName (pinned) ?? this.latest (), this.path);
            this.notice = 'The backups changed meanwhile and were loaded again.';
        } catch (error) {
            this.busy = false;
            this.error = error instanceof Error ? error.message : String (error);
        } finally {
            this.refreshing = false;
            this.changed ();
        }
    }

    /**
     * Builds the tree for `mode` and the pinned backup, then carries over the shown folder, open folders
     * and the selection where they exist in the new tree.
     */
    async rebuild (mode: RestoreMode, pin: number, path: string = this.path): Promise<void> {
        const generation = ++this.generation;
        const previous = this.root;
        // As chosen: a directory selected only because all its children are in this tree is not carried over whole.
        const selected = selectedPaths (previous, true), open = openPaths (previous);
        this.mode = mode; this.pin = pin; this.path = path;
        this.busy = true; this.error = undefined; this.from = undefined; this.notice = undefined;
        this.changed ();
        const root = this.building = createRoot ();
        const current = () => generation === this.generation;
        try {
            const base = await this.locate (root, path);
            if (!current ()) return;
            if (base?.directory && !base.children) await this.load (base, root);
            for (const folder of open) {
                if (!current ()) return;
                const entry = await this.locate (root, folder);
                if (entry?.directory) { entry.open = true; if (!entry.children) await this.load (entry, root).catch (() => { entry.open = false; }); }
            }
            let dropped = 0;
            for (const item of selected) {
                if (!current ()) return;
                const entry = await this.locate (root, item, true);
                if (entry) select (entry, true); else dropped++;
            }
            if (!current ()) return;
            // Later searches may have loaded the last page of a directory without an unresolved entry.
            dropped += dropUnresolved (root);
            this.root = root;
            this.base = base?.directory ? base : undefined;
            this.missing = !this.base;
            this.dropped = dropped;
        } catch (error) {
            if (!current ()) return;
            if (error instanceof IndexChanged) {
                // The tree shown stays until the backups are loaded again.
                if (error.revision === this.revision) { void this.refresh (); return; }
            }
            this.root = root;
            this.base = undefined;
            this.missing = true;
            this.error = this.failure (error);
        } finally {
            if (current () && !this.refreshing) {
                this.building = undefined;
                this.busy = false;
                this.changed ();
            }
        }
    }
    /** Pins another backup: in one-backup mode that shows it; in all-versions mode only marks it. */
    async setPin (pin: number): Promise<void> {
        if (pin === this.pin && !this.busy) return;
        if (this.mode === 'one') { await this.rebuild ('one', pin); return; }
        this.pin = pin;
        this.changed ();
    }

    toggle (entry: Entry): void {
        toggle (entry);
        this.from = undefined;
        this.dropped = 0;
        this.notice = undefined;
        this.changed ();
    }
    clearSelection (): void {
        clear (this.root);
        this.from = undefined;
        this.dropped = 0;
        this.changed ();
    }
    chooseFrom (id: number | undefined): void {
        this.from = id;
        this.changed ();
    }
    summary (): SelectionSummary { return summarize (this.root, this.mode === 'all', this.restoreArchive (), this.latest ()); }
    /** The backups the selection can be restored from (all-versions mode). */
    options (summary: SelectionSummary = this.summary ()): FromOption[] {
        return summary.archives ? fromOptions (summary.archives) : [];
    }
    /** The archive a restore would use now. */
    restoreArchive (): number | undefined { return this.mode === 'one' ? this.pin : this.from; }
    selectedPaths (): string[] { return selectedPaths (this.root); }
    /** Selected entries not checked in this backup yet (beyond the pages searched in a large directory). */
    unresolved (): number { return unresolvedCount (this.root); }
}
