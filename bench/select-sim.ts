/**
 * Selection test tool (VALIDATE_SQLITE_FOR_INDEX.md §7): simulates what users do in the restore page
 * (workflows W1–W6, seeded) and records for every step the latency per reader, the response size and
 * the archives the selection involves, computed by the restore page's own modules (`public/app`).
 * With several readers every step is sent to each of them in a fixed order and the responses and
 * derived selections are compared (parity); with `--truth` the responses are checked against the mock
 * generator's ground truth. See bench/README.md.
 */
import fs from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { apiJson, seededRandom } from '../index/compare';
import { processIo } from '../index/metrics';
import { restorePatterns } from '../restore-patterns';
import type { ArchivePage, PublicNode } from '../index/types';
import { distribution, round, type Distribution } from './report-stats';
import { childPath, loadUi, parentPath, pathDepth, UiTree, type SelectionSummary, type UiEntry, type UiModules } from './select-sim-ui';
import { HttpTarget, ReaderTarget, RevisionChanged, evict, evictMethod, widestDirectories, type EvictMethod, type Target, type Timed } from './select-sim-target';
import { Truth, patternMatcher, type TruthIssue, type TruthTally, type TruthView } from './select-sim-truth';

export const WORKFLOWS = ['W1', 'W2', 'W3', 'W4', 'W5', 'W6'] as const;
export type Workflow = typeof WORKFLOWS[number];
export type StepType = 'ff' | 'page' | 'decorate' | 'select' | 'partial' | 'plan' | 'exact';

/** The selection a step leaves, as the restore page shows it. */
export interface StepSelection {
    /** Archives that contain the whole selection (all-versions mode; negative = version start). */
    archives: number[] | null;
    /** "From" options: `[first archive, number of archives]`, oldest first. */
    options: [number, number][];
    count: number;
    size: number;
    sizeKnown: boolean;
    /** The archive the size estimate refers to: the oldest option (all-versions) or the shown backup. */
    from?: number;
}
/** One line of the JSONL output (plan §7.3). */
export interface StepRecord {
    w: Workflow;
    run: number;
    step: number;
    type: StepType;
    path: string;
    depth: number;
    archive?: number;
    page?: number;
    children?: number;
    bytes?: number;
    /** Latency per reader label (ms); for `select`/`plan` the time of the UI computation. */
    ms: Record<string, number>;
    /** Time the call held the event loop before yielding, per reader (in-process). */
    sync?: Record<string, number>;
    sel?: StepSelection;
    /** false: the readers disagreed (see the summary's `differences`). */
    parity?: boolean;
    /** `[checked, mismatches]` against the truth. */
    truth?: [number, number];
    /** W6: exact entries and latest sizes at the chosen archive (first SQLite reader), and whether the walk finished. */
    exact?: { count: number; size: number; complete: boolean };
    /** W2: how the deleted file was chosen. */
    pick?: string;
    concurrency?: number;
    /** Epoch ms when the step started. */
    t: number;
    error?: string;
}

export interface Difference { w: Workflow; run: number; step: number; what: string; path: string; labels: [string, string]; a?: string; b?: string }

export interface SimOptions {
    workflows: readonly Workflow[];
    /** Runs per workflow (W5: a tenth, at least 1). */
    runs: number;
    seed: number;
    cold: boolean;
    concurrency: number;
    truth?: Truth;
    /** W5 directories (UI paths); discovered when absent. */
    wide?: string[];
    /** Repeat the workflows until this returns true (loop mode, e.g. during index writes). */
    until?: () => boolean;
    /** Loop mode: pause between runs (ms), so the queries load a writer like a user, not a stress test. */
    pauseMs?: number;
    /** Each step record. */
    record?: (record: StepRecord) => void;
    /** Pages loaded at most per directory larger than `bigDirectory` entries in W4 (default 3 and 5000). */
    w4Pages?: number;
    bigDirectory?: number;
    /** Entries walked at most for W6 exact counts (default 20 000). */
    exactBudget?: number;
}

export interface WorkflowSummary {
    runs: number;
    steps: number;
    errors: number;
    /** Latency per reader and step type. */
    latency: Record<string, Partial<Record<StepType, Distribution>>>;
    /** Event-loop delay over the workflow (ms), as monitorEventLoopDelay sees it. */
    eventLoop: { p50: number; p99: number; max: number };
    parityDifferences: number;
    truth: { checked: number; mismatches: number };
}
export interface SimSummary {
    readers: { label: string; format?: string; schema?: string; file?: string }[];
    evict: EvictMethod | 'warm';
    concurrency: number;
    workflows: Partial<Record<Workflow, WorkflowSummary>>;
    parity: { compared: number; differences: number };
    truth: { checked: number; mismatches: number; bound: boolean };
    differences: Difference[];
    truthIssues: (TruthIssue & { w: Workflow; run: number; reader: string })[];
    errors: string[];
    wide?: string[];
    /** This process: peak RSS and storage/total bytes read (`/proc/self/io`). */
    process: { maxRssKiB: number; readBytes: number | null; readChars: number | null; cpuUserMs: number; cpuSystemMs: number };
    ms: number;
}

/** UI path → listing path of a directory (`a/b/` → `a/b`). */
function listingPath (path: string): string { return path.endsWith ('/') ? path.slice (0, -1) : path; }
function truncate (value: unknown): string {
    const text = typeof value === 'string' ? value : apiJson (value);
    return text.length > 400 ? text.slice (0, 400) + '…' : text;
}
/** Index of a weighted random choice; `weights` must not be empty. */
function weighted (random: () => number, weights: readonly number[]): number {
    const total = weights.reduce ((sum, weight) => sum + weight, 0);
    let target = random () * total;
    for (let i = 0; i < weights.length; i++) {
        target -= weights[i] ?? 0;
        if (target < 0) return i;
    }
    return weights.length - 1;
}
function int (random: () => number, from: number, to: number): number { return from + Math.floor (random () * (to - from + 1)); }
function sample<T> (random: () => number, items: readonly T[], count: number): T[] {
    const pool = [...items];
    const result: T[] = [];
    while (result.length < count && pool.length) result.push (...pool.splice (Math.floor (random () * pool.length), 1));
    return result;
}
function childDirectories (node: PublicNode | null | undefined): [string, PublicNode][] {
    return Object.entries (node?.c ?? {}).filter (([key]) => key.startsWith ('/'));
}
function byCount (entries: [string, PublicNode][]): number[] { return entries.map (([, node]) => (node.C ?? 0) + 1); }
function selection (summary: SelectionSummary, options: { id: number; count: number }[], from: number | undefined, sizeKnown: boolean): StepSelection {
    return { archives: summary.archives === null ? null : [...summary.archives], options: options.map (option => [option.id, option.count]),
        count: summary.count, size: summary.size, sizeKnown, ...from === undefined ? {} : { from } };
}

/**
 * Lets the event loop run between steps, as it does between the requests of a server. The SQLite reader
 * answers with settled promises, so without this a whole workflow would run as one macrotask and the
 * event-loop delay histogram would never see a timer fire.
 */
function yieldLoop (): Promise<void> { return new Promise (resolve => { setImmediate (resolve); }); }

/** A reader with its own copy of the restore page's tree. */
interface Lane { target: Target; tree: UiTree; view: TruthView | null }

/** The selection a W1–W3 run ends with, for W6. */
interface FinalSelection { paths: string[] }

class Simulation {
    readonly differences: Difference[] = [];
    readonly truthIssues: SimSummary['truthIssues'] = [];
    readonly errors: string[] = [];
    readonly finals = new Map<string, FinalSelection> ();
    compared = 0;
    truthChecked = 0;
    truthMismatches = 0;
    private wide: string[] | undefined;
    constructor (readonly ui: UiModules, readonly targets: Target[], readonly options: SimOptions) { this.wide = options.wide; }

    lanes (): Lane[] {
        return this.targets.map (target => ({ target, tree: new UiTree (this.ui), view: this.options.truth?.bind (target.archives ()) ?? null }));
    }
    difference (difference: Difference): void { if (this.differences.length < 200) this.differences.push (difference); }

    async wideDirectories (): Promise<string[]> {
        if (this.wide) return this.wide;
        const sqlite = this.targets.find (target => target.sqlite !== undefined)?.sqlite;
        if (sqlite) this.wide = widestDirectories (sqlite, 5).map (entry => entry.path);
        else this.wide = await this.searchWide ();
        return this.wide;
    }
    /** Without an SQLite file: a best-first search by `C`, keeping the directories with most children seen. */
    private async searchWide (): Promise<string[]> {
        const target = this.targets[0];
        if (!target) return [];
        const queue: [string, number][] = [['', Infinity]];
        const seen: [string, number][] = [];
        for (let visits = 0; queue.length && visits < 200; visits++) {
            queue.sort ((a, b) => b[1] - a[1]);
            const [path] = queue.shift () ?? [''];
            const node = (await target.filesFirst (path)).value;
            if (!node?.c) continue;
            seen.push ([path, Object.keys (node.c).length]);
            for (const [key, child] of childDirectories (node)) queue.push ([childPath (path, key), child.C ?? 0]);
        }
        return seen.sort ((a, b) => b[1] - a[1]).slice (0, 5).map (([path]) => path);
    }

    /**
     * Entries a restore of `paths` at `archive` extracts (the selected entries present there, everything
     * below selected directories, and their parent directories) and the sum of their latest sizes, by
     * walking backup-first pages; stops after `exactBudget` entries.
     */
    async exactAt (target: Target, paths: string[], archive: number): Promise<{ count: number; size: number; complete: boolean }> {
        let count = 0, size = 0, budget = this.options.exactBudget ?? 20000;
        const all = async (directory: string): Promise<Record<string, PublicNode> | null> => {
            const children = Object.create (null) as Record<string, PublicNode>;
            let cursor: string | null = null;
            do {
                const page: ArchivePage | null = (await target.page (directory, archive, cursor)).value;
                if (!page) return null;
                Object.assign (children, page.c);
                cursor = page.next;
            } while (cursor !== null);
            return children;
        };
        const walk = async (directory: string): Promise<boolean> => {
            for (const [key, node] of Object.entries (await all (directory) ?? {})) {
                count++;
                if (--budget <= 0) return false;
                if (key.startsWith ('/')) { if (!await walk (childPath (directory, key))) return false; }
                else size += node.s ?? 0;
            }
            return true;
        };
        const byParent = new Map<string, string[]> ();
        for (const path of paths) byParent.set (parentPath (path), [...byParent.get (parentPath (path)) ?? [], path]);
        const ancestors = new Set<string> ();
        for (const [directory, selected] of byParent) {
            const children = await all (directory);
            if (!children) continue;
            for (const path of selected) {
                const name = listingPath (path).split ('/').pop () ?? '';
                const key = path.endsWith ('/') ? '/' + name : name;
                const node = Object.hasOwn (children, key) ? children[key] : undefined;
                if (!node) continue;
                for (let parent = directory; parent !== ''; parent = parentPath (parent)) ancestors.add (parent);
                count++;
                if (!path.endsWith ('/')) size += node.s ?? 0;
                else if (!await walk (path)) return { count: count + ancestors.size, size, complete: false };
            }
        }
        return { count: count + ancestors.size, size, complete: true };
    }
    wideList (): string[] | undefined { return this.wide; }
}

/** One workflow run against all readers. */
class Run {
    private step = 0;
    readonly lanes: Lane[];
    readonly latest: number;
    constructor (readonly sim: Simulation, readonly w: Workflow, readonly run: number, readonly random: () => number, private quiet = false) {
        this.lanes = sim.lanes ();
        this.latest = (this.lanes[0]?.target.archives ().length ?? 1) - 1;
        if (!quiet && this.lanes.length > 1) {
            const first = apiJson (this.lanes[0]?.target.archives ());
            for (const lane of this.lanes.slice (1)) {
                const other = apiJson (lane.target.archives ());
                if (other !== first) sim.difference ({ w, run, step: 0, what: 'archives', path: '', labels: [this.label (0), lane.target.label], a: truncate (first), b: truncate (other) });
            }
        }
    }
    label (i: number): string { return this.lanes[i]?.target.label ?? '?'; }
    primary (): Lane {
        const lane = this.lanes[0];
        if (!lane) throw Error ('no reader');
        return lane;
    }

    private emit (record: Omit<StepRecord, 'w' | 'run' | 'step'>): void {
        if (this.quiet) return;
        const full: StepRecord = { w: this.w, run: this.run, step: ++this.step, ...record };
        if (this.sim.options.concurrency > 1) full.concurrency = this.sim.options.concurrency;
        this.sim.options.record?.(full);
    }
    private tally (lane: Lane, tally: TruthTally): [number, number] | undefined {
        if (!lane.view || tally.checked === 0) return undefined;
        this.sim.truthChecked += tally.checked;
        this.sim.truthMismatches += tally.issues.length;
        if (!this.quiet) for (const issue of tally.issues) if (this.sim.truthIssues.length < 200) this.sim.truthIssues.push ({ ...issue, w: this.w, run: this.run, reader: lane.target.label });
        return [tally.checked, tally.issues.length];
    }
    private compare (what: string, path: string, values: unknown[]): boolean {
        if (values.length < 2 || this.quiet) return true;
        this.sim.compared++;
        const first = apiJson (values[0]);
        let equal = true;
        values.slice (1).forEach ((value, i) => {
            const other = apiJson (value);
            if (other === first) return;
            equal = false;
            this.sim.difference ({ w: this.w, run: this.run, step: this.step + 1, what, path, labels: [this.label (0), this.label (i + 1)], a: truncate (first), b: truncate (other) });
        });
        return equal;
    }
    private timings (results: Timed<unknown>[]): { ms: Record<string, number>; sync?: Record<string, number> } {
        const ms: Record<string, number> = {}, sync: Record<string, number> = {};
        let hasSync = false;
        results.forEach ((result, i) => {
            ms[this.label (i)] = round (result.ms, 3);
            if (result.syncMs !== null) { sync[this.label (i)] = round (result.syncMs, 3); hasSync = true; }
        });
        return hasSync ? { ms, sync } : { ms };
    }

    /** Files-first listing of a directory on every reader; loads it into each tree unless `decorate`. */
    async filesFirst (path: string, type: 'ff' | 'decorate' = 'ff'): Promise<PublicNode | null> {
        const t = Date.now ();
        const results: Timed<PublicNode | null>[] = [];
        for (const lane of this.lanes) { results.push (await lane.target.filesFirst (path)); await yieldLoop (); }
        const parity = this.compare (type, path, results.map (result => result.value));
        let truth: [number, number] | undefined;
        this.lanes.forEach ((lane, i) => {
            const value = results[i]?.value;
            if (!value) return;
            if (type === 'ff') lane.tree.loadUnion (lane.tree.find (path) ?? lane.tree.ensure (path), value);
            if (lane.view) {
                const tally: TruthTally = { checked: 0, issues: [] };
                lane.view.checkListing (listingPath (path), value.c ?? {}, tally);
                const counted = this.tally (lane, tally);
                if (counted && (!truth || counted[1] > truth[1])) truth = counted;
            }
        });
        const value = results[0]?.value ?? null;
        this.emit ({ type, path, depth: pathDepth (path), children: value?.c ? Object.keys (value.c).length : 0, bytes: results[0]?.bytes ?? 0,
            ...this.timings (results), ...this.lanes.length > 1 ? { parity } : {}, ...truth ? { truth } : {}, t });
        return value;
    }

    /**
     * Backup-first pages of a directory on every reader, `maxPages` at most (timed, one record per page).
     * With several readers, unfinished directories are paged to the end untimed, so that the sets can be compared.
     */
    async pages (path: string, archive: number, maxPages: number): Promise<{ children: Record<string, PublicNode>; complete: boolean; found: boolean }> {
        const cursors: (string | null)[] = this.lanes.map (() => null);
        const done: boolean[] = this.lanes.map (() => false);
        const sets: Record<string, PublicNode>[] = this.lanes.map (() => Object.create (null) as Record<string, PublicNode>);
        let found = true;
        // What the first reader loaded in the timed pages: navigation must not depend on the untimed rest.
        let loaded: Record<string, PublicNode> = sets[0] ?? {}, complete = false;
        for (let page = 1; page <= maxPages && !done[0]; page++) {
            const t = Date.now ();
            const results: Timed<ArchivePage | null>[] = [];
            for (const [i, lane] of this.lanes.entries ()) {
                if (done[i]) { results.push ({ value: { c: {}, next: null }, ms: 0, syncMs: null, bytes: 0 }); continue; }
                const result = await lane.target.page (path, archive, cursors[i] ?? null);
                await yieldLoop ();
                results.push (result);
                const value = result.value;
                if (!value) { done[i] = true; if (i === 0) found = false; continue; }
                Object.assign (sets[i] ?? {}, value.c);
                cursors[i] = value.next;
                if (value.next === null) done[i] = true;
                lane.tree.addPage (lane.tree.find (path) ?? lane.tree.ensure (path), value);
            }
            const first = results[0];
            const last = page === maxPages || done[0];
            let parity: boolean | undefined, truth: [number, number] | undefined;
            if (last) {
                loaded = { ...sets[0] };
                complete = done[0] ?? false;
                ({ parity, truth } = await this.finishPages (path, archive, cursors, done, sets));
            }
            this.emit ({ type: 'page', path, depth: pathDepth (path), archive, page, children: Object.keys (first?.value?.c ?? {}).length, bytes: first?.bytes ?? 0,
                ...this.timings (results), ...parity === undefined ? {} : { parity }, ...truth ? { truth } : {}, t });
        }
        return { children: loaded, complete, found };
    }
    private async finishPages (path: string, archive: number, cursors: (string | null)[], done: boolean[], sets: Record<string, PublicNode>[]): Promise<{ parity?: boolean; truth?: [number, number] }> {
        if (this.lanes.length > 1) {
            for (const [i, lane] of this.lanes.entries ()) {
                while (!done[i]) {
                    const value = (await lane.target.page (path, archive, cursors[i] ?? null)).value;
                    if (!value) { done[i] = true; break; }
                    Object.assign (sets[i] ?? {}, value.c);
                    lane.tree.addPage (lane.tree.find (path) ?? lane.tree.ensure (path), value);
                    cursors[i] = value.next;
                    if (value.next === null) done[i] = true;
                }
            }
        }
        const sorted = sets.map (set => Object.fromEntries (Object.entries (set).sort (([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
        const parity = this.lanes.length > 1 ? this.compare ('pages', path + '@' + String (archive), sorted) : undefined;
        let truth: [number, number] | undefined;
        this.lanes.forEach ((lane, i) => {
            if (!lane.view) return;
            const tally: TruthTally = { checked: 0, issues: [] };
            lane.view.checkPage (listingPath (path), archive, sets[i] ?? {}, done[i] ?? false, tally);
            const counted = this.tally (lane, tally);
            if (counted && (!truth || counted[1] > truth[1])) truth = counted;
        });
        return { parity, truth };
    }

    /** Replaces the selection in every tree: `paths` selected, then `off` deselected. */
    setSelection (paths: readonly string[], off: readonly string[] = []): void {
        for (const lane of this.lanes) {
            lane.tree.clear ();
            for (const path of paths) lane.tree.select (path, true);
            for (const path of off) lane.tree.select (path, false);
        }
    }
    /** Summarizes the selection in every tree (all-versions mode, or one backup `pin`) and records it. */
    summarize (type: 'select' | 'partial', path: string, pin?: number, extra: Partial<StepRecord> = {}): StepSelection | undefined {
        const t = Date.now ();
        const ms: Record<string, number> = {};
        const selections: StepSelection[] = [];
        for (const [i, lane] of this.lanes.entries ()) {
            const start = performance.now ();
            let result: StepSelection;
            if (pin === undefined) {
                const all = lane.tree.summary (true, undefined, this.latest);
                const options = lane.tree.options (all);
                const from = options[0]?.id;
                result = selection (all, options, from, from === undefined ? all.sizeKnown : lane.tree.summary (true, from, this.latest).sizeKnown);
            } else {
                const one = lane.tree.summary (false, pin, this.latest);
                result = selection (one, [], pin, one.sizeKnown);
            }
            ms[this.label (i)] = round (performance.now () - start, 3);
            selections.push (result);
        }
        const parity = this.compare (type, path, selections);
        const sel = selections[0];
        this.emit ({ type, path, depth: pathDepth (path), ...pin === undefined ? {} : { archive: pin }, ms, ...sel ? { sel } : {}, ...this.lanes.length > 1 ? { parity } : {}, ...extra, t });
        return sel;
    }
    finalSelection (): void {
        if (this.w === 'W1' || this.w === 'W2' || this.w === 'W3') this.sim.finals.set (this.w + ':' + String (this.run), { paths: this.primary ().tree.selectedPaths () });
    }

    /** Descends from `path`, choosing subdirectories weighted by `C`, `levels` times; returns the path reached. */
    async descend (path: string, node: PublicNode | null, levels: number, onLevel: (path: string, node: PublicNode) => void): Promise<{ path: string; node: PublicNode | null }> {
        for (let level = 0; level < levels; level++) {
            const directories = childDirectories (node);
            if (!directories.length) break;
            const [key] = directories[weighted (this.random, byCount (directories))] ?? [''];
            const next = childPath (path, key);
            const child = await this.filesFirst (next);
            if (!child) break;
            path = next; node = child;
            onLevel (path, child);
        }
        return { path, node };
    }

    record (type: StepType, path: string, ms: Record<string, number>, extra: Partial<StepRecord> = {}): void {
        this.emit ({ type, path, depth: pathDepth (path), ms, t: Date.now (), ...extra });
    }
    error (message: string): void { this.emit ({ type: 'ff', path: '', depth: 0, ms: {}, t: Date.now (), error: message }); }
}

/** W1: drill-down, files first, selecting each level. */
async function w1 (run: Run): Promise<void> {
    const root = await run.filesFirst ('');
    await run.descend ('', root, int (run.random, 3, 8), path => {
        run.setSelection ([path]);
        run.summarize ('select', path);
    });
    run.finalSelection ();
}

/** W2: a file deleted long ago (from the truth sample, else found by a walk), navigated from the root and selected. */
async function w2 (run: Run): Promise<void> {
    const lane = run.primary ();
    let target: string | undefined, pick = 'walk';
    const view = lane.view;
    if (view) {
        const generations = view.generations ();
        const latest = generations.at (-1) ?? 0;
        const deleted = (gap: number) => [...view.truth.byPath.values ()].filter (record => {
            const last = record.archives.at (-1) ?? Infinity;
            return record.type === '-' && pathDepth (record.path) >= 4 && last <= latest - gap && record.archives.some (k => view.live (k));
        });
        const gap = Math.min (20, Math.max (1, Math.floor (generations.length / 3)));
        for (const [candidates, label] of [[deleted (20), 'gap20'], [deleted (gap), 'gap' + String (gap)], [deleted (1), 'deleted']] as const) {
            if (candidates.length) { target = candidates[Math.floor (run.random () * candidates.length)]?.path; pick = label; break; }
        }
    }
    const root = await run.filesFirst ('');
    if (target === undefined) {
        // A random walk to depth ≥ 3, then a file that is not in the latest archive.
        for (let attempt = 0; attempt < 10 && target === undefined; attempt++) {
            const { path, node } = await run.descend ('', root, int (run.random, 3, 6), () => {});
            const files = Object.entries (node?.c ?? {}).filter (([key, child]) => !key.startsWith ('/') && !(child.a ?? []).some (value => Math.abs (value) === run.latest));
            if (files.length) target = path + (files[Math.floor (run.random () * files.length)]?.[0] ?? '');
        }
        if (target === undefined) { run.error ('W2: no deleted file found'); return; }
    } else {
        const parts = target.split ('/');
        parts.pop ();
        let path = '';
        for (const part of parts) {
            path += part + '/';
            if (!await run.filesFirst (path)) { run.error ('W2: ' + path + ' not found'); return; }
        }
    }
    run.setSelection ([target]);
    run.summarize ('select', target, undefined, { pick });
    run.finalSelection ();
}

/** W3: at depth 3–6, whole subdirectories and single files, then one child deselected inside a selected directory. */
async function w3 (run: Run): Promise<void> {
    const root = await run.filesFirst ('');
    const { path, node } = await run.descend ('', root, int (run.random, 3, 6), () => {});
    const entries = Object.entries (node?.c ?? {});
    const directories = sample (run.random, entries.filter (([key]) => key.startsWith ('/')), int (run.random, 1, 3));
    const files = sample (run.random, entries.filter (([key]) => !key.startsWith ('/')), int (run.random, 5, 50));
    const chosen = [...directories, ...files].map (([key]) => childPath (path, key));
    if (!chosen.length) { run.finalSelection (); return; }
    run.setSelection (chosen);
    run.summarize ('select', path);
    const inner = directories.filter (([, child]) => (child.C ?? 0) > 0);
    const [key] = inner[Math.floor (run.random () * inner.length)] ?? [];
    if (key !== undefined) {
        const directory = childPath (path, key);
        const listing = await run.filesFirst (directory);
        const children = Object.keys (listing?.c ?? {});
        const child = children[Math.floor (run.random () * children.length)];
        if (child !== undefined) {
            const off = childPath (directory, child);
            run.setSelection (chosen, [off]);
            run.summarize ('partial', off);
        }
    }
    run.finalSelection ();
}

/** W4: drill-down in one backup (latest, middle or oldest), paging as the restore page does. */
async function w4 (run: Run): Promise<void> {
    const pin = [run.latest, Math.max (1, Math.ceil (run.latest / 2)), 1][run.run % 3] ?? run.latest;
    const limit = run.sim.options.w4Pages ?? 3, big = run.sim.options.bigDirectory ?? 5000;
    let path = '';
    let listing = await run.pages ('', pin, limit);
    if (listing.complete) await run.filesFirst ('', 'decorate');
    for (let level = 0, levels = int (run.random, 3, 8); level < levels; level++) {
        const directories = Object.entries (listing.children).filter (([key]) => key.startsWith ('/'));
        if (!directories.length) break;
        const [key, node] = directories[weighted (run.random, byCount (directories))] ?? ['', {}];
        path = childPath (path, key);
        listing = await run.pages (path, pin, (node.C ?? Infinity) <= big ? Infinity : limit);
        if (!listing.found) break;
        if (listing.complete) await run.filesFirst (path, 'decorate');
        run.setSelection ([path]);
        run.summarize ('select', path, pin);
    }
}

/** W5: a wide directory: files first, then every page at the latest and the oldest archive containing it. */
async function w5 (run: Run): Promise<void> {
    const wide = await run.sim.wideDirectories ();
    const path = wide[run.run % Math.max (1, wide.length)];
    if (path === undefined) { run.error ('W5: no directories'); return; }
    const node = await run.filesFirst (path);
    const present = (node?.a ?? []).map (Math.abs);
    const newest = Math.max (...present), oldest = Math.min (...present);
    if (!present.length) { run.error ('W5: ' + path + ' has no archives'); return; }
    await run.pages (path, newest, Infinity);
    if (oldest !== newest) await run.pages (path, oldest, Infinity);
}

/** W6: the restore plan of a W1–W3 final selection: Borg patterns, checked against the truth; exact count at the newest archive (SQLite). */
async function w6 (run: Run, replay: (w: Workflow, run: number) => Promise<void>): Promise<void> {
    const base = (['W1', 'W2', 'W3'] as const)[run.run % 3] ?? 'W1';
    const key = base + ':' + String (run.run);
    if (!run.sim.finals.has (key)) await replay (base, run.run);
    const final = run.sim.finals.get (key);
    if (!final?.paths.length) { run.error ('W6: ' + key + ' selected nothing'); return; }
    // Rebuild the selection in every tree, untimed.
    for (const lane of run.lanes) {
        for (const path of final.paths) {
            let directory = '';
            for (const part of listingPath (path).split ('/').slice (0, path.endsWith ('/') ? undefined : -1)) {
                const entry = lane.tree.find (directory);
                if (entry && !entry.children) {
                    const value = (await lane.target.filesFirst (directory)).value;
                    if (value) lane.tree.loadUnion (entry, value);
                }
                directory += part + '/';
            }
            const entry = lane.tree.find (directory);
            if (entry && !entry.children && path.endsWith ('/')) {
                const value = (await lane.target.filesFirst (directory)).value;
                if (value) lane.tree.loadUnion (entry, value);
            }
            lane.tree.select (path, true);
        }
    }
    const ms: Record<string, number> = {};
    const plans = run.lanes.map ((lane, i) => {
        const start = performance.now ();
        const selected = lane.tree.selectedPaths ();
        const plan = restorePatterns (selected);
        ms[run.label (i)] = round (performance.now () - start, 3);
        return { selected, patterns: plan.patterns };
    });
    const summary = run.primary ().tree.summary (true, undefined, run.latest);
    const archive = Math.max (0, ...(summary.archives ?? []).map (Math.abs));
    const plan = plans[0] ?? { selected: [], patterns: '' };
    const parity = run.lanes.length > 1 ? plans.every (other => apiJson (other) === apiJson (plan)) : undefined;
    let truth: [number, number] | undefined;
    const view = run.primary ().view;
    if (view && archive > 0) {
        const included = patternMatcher (plan.patterns);
        const selected = plan.selected;
        const expected = (path: string) => selected.some (item => item.endsWith ('/') ? path === listingPath (item) || path.startsWith (item) : path === item)
            || selected.some (item => item.startsWith (path + '/'));
        let checked = 0, bad = 0;
        for (const record of view.truth.byPath.values ()) {
            if (!view.presentAt (record, archive)) continue;
            checked++;
            if (included (record.path) !== expected (record.path)) {
                bad++;
                if (run.sim.truthIssues.length < 200) run.sim.truthIssues.push ({ path: record.path, what: 'present', archive, expected: expected (record.path), actual: included (record.path), w: run.w, run: run.run, reader: 'patterns' });
            }
        }
        run.sim.truthChecked += checked;
        run.sim.truthMismatches += bad;
        truth = [checked, bad];
    }
    run.record ('plan', final.paths[0] ?? '', ms, { archive, children: plan.selected.length, bytes: Buffer.byteLength (plan.patterns),
        ...parity === undefined ? {} : { parity }, ...truth ? { truth } : {} });
    const sqlite = run.lanes.find (lane => lane.target.sqlite !== undefined)?.target;
    if (sqlite && archive > 0) {
        const start = performance.now ();
        const exact = await run.sim.exactAt (sqlite, plan.selected, archive);
        run.record ('exact', final.paths[0] ?? '', { [sqlite.label]: round (performance.now () - start, 3) }, { archive, exact });
    }
}

const RUNNERS: Record<Exclude<Workflow, 'W6'>, (run: Run) => Promise<void>> = { W1: w1, W2: w2, W3: w3, W4: w4, W5: w5 };

function runSeed (seed: number, w: Workflow, run: number): number {
    return (Math.imul (seed + 1, 0x9e3779b1) ^ Math.imul (WORKFLOWS.indexOf (w) + 1, 0x85ebca6b) ^ Math.imul (run + 1, 0xc2b2ae35)) >>> 0;
}

/** Runs the workflows against `targets` (the first one drives the navigation). */
export async function simulate (targets: Target[], options: SimOptions): Promise<SimSummary> {
    const start = performance.now ();
    const ui = await loadUi ();
    const histogram = monitorEventLoopDelay ({ resolution: 1 });
    const how = options.cold ? evictMethod () : 'warm';
    const workflows: Partial<Record<Workflow, WorkflowSummary>> = {};
    const blank = (): WorkflowSummary => ({ runs: 0, steps: 0, errors: 0, latency: {}, eventLoop: { p50: 0, p99: 0, max: 0 }, parityDifferences: 0, truth: { checked: 0, mismatches: 0 } });
    // Latencies per workflow, reader and step type; the step records themselves only go to `record`.
    const latencies = new Map<Workflow, Map<string, Map<StepType, number[]>>> ();
    const collect = (step: StepRecord): void => {
        const summary = workflows[step.w] ??= blank ();
        summary.steps++;
        if (step.error !== undefined) summary.errors++;
        if (step.parity === false) summary.parityDifferences++;
        if (step.truth) { summary.truth.checked += step.truth[0]; summary.truth.mismatches += step.truth[1]; }
        if (step.error === undefined) {
            let byLabel = latencies.get (step.w);
            if (!byLabel) latencies.set (step.w, byLabel = new Map<string, Map<StepType, number[]>> ());
            for (const [label, ms] of Object.entries (step.ms)) {
                let byType = byLabel.get (label);
                if (!byType) byLabel.set (label, byType = new Map<StepType, number[]> ());
                let list = byType.get (step.type);
                if (!list) byType.set (step.type, list = []);
                list.push (ms);
            }
        }
        options.record?.(step);
    };
    const simulation = new Simulation (ui, targets, { ...options, record: collect });

    const replay = async (w: Workflow, run: number): Promise<void> => {
        const quiet = new Run (simulation, w, run, seededRandom (runSeed (options.seed, w, run)), true);
        if (w !== 'W6') await RUNNERS[w] (quiet);
    };
    const one = async (w: Workflow, index: number): Promise<void> => {
        if (options.cold && options.concurrency === 1) {
            evict (targets.flatMap (target => target.files));
            for (const target of targets) await target.reopen ();
        } else if (options.until) {
            if (options.pauseMs) await new Promise (resolve => { setTimeout (resolve, options.pauseMs); });
            for (const target of targets) await target.refresh ();
        }
        const run = new Run (simulation, w, index, seededRandom (runSeed (options.seed, w, index)));
        try {
            if (w === 'W6') await w6 (run, replay);
            else await RUNNERS[w] (run);
        } catch (error) {
            const message = error instanceof RevisionChanged ? 'revision changed' : error instanceof Error ? error.message : String (error);
            run.error (message);
            if (simulation.errors.length < 50) simulation.errors.push (w + ' run ' + String (index) + ': ' + message);
        }
    };
    const pool = async (w: Workflow, runs: number, first: number): Promise<void> => {
        let next = first;
        const worker = async () => {
            while (next < first + runs) await one (w, next++);
        };
        await Promise.all (Array.from ({ length: Math.max (1, options.concurrency) }, worker));
    };

    if (options.cold && options.concurrency > 1) evict (targets.flatMap (target => target.files));
    histogram.enable ();
    for (let round = 0; ; round++) {
        for (const w of options.workflows) {
            const runs = w === 'W5' ? Math.max (1, Math.ceil (options.runs / 10)) : options.runs;
            histogram.reset ();
            await pool (w, runs, round * runs);
            const summary = workflows[w] ??= blank ();
            summary.runs += runs;
            summary.eventLoop = { p50: round3 (histogram.percentile (50) / 1e6), p99: Math.max (summary.eventLoop.p99, round3 (histogram.percentile (99) / 1e6)),
                max: Math.max (summary.eventLoop.max, round3 (histogram.max / 1e6)) };
        }
        if (!options.until || options.until ()) break;
    }
    histogram.disable ();

    for (const [w, byLabel] of latencies) {
        const summary = workflows[w];
        if (!summary) continue;
        for (const [label, byType] of byLabel) {
            const latency: Partial<Record<StepType, Distribution>> = {};
            for (const [type, list] of byType) {
                const d = distribution (list);
                latency[type] = { n: d.n, mean: round3 (d.mean), p50: round3 (d.p50), p95: round3 (d.p95), p99: round3 (d.p99), max: round3 (d.max) };
            }
            summary.latency[label] = latency;
        }
    }
    const first = targets[0];
    const bound = options.truth !== undefined && first !== undefined && options.truth.bind (first.archives ()) !== null;
    const wide = simulation.wideList ();
    return {
        readers: targets.map (target => target instanceof ReaderTarget ? { label: target.label, format: target.format, schema: target.schema, file: target.file } : { label: target.label }),
        evict: how, concurrency: options.concurrency, workflows,
        parity: { compared: simulation.compared, differences: simulation.differences.length },
        truth: { checked: simulation.truthChecked, mismatches: simulation.truthMismatches, bound },
        differences: simulation.differences.slice (0, 50), truthIssues: simulation.truthIssues.slice (0, 50), errors: simulation.errors,
        ...wide ? { wide } : {},
        process: (() => {
            const usage = process.resourceUsage (), io = processIo ();
            return { maxRssKiB: usage.maxRSS, readBytes: io.readBytes, readChars: io.readChars, cpuUserMs: Math.round (usage.userCPUTime / 1000), cpuSystemMs: Math.round (usage.systemCPUTime / 1000) };
        }) (),
        ms: Math.round (performance.now () - start)
    };
}
function round3 (value: number): number { return round (value, 3); }

/** `--name value` options; `--other-index`, `--other-format`, `--other-label` may repeat. */
export function parseOptions (argv: string[]): Map<string, string[]> {
    const flags = new Set (['cold', 'help', 'quiet', 'follow', 'append']);
    const values = new Map<string, string[]> ();
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i] ?? '';
        if (!arg.startsWith ('--')) throw Error ('unexpected argument ' + arg);
        const name = arg.slice (2);
        const value = flags.has (name) ? 'true' : argv[++i];
        if (value === undefined) throw Error (arg + ' needs a value');
        values.set (name, [...values.get (name) ?? [], value]);
    }
    return values;
}

const USAGE = `Usage:
  node dist/bench/select-sim.js --index FILE [--format bot|sqlite] [--label L]
        [--other-index FILE [--other-format F] [--other-label L]]...   (parity: every step on every reader)
        [--truth FILE] [--workflow W1,…,W6|all] [--runs 200] [--seed 1] [--cold] [--concurrency 1|4|16]
        [--out results.jsonl [--append]] [--wide PATH]... [--bot-cache 5000] [--loop-until FILE | --duration S] [--pause-ms MS] [--follow]
  node dist/bench/select-sim.js --http URL --backup DESTINATION [--label L] …   (BENCH_USER / BENCH_PASSWORD from the environment)`;

function labelFor (format: string, schema: string, used: Set<string>): string {
    let label = format === 'bot' ? 'bot' : schema === 'v1' ? 'sq1' : 'sq2';
    for (let n = 2; used.has (label); n++) label = label.replace (/-\d+$/, '') + '-' + String (n);
    used.add (label);
    return label;
}

/** The CLI; returns the exit code (1: parity differences or truth mismatches, 2: error). */
export async function main (argv: string[]): Promise<number> {
    const options = parseOptions (argv);
    const one = (name: string) => options.get (name)?.at (-1);
    const number = (name: string, fallback: number) => {
        const value = one (name);
        if (value === undefined) return fallback;
        const parsed = Number (value);
        if (!Number.isFinite (parsed)) throw Error ('--' + name + ' must be a number');
        return parsed;
    };
    if (options.has ('help') || (!options.has ('index') && !options.has ('http'))) {
        console.error (USAGE);
        return options.has ('help') ? 0 : 2;
    }
    const workflowOption = one ('workflow') ?? 'all';
    const workflows = workflowOption === 'all' ? [...WORKFLOWS] : workflowOption.split (',').map (w => w.trim ().toUpperCase ());
    for (const w of workflows) if (!(WORKFLOWS as readonly string[]).includes (w)) throw Error ('unknown workflow ' + w);
    const concurrency = number ('concurrency', 1);
    const follow = options.has ('follow');
    const botCache = number ('bot-cache', 5000);
    const targets: Target[] = [];
    try {
        const used = new Set<string> ();
        const http = one ('http');
        if (http !== undefined) {
            const user = process.env.BENCH_USER, password = process.env.BENCH_PASSWORD;
            if (!user || !password) throw Error ('--http needs BENCH_USER and BENCH_PASSWORD in the environment');
            const backup = one ('backup');
            if (backup === undefined) throw Error ('--http needs --backup DESTINATION');
            targets.push (await HttpTarget.connect (one ('label') ?? 'http', http, backup, user, password));
        } else {
            const format = (value: string | undefined): 'bot' | 'sqlite' | null => {
                if (value === undefined) return null;
                if (value !== 'bot' && value !== 'sqlite') throw Error ('--format must be bot or sqlite');
                return value;
            };
            const open = async (file: string, formatValue: string | undefined, label: string | undefined) => {
                const target = await ReaderTarget.open (label ?? '', file, { format: format (formatValue), botCache, follow });
                if (label === undefined) target.label = labelFor (target.format, target.schema, used);
                else used.add (label);
                return target;
            };
            targets.push (await open (one ('index') ?? '', one ('format'), one ('label')));
            const others = options.get ('other-index') ?? [];
            for (const [i, file] of others.entries ()) targets.push (await open (file, options.get ('other-format')?.[i], options.get ('other-label')?.[i]));
        }
        const truthFile = one ('truth');
        const truth = truthFile === undefined ? undefined : await Truth.load (truthFile);
        const outFile = one ('out');
        const out = outFile === undefined ? undefined : fs.createWriteStream (outFile, { flags: options.has ('append') ? 'a' : 'w' });
        const untilFile = one ('loop-until');
        const duration = one ('duration');
        const deadline = duration === undefined ? undefined : Date.now () + Number (duration) * 1000;
        const until = untilFile !== undefined ? () => fs.existsSync (untilFile) : deadline !== undefined ? () => Date.now () >= deadline : undefined;
        const summary = await simulate (targets, {
            workflows: workflows as Workflow[], runs: number ('runs', 200), seed: number ('seed', 1), cold: options.has ('cold'), concurrency,
            truth, wide: options.get ('wide'), until, pauseMs: number ('pause-ms', 0),
            record: out ? step => { out.write (JSON.stringify (step) + '\n'); } : undefined
        });
        if (out) await new Promise<void> ((resolve, reject) => { out.end ((error?: Error | null) => error ? reject (error) : resolve ()); });
        process.stdout.write (JSON.stringify (summary) + '\n');
        return summary.parity.differences > 0 || summary.truth.mismatches > 0 ? 1 : 0;
    } finally {
        for (const target of targets) await target.close ();
    }
}

if (require.main === module) {
    main (process.argv.slice (2)).then (code => { process.exitCode = code; }, (error: unknown) => {
        console.error ('* ' + (error instanceof Error ? error.message : String (error)));
        process.exitCode = 2;
    });
}

export type { UiEntry };
