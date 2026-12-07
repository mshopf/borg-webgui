// The state of one mock space: every entry ever created lives in typed arrays (about 25 bytes per
// entry), children of a directory are a CSR list in listing order. Archive k is reached from archive
// k-1 by applying the change model; everything random is derived from (seed, space, archive).
import { Rng, hash32, hashString } from './mock-random';
import { CHANGE_MODEL, archiveName, archiveTime, changePlan, classSizes } from './mock-space';
import type { ChangePlan, ClassSizes, ScaledSpace } from './mock-space';
import { MAX_NAME, MAX_PATH, NameWriter, TYPE_DIR, TYPE_FILE, TYPE_LINK } from './mock-names';
import type { LengthModel } from './mock-space';

/** Entry flags (above the two type bits). */
export const GONE = 4;      // not in the current archive: deleted, below a deleted directory, or a tombstone
export const TOMB = 8;      // name reservation left behind by a rename (never visible again)
export const PROBE = 16;    // long-path probe; structural operations leave it alone
export const POOL = 32;     // single deleted file that may be re-created
const TYPE_MASK = 3;

export const CLASS_NAMES = ['never', 'once', 'few', 'often', 'always'] as const;
export const NEVER = 0, ONCE = 1, FEW = 2, OFTEN = 3, ALWAYS = 4;
const NONE = 0xffffffff;
/** Directory paths stay below this length so that 255-byte file names always fit into 4095 bytes. */
const DIR_PATH_LIMIT = MAX_PATH - 1 - MAX_NAME;

/** Counters of one archive step, for reports and tests. */
export interface StepStats {
    archive: number;
    target: number;
    changedBytes: number;
    classEvents: Record<string, number>;
    modify: number;
    touch: number;
    add: number;
    delete: number;
    recreateSame: number;
    recreateNew: number;
    subtreeAdd: number;
    subtreeAddEntries: number;
    subtreeDelete: number;
    subtreeDeleteEntries: number;
    rename: number;
    renameEntries: number;
}

/** A path that existed in archive k-1 and is gone in archive k (a directory stands for its subtree). */
export interface DeletedPath { path: string; type: number; }

/** What changed from archive k-1 to k. Paths of added/modified ids are computed in archive k. */
export interface ArchiveChanges {
    deleted: DeletedPath[];
    added: Set<number>;
    modified: Set<number>;
}

/** Ground truth of one path (§6.7). */
export interface TruthPath {
    path: string;
    id: number;
    type: number;
    cls: number;
    archives: number[];
    versions: number[];
    size: number | null;
    mtime: number | null;
    link: string | null;
}

function emptyStats (archive: number, target: number, changedBytes: number): StepStats {
    return {
        archive, target, changedBytes, classEvents: { once: 0, few: 0, often: 0, always: 0 }, modify: 0, touch: 0, add: 0, delete: 0,
        recreateSame: 0, recreateNew: 0, subtreeAdd: 0, subtreeAddEntries: 0, subtreeDelete: 0, subtreeDeleteEntries: 0, rename: 0, renameEntries: 0
    };
}

/** Draws a name length from a model (log-normal around the median, clamped) with a cap. */
function nameLength (rng: Rng, model: LengthModel, cap: number): number {
    const len = Math.round (model.median * rng.logNormal (model.sigma));
    return Math.max (1, Math.min (cap, model.max, Math.max (model.min, len)));
}

function grow<T extends Uint8Array | Uint32Array> (array: T, capacity: number): T {
    const bigger = new (array.constructor as new (n: number) => T) (capacity);
    bigger.set (array);
    return bigger;
}

/** The mock space: typed-array state plus the bookkeeping of the change model. */
export class MockState {
    readonly space: ScaledSpace;
    readonly plan: ChangePlan;
    readonly classes: ClassSizes;
    readonly names: NameWriter;
    readonly salt: number;
    readonly rootName: string;

    count = 0;
    parent: Uint32Array = new Uint32Array (0);
    nameSeed: Uint32Array = new Uint32Array (0);
    nameLen: Uint8Array = new Uint8Array (0);
    sizeLo: Uint32Array = new Uint32Array (0);      // directories: directory slot
    sizeHi: Uint8Array = new Uint8Array (0);
    mtime: Uint32Array = new Uint32Array (0);
    kind: Uint8Array = new Uint8Array (0);
    cls: Uint8Array = new Uint8Array (0);

    dirCount = 0;
    dirEntry: Uint32Array = new Uint32Array (0);
    dirDepth: Uint8Array = new Uint8Array (0);
    childStart: Uint32Array = new Uint32Array (1);
    children: Uint32Array = new Uint32Array (0);

    /** Archive the state describes (0 before build). */
    archive = 0;
    always: number[] = [];
    often: number[] = [];
    /** Scheduled once/few events per archive. */
    schedule: number[][] = [];
    pool: number[] = [];
    credits = { add: 0, delete: 0, recreateSame: 0, recreateNew: 0, subtree: 0, rename: 0 };
    lastRename = 0;
    sample = new Set<number> ();
    favored = new Set<number> ();
    sampleRate = 0;
    favorProbability = 0;
    truth = new Map<string, TruthPath> ();

    // Structure changes of the current step, merged into the CSR lists at its end.
    private pending = new Map<number, number[]> ();
    private relocated = new Set<number> ();
    private relocatedFrom = new Set<number> ();
    private touched = new Set<number> ();
    private dirty = new Set<number> ();

    constructor (space: ScaledSpace) {
        this.space = space;
        this.plan = changePlan (space);
        this.classes = classSizes (space, this.plan);
        this.salt = hash32 (space.seed, hashString (space.profile.id));
        this.names = new NameWriter (space.profile.style, this.salt, space.materialize ? 0 : space.profile.oddNameShare);
        this.rootName = space.profile.root;
    }

    // ---- entry accessors ----

    type (id: number): number { return (this.kind[id] ?? 0) & TYPE_MASK; }
    visible (id: number): boolean { return ((this.kind[id] ?? GONE) & GONE) === 0; }
    size (id: number): number { return (this.sizeLo[id] ?? 0) + (this.sizeHi[id] ?? 0) * 4294967296; }
    setSize (id: number, size: number): void {
        const value = Math.max (0, Math.min (this.space.sizeCap, Math.round (size)));
        this.sizeLo[id] = value % 4294967296;
        this.sizeHi[id] = Math.floor (value / 4294967296);
    }
    slot (id: number): number { return this.sizeLo[id] ?? NONE; }
    linkSeed (id: number): number { return hash32 (this.salt, id, this.mtime[id] ?? 0); }

    /** The name of an entry. */
    nameOf (id: number): string {
        if (id === 0) return this.rootName;
        return this.names.name (this.type (id), this.nameSeed[id] ?? 0, this.nameLen[id] ?? 1);
    }
    /** The path of an entry as Borg lists it (no leading slash). */
    pathOf (id: number): string {
        const parts: string[] = [];
        for (let e = id; e !== NONE; e = this.parent[e] ?? NONE) parts.push (this.nameOf (e));
        return parts.reverse ().join ('/');
    }
    /** Byte length of the path of an entry. */
    pathLength (id: number): number {
        let len = this.rootName.length;
        for (let e = id; e !== 0 && e !== NONE; e = this.parent[e] ?? NONE) len += 1 + (this.nameLen[e] ?? 0);
        return len;
    }
    linkTarget (id: number): string { return this.names.link (this.linkSeed (id), this.size (id)); }

    /** Calls fn for every child of a directory slot, including changes of the current step. */
    forEachChild (slot: number, fn: (id: number) => void): void {
        const end = this.childStart[slot + 1] ?? 0;
        const check = this.relocatedFrom.has (slot);
        for (let i = this.childStart[slot] ?? 0; i < end; i++) {
            const id = this.children[i] ?? 0;
            if (!check || !this.relocated.has (id)) fn (id);
        }
        for (const id of this.pending.get (slot) ?? []) fn (id);
    }

    // ---- allocation ----

    private ensure (entries: number, dirs = 0): void {
        if (this.count + entries > this.parent.length) {
            const capacity = Math.max (Math.ceil (this.parent.length * 1.25), this.count + entries + 1024);
            this.parent = grow (this.parent, capacity); this.nameSeed = grow (this.nameSeed, capacity);
            this.nameLen = grow (this.nameLen, capacity); this.sizeLo = grow (this.sizeLo, capacity);
            this.sizeHi = grow (this.sizeHi, capacity); this.mtime = grow (this.mtime, capacity);
            this.kind = grow (this.kind, capacity); this.cls = grow (this.cls, capacity);
        }
        if (this.dirCount + dirs > this.dirEntry.length) {
            const capacity = Math.max (Math.ceil (this.dirEntry.length * 1.25), this.dirCount + dirs + 256);
            this.dirEntry = grow (this.dirEntry, capacity);
            this.dirDepth = grow (this.dirDepth, capacity);
        }
    }
    private allocate (type: number, parentId: number, depth: number): number {
        this.ensure (1, type === TYPE_DIR ? 1 : 0);
        const id = this.count++;
        this.parent[id] = parentId;
        this.kind[id] = type;
        this.cls[id] = NEVER;
        this.sizeLo[id] = 0; this.sizeHi[id] = 0;
        if (type === TYPE_DIR) {
            const slot = this.dirCount++;
            this.dirEntry[slot] = id;
            this.dirDepth[slot] = depth;
            this.sizeLo[id] = slot;
        }
        return id;
    }

    /** Bytes held by the typed arrays (capacity), for the memory report. */
    arrayBytes (): number {
        return this.parent.byteLength + this.nameSeed.byteLength + this.nameLen.byteLength + this.sizeLo.byteLength
            + this.sizeHi.byteLength + this.mtime.byteLength + this.kind.byteLength + this.cls.byteLength
            + this.dirEntry.byteLength + this.dirDepth.byteLength + this.childStart.byteLength + this.children.byteLength;
    }

    // ---- initial tree (archive 1) ----

    /** Builds the initial tree of archive 1. */
    build (): void {
        const space = this.space, profile = space.profile;
        const rng = new Rng (space.seed, hashString (profile.id + '/tree'));
        const maxDirDepth = profile.maxDepth - 1;
        const B = this.plan.budget;
        const probeDirs = space.materialize || maxDirDepth < 2 ? 0 : maxDirDepth - 1;
        const probeFiles = probeDirs > 0 ? 5 : 0;
        this.ensure (space.files + space.dirs + probeDirs + probeFiles + Math.round (0.6 * B) + 1024, space.dirs + probeDirs + 256);

        // Directories by level: Gaussian rise to the mode, exponential tail, no empty levels in between.
        const levels: number[] = [];
        let total = 0;
        for (let d = 2; d <= maxDirDepth; d++) {
            const w = d <= profile.depthMode ? Math.exp (-((d - profile.depthMode) ** 2) / (2 * profile.depthWidth ** 2)) : Math.exp (-(d - profile.depthMode) / profile.depthTail);
            levels.push (w); total += w;
        }
        const counts = largestRemainder (levels.map (w => w / total), space.dirs - 1);
        for (let i = 0; i < counts.length - 1; i++) {
            if ((counts[i] ?? 0) === 0 && counts.slice (i + 1).some (n => n > 0)) {
                const from = counts.indexOf (Math.max (...counts));
                counts[from] = (counts[from] ?? 1) - 1; counts[i] = 1;
            }
        }
        const t1 = archiveTime (1);
        const initialTime = (): number => Math.round (t1 - 3600 - 10 * 365.25 * 86400 * Math.pow (rng.next (), 1.3));

        const root = this.allocate (TYPE_DIR, NONE, 1);
        this.mtime[root] = initialTime ();
        let previous = [root];
        const subdirs = new Uint32Array (space.dirs + probeDirs + 1);
        for (let level = 0; level < counts.length; level++) {
            const weights = new Float64Array (previous.length);
            let sum = 0;
            for (let i = 0; i < previous.length; i++) weights[i] = sum += rng.pareto (profile.fanoutAlpha);
            const current: number[] = [];
            for (let n = 0; n < (counts[level] ?? 0); n++) {
                const parentId = previous[upperBound (weights, rng.next () * sum)] ?? root;
                const id = this.allocate (TYPE_DIR, parentId, level + 2);
                this.mtime[id] = initialTime ();
                subdirs[this.slot (parentId)] = (subdirs[this.slot (parentId)] ?? 0) + 1;
                current.push (id);
            }
            if (current.length > 0) previous = current;
        }
        // Long-path probe: a chain of long directory names, files whose paths reach 4095 bytes.
        let probeLeaf = NONE;
        if (probeDirs > 0) {
            const rootLen = this.rootName.length;
            const target = Math.min (DIR_PATH_LIMIT, rootLen + probeDirs * (MAX_NAME + 1));
            let parentId = root, len = rootLen;
            for (let i = 0; i < probeDirs; i++) {
                const remaining = probeDirs - i;
                const nameLen = Math.min (MAX_NAME, Math.floor ((target - len) / remaining) - 1);
                const id = this.allocate (TYPE_DIR, parentId, i + 2);
                this.kind[id] = TYPE_DIR | PROBE;
                this.nameLen[id] = nameLen;
                this.mtime[id] = initialTime ();
                subdirs[this.slot (parentId)] = (subdirs[this.slot (parentId)] ?? 0) + 1;
                len += 1 + nameLen;
                parentId = id;
            }
            probeLeaf = parentId;
        }
        const dirs = this.dirCount;

        // Files per directory: Pareto weights, explicit wide directories, empty leaves.
        const leaves: number[] = [];
        for (let slot = 1; slot < dirs; slot++) {
            if (((this.kind[this.dirEntry[slot] ?? 0] ?? 0) & PROBE) === 0 && (subdirs[slot] ?? 0) === 0) leaves.push (slot);
        }
        // At least one empty directory per space.
        const empty = new Set<number> ();
        const emptyCount = leaves.length > 1 ? Math.max (1, Math.round (profile.emptyLeafShare * leaves.length)) : 0;
        while (empty.size < emptyCount) empty.add (rng.pick (leaves));
        const eligible: number[] = [];
        for (let slot = 1; slot < dirs; slot++) {
            if (((this.kind[this.dirEntry[slot] ?? 0] ?? 0) & PROBE) !== 0 || empty.has (slot)) continue;
            if (profile.leafFilesOnly && (subdirs[slot] ?? 0) > 0) continue;
            eligible.push (slot);
        }
        if (eligible.length === 0) eligible.push (0);
        const fileCounts = new Uint32Array (dirs);
        let remaining = space.files;
        const fullLeaves = leaves.filter (slot => !empty.has (slot));
        const widePool = fullLeaves.length > space.wide.length ? fullLeaves : eligible;
        for (const n of space.wide) {
            const slot = widePool[rng.int (0, widePool.length - 1)] ?? 0;
            if ((fileCounts[slot] ?? 0) > 0) continue;
            fileCounts[slot] = n; remaining -= n;
        }
        const cap = Math.max (20, space.wide.length > 0 ? Math.min (...space.wide) : Math.round (space.files / 20));
        const weights = eligible.map (() => rng.pareto (profile.fileAlpha));
        for (let iteration = 0; iteration < 8; iteration++) {
            const sum = weights.reduce ((a, b) => a + b, 0);
            let changed = false;
            for (let i = 0; i < weights.length; i++) {
                if ((weights[i] ?? 0) * remaining / sum > cap) { weights[i] = cap * sum / remaining; changed = true; }
            }
            if (!changed) break;
        }
        const sum = weights.reduce ((a, b) => a + b, 0);
        const shares = largestRemainder (weights.map (w => w / sum), Math.max (0, remaining));
        eligible.forEach ((slot, i) => { fileCounts[slot] = (fileCounts[slot] ?? 0) + (shares[i] ?? 0); });

        // Files: contiguous ids per directory; a share of them are symlinks.
        for (let slot = 0; slot < dirs; slot++) {
            const dirId = this.dirEntry[slot] ?? 0;
            for (let n = fileCounts[slot] ?? 0; n > 0; n--) {
                const id = this.allocate (rng.chance (profile.linkShare) ? TYPE_LINK : TYPE_FILE, dirId, 0);
                this.mtime[id] = initialTime ();
            }
        }
        const probeFileIds: number[] = [];
        if (probeLeaf !== NONE) {
            for (const type of [TYPE_FILE, TYPE_FILE, TYPE_FILE, TYPE_LINK, TYPE_LINK]) {
                const id = this.allocate (type, probeLeaf, 0);
                this.kind[id] = type | PROBE;
                this.mtime[id] = initialTime ();
                probeFileIds.push (id);
            }
        }

        // Child lists in a pseudo-random (scandir-like) order.
        const start = new Uint32Array (dirs + 1);
        for (let id = 1; id < this.count; id++) {
            const at = this.slot (this.parent[id] ?? 0) + 1;
            start[at] = (start[at] ?? 0) + 1;
        }
        for (let slot = 0; slot < dirs; slot++) start[slot + 1] = (start[slot + 1] ?? 0) + (start[slot] ?? 0);
        const list = new Uint32Array (Math.max (this.count - 1, 1));
        const fill = start.slice (0, dirs);
        for (let id = 1; id < this.count; id++) {
            const slot = this.slot (this.parent[id] ?? 0);
            list[fill[slot] ?? 0] = id;
            fill[slot] = (fill[slot] ?? 0) + 1;
        }
        for (let slot = 0; slot < dirs; slot++) {
            const from = start[slot] ?? 0, to = start[slot + 1] ?? 0;
            for (let i = to - 1; i > from; i--) {
                const j = from + Math.floor (rng.next () * (i - from + 1));
                const t = list[i] ?? 0; list[i] = list[j] ?? 0; list[j] = t;
            }
        }
        this.childStart = start;
        this.children = list;

        // Names, top-down so that path lengths are known: unique per directory, paths at most 4095 bytes.
        const pathLen = new Uint16Array (dirs);
        pathLen[0] = this.rootName.length;
        const seen = new Set<number> ();
        let maxNames = Math.max (2, Math.round (space.files * profile.maxNameShare));
        for (let slot = 0; slot < dirs; slot++) {
            const len = pathLen[slot] ?? 0;
            const depth = this.dirDepth[slot] ?? 1;
            seen.clear ();
            this.forEachChild (slot, id => {
                const type = this.type (id);
                const probe = ((this.kind[id] ?? 0) & PROBE) !== 0;
                let nameLen: number;
                if (type === TYPE_DIR) {
                    const dirCap = Math.min (MAX_NAME, DIR_PATH_LIMIT - 2 * (maxDirDepth - depth - 1) - len - 1);
                    nameLen = probe ? this.nameLen[id] ?? 1 : nameLength (rng, profile.dirNames, Math.max (1, dirCap));
                } else {
                    const fileCap = Math.min (MAX_NAME, MAX_PATH - len - 1);
                    nameLen = nameLength (rng, profile.fileNames, fileCap);
                    if (probe) nameLen = fileCap;
                    else if (maxNames > 0 && rng.chance (Math.max (profile.maxNameShare, 0.5 / space.files)) && fileCap === MAX_NAME) {
                        nameLen = MAX_NAME; maxNames--;
                    }
                }
                this.nameLen[id] = nameLen;
                this.nameSeed[id] = this.uniqueSeed (rng, seen, type, id);
                if (type === TYPE_DIR) pathLen[this.slot (id)] = len + 1 + (this.nameLen[id] ?? 0);
            });
        }
        if (probeFileIds.length > 0) {
            // One ordinary name and short and maximal link targets beside the maximal names.
            const [, , ordinary, shortLink, longLink] = probeFileIds;
            if (ordinary !== undefined) this.nameLen[ordinary] = Math.min (this.nameLen[ordinary] ?? 1, 12);
            if (shortLink !== undefined) { this.nameLen[shortLink] = Math.min (this.nameLen[shortLink] ?? 1, 9); this.setSize (shortLink, 1); }
            if (longLink !== undefined) { this.nameLen[longLink] = Math.min (this.nameLen[longLink] ?? 1, 10); this.setSize (longLink, MAX_PATH); }
            seen.clear ();
            this.forEachChild (this.slot (probeLeaf), id => { this.nameSeed[id] = this.uniqueSeed (rng, seen, this.type (id), id); });
        }

        // Sizes: log-normal, scaled so that the regular files sum up to the space's total; link sizes are target lengths.
        // Two passes over the same random stream instead of a temporary array of 8 bytes per file.
        const sizeStream = hashString (profile.id + '/sizes');
        let sizeRng = new Rng (space.seed, sizeStream);
        let rawSum = 0;
        for (let id = 0; id < this.count; id++) {
            const type = this.type (id);
            if (type === TYPE_FILE) rawSum += sizeRng.chance (profile.zeroShare) ? 0 : sizeRng.logNormal (profile.sizeSigma);
            else if (type === TYPE_LINK && ((this.kind[id] ?? 0) & PROBE) === 0) this.setSize (id, linkLength (rng));
        }
        const factor = rawSum > 0 ? space.totalBytes / rawSum : 0;
        sizeRng = new Rng (space.seed, sizeStream);
        for (let id = 0; id < this.count; id++) {
            if (this.type (id) === TYPE_FILE) this.setSize (id, (sizeRng.chance (profile.zeroShare) ? 0 : sizeRng.logNormal (profile.sizeSigma)) * factor);
        }

        this.assignClasses (rng);
        this.chooseSample (rng, probeFileIds);
        this.archive = 1;
        this.recordTruth (1);
    }

    /** Draws a name seed whose name is unique among the names seen in this directory. */
    private uniqueSeed (rng: Rng, seen: Set<number>, type: number, id: number): number {
        for (let attempt = 0; ; attempt++) {
            const seed = rng.u32 ();
            const key = nameKey (this.names.view (type, seed, this.nameLen[id] ?? 1));
            if (!seen.has (key)) { seen.add (key); return seed; }
            // Short names run out (62 one-byte names): grow the name instead of looping forever.
            if (attempt % 8 === 7 && (this.nameLen[id] ?? 1) < MAX_NAME) this.nameLen[id] = (this.nameLen[id] ?? 1) + 1;
        }
    }

    /**
     * Change-frequency classes (§6.4). Class files come from "active" directories, which cover twice the
     * class files, so that most subtrees stay free of class files and can be deleted or renamed.
     */
    private assignClasses (rng: Rng): void {
        const sizes = this.classes;
        const wanted = sizes.once + sizes.few + sizes.often + sizes.always;
        if (wanted === 0) return;
        const filesOf = new Map<number, number[]> ();
        for (let id = 1; id < this.count; id++) {
            if (this.type (id) === TYPE_DIR || ((this.kind[id] ?? 0) & PROBE) !== 0) continue;
            const slot = this.slot (this.parent[id] ?? 0);
            let list = filesOf.get (slot);
            if (list === undefined) filesOf.set (slot, list = []);
            list.push (id);
        }
        const slots = [...filesOf.keys ()];
        for (let i = slots.length - 1; i > 0; i--) {
            const j = rng.int (0, i);
            const t = slots[i] ?? 0; slots[i] = slots[j] ?? 0; slots[j] = t;
        }
        const active: number[] = [];
        for (const slot of slots) {
            if (active.length >= 2 * wanted) break;
            for (const id of filesOf.get (slot) ?? []) active.push (id);
        }
        for (let i = 0; i < Math.min (wanted, active.length); i++) {
            const j = rng.int (i, active.length - 1);
            const t = active[i] ?? 0; active[i] = active[j] ?? 0; active[j] = t;
        }
        const backups = this.space.archives - 1;
        this.schedule = Array.from ({ length: this.space.archives + 1 }, () => []);
        let next = 0;
        const take = (n: number, cls: number): number[] => {
            const ids = active.slice (next, next + n);
            next += ids.length;
            for (const id of ids) this.cls[id] = cls;
            return ids;
        };
        // Scheduled events go to archive k in proportion to changedFiles_k, so they fill each archive's budget.
        const cumulative = new Float64Array (backups);
        let weight = 0;
        for (let k = 2; k <= this.space.archives; k++) cumulative[k - 2] = weight += Math.max (1, this.plan.changedFiles[k] ?? 0);
        const pick = (): number => 2 + upperBound (cumulative, rng.next () * weight);
        this.always = take (sizes.always, ALWAYS);
        this.often = take (sizes.often, OFTEN);
        for (const id of take (sizes.once, ONCE)) this.schedule[pick ()]?.push (id);
        for (const id of take (sizes.few, FEW)) {
            const n = Math.min (backups, rng.int (CHANGE_MODEL.fewChanges[0], CHANGE_MODEL.fewChanges[1]));
            const ks = new Set<number> ();
            for (let guard = 0; ks.size < n && guard < 1000; guard++) ks.add (pick ());
            for (let k = 2; ks.size < n; k++) ks.add (k);
            for (const k of ks) this.schedule[k]?.push (id);
        }
    }

    /** Probability with which an `often` file changes in each backup (0.1–0.3, fixed per file). */
    oftenProbability (id: number): number {
        const [lo, hi] = CHANGE_MODEL.oftenProbability;
        return lo + (hi - lo) * hash32 (this.salt, id, 5) / 4294967296;
    }

    /**
     * Truth sample (§6.7): 40 % uniform, 20 % deep, 20 % class files, 20 % "favored" never-class files that
     * deletes, re-creates and subtree operations prefer, plus the long-path probe.
     */
    private chooseSample (rng: Rng, probe: number[]): void {
        const target = Math.min (this.space.truthSample, this.count);
        const depth = (id: number): number => { let d = 0; for (let e = id; e !== NONE; e = this.parent[e] ?? NONE) d++; return d; };
        const depths: number[] = [];
        for (let i = 0; i < 2000; i++) depths.push (depth (rng.int (0, this.count - 1)));
        depths.sort ((a, b) => a - b);
        const deep = Math.max (3, depths[Math.floor (depths.length * 0.75)] ?? 3);
        const add = (id: number): void => { if (id > 0) this.sample.add (id); };
        for (const id of probe) add (id);
        for (let i = 0; i < 0.4 * target; i++) add (rng.int (1, this.count - 1));
        for (let i = 0, tries = 0; i < 0.2 * target && tries < 100 * target; tries++) {
            const id = rng.int (1, this.count - 1);
            if (depth (id) >= deep) { add (id); i++; }
        }
        const classFiles = [...this.always, ...this.often, ...this.schedule.flat ()];
        for (let i = 0; i < 0.2 * target && classFiles.length > 0; i++) add (rng.pick (classFiles));
        for (let i = 0, tries = 0; i < 0.2 * target && tries < 100 * target; tries++) {
            const id = rng.int (1, this.count - 1);
            if (this.type (id) !== TYPE_DIR && this.cls[id] === NEVER && ((this.kind[id] ?? 0) & PROBE) === 0) {
                add (id); this.favored.add (id); i++;
            }
        }
        this.sampleRate = this.sample.size / this.count;
        // Expected single deletes over the run; favored files take about a third of them.
        const ops = CHANGE_MODEL.ops;
        const share = ops.delete / (ops.add + ops.delete + ops.recreateSame + ops.recreateNew + ops.subtree + ops.rename);
        const deletes = Math.max (1, this.plan.budget * 0.33 * share);
        this.favorProbability = Math.min (0.5, Math.max (0.02, this.favored.size / 3 / deletes));
    }

    // ---- one backup ----

    /** Advances the state from archive k-1 to archive k and returns the changes. */
    step (): { changes: ArchiveChanges; stats: StepStats } {
        const k = this.archive + 1;
        const space = this.space;
        const rng = new Rng (space.seed, hash32 (hashString (space.profile.id + '/archive'), k));
        const tPrev = archiveTime (k - 1), tNow = archiveTime (k);
        const newTime = (): number => Math.round (tPrev + 60 + rng.next () * (tNow - tPrev - 120));
        const target = this.plan.changedFiles[k] ?? 0;
        const stats = emptyStats (k, target, this.plan.changedBytes[k] ?? 0);
        const changes: ArchiveChanges = { deleted: [], added: new Set (), modified: new Set () };
        const newSizes = new Map<number, number> ();
        this.pending.clear (); this.relocated.clear (); this.relocatedFrom.clear (); this.touched.clear (); this.dirty.clear ();

        // 1. Class events: always, often draws, scheduled once/few.
        const events: [number, string][] = [];
        for (const id of this.always) events.push ([id, 'always']);
        for (const id of this.often) if (hash32 (this.salt, id, k) / 4294967296 < this.oftenProbability (id)) events.push ([id, 'often']);
        for (const id of this.schedule[k] ?? []) events.push ([id, this.cls[id] === ONCE ? 'once' : 'few']);
        for (const [id, cls] of events) {
            stats.classEvents[cls] = (stats.classEvents[cls] ?? 0) + 1;
            const type = this.type (id);
            if (type === TYPE_FILE && rng.chance (CHANGE_MODEL.touchShare)) {
                stats.touch++;
            } else {
                stats.modify++;
                if (type === TYPE_FILE) newSizes.set (id, this.drawSize (rng));
                else this.setSize (id, linkLength (rng));
            }
            this.mtime[id] = newTime ();
            changes.modified.add (id);
        }

        // 2. Structural operations fill the rest of changedFiles_k, by their shares (credits carry over).
        const ops = CHANGE_MODEL.ops;
        const opSum = ops.add + ops.delete + ops.recreateSame + ops.recreateNew + ops.subtree + ops.rename;
        const rest = Math.max (0, target - events.length);
        const credits = this.credits;
        credits.add += rest * ops.add / opSum;
        credits.delete += rest * ops.delete / opSum;
        credits.recreateSame += rest * ops.recreateSame / opSum;
        credits.recreateNew += rest * ops.recreateNew / opSum;
        credits.subtree = Math.min (credits.subtree + rest * ops.subtree / opSum, 4 * space.subtreeFiles[1]);
        credits.rename = Math.min (credits.rename + rest * ops.rename / opSum, 2 * space.renameFiles[1]);

        let subtreeStats: SubtreeStats | undefined;
        const needStats = (): SubtreeStats => subtreeStats ??= this.subtreeStats ();
        if (k - this.lastRename >= CHANGE_MODEL.renameEvery && credits.rename >= space.renameFiles[0]) {
            const [lo, hi] = space.renameFiles;
            const want = Math.min (credits.rename, rng.logUniform (lo, hi));
            const dir = this.findSubtree (rng, needStats (), lo, Math.max (lo, want * 1.5));
            if (dir !== NONE) {
                const entries = this.renameSubtree (rng, dir, changes);
                credits.rename -= entries;
                stats.rename++; stats.renameEntries += entries;
                this.lastRename = k;
            }
        }
        for (let guard = 0; credits.subtree >= space.subtreeFiles[0] && guard < 50; guard++) {
            const [lo, hi] = space.subtreeFiles;
            const want = Math.max (lo, Math.round (Math.min (credits.subtree, rng.logUniform (lo, hi))));
            let done = 0;
            if (rng.chance (0.5)) {
                const dir = this.findSubtree (rng, needStats (), lo, want);
                if (dir !== NONE) {
                    done = this.deleteSubtree (dir, changes);
                    stats.subtreeDelete++; stats.subtreeDeleteEntries += done;
                }
            }
            if (done === 0) {
                done = this.addSubtree (rng, want, newTime, newSizes, changes);
                if (done === 0) break;
                stats.subtreeAdd++; stats.subtreeAddEntries += done;
            }
            credits.subtree -= done;
        }
        const stepDeleted = new Set<number> ();
        for (; credits.delete >= 1; credits.delete--) {
            const id = this.findVictim (rng);
            if (id === NONE) { credits.delete = 0; break; }
            changes.deleted.push ({ path: this.pathOf (id), type: this.type (id) });
            this.kind[id] = (this.kind[id] ?? 0) | GONE | POOL;
            this.pool.push (id);
            stepDeleted.add (id);
            stats.delete++;
        }
        for (const same of [true, false]) {
            for (; (same ? credits.recreateSame : credits.recreateNew) >= 1; same ? credits.recreateSame-- : credits.recreateNew--) {
                const id = this.findPooled (rng, stepDeleted);
                if (id === NONE) break;
                this.kind[id] = (this.kind[id] ?? 0) & ~(GONE | POOL);
                if (!same) {
                    this.mtime[id] = newTime ();
                    if (this.type (id) === TYPE_FILE) newSizes.set (id, this.drawSize (rng));
                    else this.setSize (id, linkLength (rng));
                    stats.recreateNew++;
                } else stats.recreateSame++;
                changes.added.add (id);
            }
        }
        for (; credits.add >= 1; credits.add--) {
            const parentId = this.findAddParent (rng);
            if (parentId === NONE) { credits.add = 0; break; }
            const type = rng.chance (space.profile.linkShare) ? TYPE_LINK : TYPE_FILE;
            const id = this.addChild (rng, parentId, type);
            this.mtime[id] = newTime ();
            if (type === TYPE_FILE) newSizes.set (id, this.drawSize (rng));
            else this.setSize (id, linkLength (rng));
            changes.added.add (id);
            stats.add++;
        }

        // 3. New sizes are scaled so that their sum matches changedBytes_k.
        let rawSum = 0;
        for (const value of newSizes.values ()) rawSum += value;
        const factor = rawSum > 0 ? stats.changedBytes / rawSum : 0;
        for (const [id, value] of newSizes) this.setSize (id, value * factor);

        // 4. Merge the structure changes into the child lists; record the truth sample.
        this.rebuildChildren (k);
        this.archive = k;
        this.recordTruth (k);
        return { changes, stats };
    }

    private drawSize (rng: Rng): number {
        return rng.chance (this.space.profile.zeroShare) ? 0 : rng.logNormal (this.space.profile.sizeSigma);
    }

    /** True if the entry or one of its ancestors was restructured in this step. */
    private inTouched (id: number): boolean {
        for (let e = id; e !== NONE; e = this.parent[e] ?? NONE) if (this.touched.has (e)) return true;
        return false;
    }
    private markTouched (dir: number): void {
        this.touched.add (dir);
        for (let e = this.parent[dir] ?? NONE; e !== NONE; e = this.parent[e] ?? NONE) this.dirty.add (e);
    }
    private protectedEntry (id: number): boolean { return ((this.kind[id] ?? 0) & PROBE) !== 0; }

    /** Files and class files below every directory (visible entries only), at the start of the step. */
    private subtreeStats (): SubtreeStats {
        const files = new Uint32Array (this.dirCount);
        const blocked = new Uint8Array (this.dirCount);
        const order: number[] = [0];
        for (let i = 0; i < order.length; i++) {
            const slot = order[i] ?? 0;
            this.forEachChild (slot, id => {
                if (!this.visible (id)) return;
                if (this.type (id) === TYPE_DIR) order.push (this.slot (id));
                else {
                    files[slot] = (files[slot] ?? 0) + 1;
                    if (this.cls[id] !== NEVER || this.protectedEntry (id)) blocked[slot] = 1;
                }
            });
        }
        for (let i = order.length - 1; i > 0; i--) {
            const slot = order[i] ?? 0;
            const up = this.slot (this.parent[this.dirEntry[slot] ?? 0] ?? 0);
            files[up] = (files[up] ?? 0) + (files[slot] ?? 0);
            if (blocked[slot] === 1) blocked[up] = 1;
        }
        return { files, blocked, visited: order };
    }

    /** A directory with lo..hi files below, without class files, outside this step's other changes. */
    private findSubtree (rng: Rng, stats: SubtreeStats, lo: number, hi: number): number {
        const fits = (dirId: number): boolean => {
            const slot = this.slot (dirId);
            const n = stats.files[slot] ?? 0;
            return dirId !== 0 && this.visible (dirId) && n >= lo && n <= hi && stats.blocked[slot] === 0
                && !this.protectedEntry (dirId) && !this.dirty.has (dirId) && !this.inTouched (dirId);
        };
        if (this.favored.size > 0 && rng.chance (this.favorProbability)) {
            const favored = [...this.favored];
            for (let attempt = 0; attempt < 10; attempt++) {
                const start = rng.pick (favored);
                if (!this.visible (start)) continue;
                for (let e = this.parent[start] ?? NONE; e !== NONE && e !== 0; e = this.parent[e] ?? NONE) if (fits (e)) return e;
            }
        }
        const candidates: number[] = [];
        for (const slot of stats.visited) {
            const dirId = this.dirEntry[slot] ?? 0;
            if (fits (dirId)) candidates.push (dirId);
        }
        return candidates.length > 0 ? rng.pick (candidates) : NONE;
    }

    /** Marks a subtree as gone; the directory itself keeps its name reserved. Returns the files below. */
    private deleteSubtree (dir: number, changes: ArchiveChanges): number {
        changes.deleted.push ({ path: this.pathOf (dir), type: TYPE_DIR });
        this.markTouched (dir);
        let files = 0;
        const stack = [dir];
        while (stack.length > 0) {
            const id = stack.pop () ?? 0;
            if (!this.visible (id)) continue;
            this.kind[id] = (this.kind[id] ?? 0) | GONE;
            if (this.type (id) === TYPE_DIR) this.forEachChild (this.slot (id), child => stack.push (child));
            else files++;
        }
        return files;
    }

    /** Renames a directory in place or moves it to another directory of the same depth (delete + add). */
    private renameSubtree (rng: Rng, dir: number, changes: ArchiveChanges): number {
        const oldParent = this.parent[dir] ?? 0;
        changes.deleted.push ({ path: this.pathOf (dir), type: TYPE_DIR });
        // The old name stays reserved by a tombstone, so no other entry ever takes over the old path.
        this.markTouched (dir);
        const tomb = this.allocate (TYPE_FILE, oldParent, 0);
        this.kind[tomb] = TYPE_DIR | GONE | TOMB;
        this.sizeLo[tomb] = NONE;
        this.nameSeed[tomb] = this.nameSeed[dir] ?? 0;
        this.nameLen[tomb] = this.nameLen[dir] ?? 1;
        this.mtime[tomb] = this.mtime[dir] ?? 0;
        this.pushPending (this.slot (oldParent), tomb);
        let newParent = oldParent;
        if (rng.chance (0.5)) {
            const depth = this.dirDepth[this.slot (oldParent)] ?? 1;
            const limit = this.pathLength (oldParent);
            for (let attempt = 0; attempt < 50; attempt++) {
                const candidate = this.dirEntry[rng.int (0, this.dirCount - 1)] ?? 0;
                if (candidate === oldParent || !this.visible (candidate) || this.protectedEntry (candidate)) continue;
                if ((this.dirDepth[this.slot (candidate)] ?? 0) !== depth || this.pathLength (candidate) > limit) continue;
                if (this.dirty.has (candidate) || this.inTouched (candidate)) continue;
                let inside = false;
                for (let e = candidate; e !== NONE; e = this.parent[e] ?? NONE) if (e === dir) inside = true;
                if (!inside) { newParent = candidate; break; }
            }
        }
        this.relocated.add (dir);
        this.relocatedFrom.add (this.slot (oldParent));
        this.parent[dir] = newParent;
        this.nameSeed[dir] = this.freeSeed (rng, this.slot (newParent), TYPE_DIR, this.nameLen[dir] ?? 1, dir);
        this.pushPending (this.slot (newParent), dir);
        for (let e = newParent; e !== NONE; e = this.parent[e] ?? NONE) this.dirty.add (e);
        let files = 0;
        const stack = [dir];
        while (stack.length > 0) {
            const id = stack.pop () ?? 0;
            if (!this.visible (id)) continue;
            changes.added.add (id);
            if (this.type (id) === TYPE_DIR) this.forEachChild (this.slot (id), child => stack.push (child));
            else files++;
        }
        return files;
    }

    /** Adds a new directory with about n files (and a few subdirectories) below a random directory. */
    private addSubtree (rng: Rng, n: number, newTime: () => number, newSizes: Map<number, number>, changes: ArchiveChanges): number {
        const profile = this.space.profile;
        const maxDirDepth = profile.maxDepth - 1;
        let parentId = NONE;
        for (let attempt = 0; attempt < 50 && parentId === NONE; attempt++) {
            const candidate = this.dirEntry[rng.int (0, this.dirCount - 1)] ?? 0;
            const slot = this.slot (candidate);
            if (!this.visible (candidate) || this.protectedEntry (candidate) || (this.dirDepth[slot] ?? 0) >= maxDirDepth) continue;
            if (this.pathLength (candidate) > DIR_PATH_LIMIT - 2 * maxDirDepth - 64) continue;
            parentId = candidate;
        }
        if (parentId === NONE) return 0;
        const top = this.addChild (rng, parentId, TYPE_DIR);
        this.mtime[top] = newTime ();
        this.markTouched (top);
        const dirs = [top];
        const extra = profile.leafFilesOnly ? 0 : Math.floor (n / 20);
        for (let i = 0; i < extra; i++) {
            const up = rng.pick (dirs);
            if ((this.dirDepth[this.slot (up)] ?? 0) >= maxDirDepth) continue;
            const id = this.addChild (rng, up, TYPE_DIR);
            this.mtime[id] = newTime ();
            dirs.push (id);
        }
        for (let i = 0; i < n; i++) {
            const type = rng.chance (profile.linkShare) ? TYPE_LINK : TYPE_FILE;
            const id = this.addChild (rng, rng.pick (dirs), type);
            this.mtime[id] = newTime ();
            if (type === TYPE_FILE) newSizes.set (id, this.drawSize (rng));
            else this.setSize (id, linkLength (rng));
            changes.added.add (id);
        }
        for (const id of dirs) changes.added.add (id);
        return n;
    }

    /** A visible never-class file or link outside this step's restructured subtrees. */
    private findVictim (rng: Rng): number {
        const ok = (id: number): boolean => this.visible (id) && this.type (id) !== TYPE_DIR && this.cls[id] === NEVER
            && !this.protectedEntry (id) && !this.inTouched (id);
        if (this.favored.size > 0 && rng.chance (this.favorProbability)) {
            const favored = [...this.favored];
            for (let attempt = 0; attempt < 10; attempt++) {
                const id = rng.pick (favored);
                if (ok (id)) return id;
            }
        }
        for (let attempt = 0; attempt < 200; attempt++) {
            const id = rng.int (1, this.count - 1);
            if (ok (id)) return id;
        }
        return NONE;
    }

    /** A deleted single file whose directory still exists (not deleted in this step). */
    private findPooled (rng: Rng, stepDeleted: Set<number>): number {
        const ok = (id: number): boolean => ((this.kind[id] ?? 0) & POOL) !== 0 && !stepDeleted.has (id)
            && this.visible (this.parent[id] ?? 0) && !this.inTouched (id);
        let index = -1;
        // Which deleted file comes back is arbitrary; favored (sampled) ones make re-creations visible in the truth.
        if (rng.chance (0.75)) {
            const favored: number[] = [];
            this.pool.forEach ((id, i) => { if (this.favored.has (id) && ok (id)) favored.push (i); });
            if (favored.length > 0) index = rng.pick (favored);
        }
        for (let attempt = 0; attempt < 20 && index < 0 && this.pool.length > 0; attempt++) {
            const i = rng.int (0, this.pool.length - 1);
            if (ok (this.pool[i] ?? 0)) index = i;
        }
        if (index < 0) return NONE;
        const id = this.pool[index] ?? 0;
        this.pool[index] = this.pool[this.pool.length - 1] ?? 0;
        this.pool.pop ();
        return id;
    }

    /** The directory of a random visible file (so new files go where files are), outside the probe. */
    private findAddParent (rng: Rng): number {
        for (let attempt = 0; attempt < 200; attempt++) {
            const id = rng.int (1, this.count - 1);
            if (!this.visible (id) || this.type (id) === TYPE_DIR) continue;
            const parentId = this.parent[id] ?? 0;
            if (this.visible (parentId) && !this.protectedEntry (parentId)) return parentId;
        }
        return NONE;
    }

    private pushPending (slot: number, id: number): void {
        let list = this.pending.get (slot);
        if (list === undefined) this.pending.set (slot, list = []);
        list.push (id);
    }

    /** Creates a new entry with a name that is unique in the directory (also among deleted names). */
    private addChild (rng: Rng, parentId: number, type: number): number {
        const profile = this.space.profile;
        const pslot = this.slot (parentId);
        const depth = (this.dirDepth[pslot] ?? 1) + 1;
        const plen = this.pathLength (parentId);
        const cap = type === TYPE_DIR
            ? Math.min (MAX_NAME, DIR_PATH_LIMIT - 2 * (profile.maxDepth - 1 - depth) - plen - 1)
            : Math.min (MAX_NAME, MAX_PATH - plen - 1);
        const len = nameLength (rng, type === TYPE_DIR ? profile.dirNames : profile.fileNames, Math.max (1, cap));
        const id = this.allocate (type, parentId, depth);
        this.nameLen[id] = len;
        this.nameSeed[id] = this.freeSeed (rng, pslot, type, len, id);
        this.pushPending (pslot, id);
        if (rng.chance (this.sampleRate)) this.sample.add (id);
        return id;
    }

    /** A name seed whose name differs from every other name in the directory (siblings of equal length are compared). */
    private freeSeed (rng: Rng, slot: number, type: number, len: number, self: number): number {
        const siblings: number[] = [];
        this.forEachChild (slot, id => { if (id !== self && this.nameLen[id] === len) siblings.push (id); });
        for (let attempt = 0; ; attempt++) {
            const seed = rng.u32 ();
            const candidate = Buffer.from (this.names.view (type, seed, len));
            let clash = false;
            for (const id of siblings) {
                const other = this.names.view (this.type (id), this.nameSeed[id] ?? 0, len);
                if (candidate.equals (other)) { clash = true; break; }
            }
            if (!clash) return seed;
            if (attempt > 64) throw new Error ('no free name in directory ' + this.pathOf (this.dirEntry[slot] ?? 0));
        }
    }

    /** Merges the step's new and moved children into the CSR lists; new entries land at pseudo-random positions. */
    private rebuildChildren (k: number): void {
        const dirs = this.dirCount;
        let total = this.children.length;
        for (const list of this.pending.values ()) total += list.length;
        const start = new Uint32Array (dirs + 1);
        const list = new Uint32Array (Math.max (1, total));
        let p = 0;
        for (let slot = 0; slot < dirs; slot++) {
            start[slot] = p;
            const from = slot + 1 < this.childStart.length ? this.childStart[slot] ?? 0 : 0;
            const to = slot + 1 < this.childStart.length ? this.childStart[slot + 1] ?? 0 : 0;
            const added = this.pending.get (slot);
            if (added === undefined && !this.relocatedFrom.has (slot)) {
                list.set (this.children.subarray (from, to), p);
                p += to - from;
                continue;
            }
            if (added === undefined) {
                for (let i = from; i < to; i++) {
                    const id = this.children[i] ?? 0;
                    if (!this.relocated.has (id)) list[p++] = id;
                }
                continue;
            }
            const old: number[] = [];
            for (let i = from; i < to; i++) {
                const id = this.children[i] ?? 0;
                if (!this.relocated.has (id)) old.push (id);
            }
            const placed = added.map (id => ({ id, at: hash32 (this.salt, id, k) % (old.length + 1) }));
            placed.sort ((a, b) => a.at - b.at || a.id - b.id);
            let j = 0;
            for (let i = 0; i <= old.length; i++) {
                while (j < placed.length && (placed[j]?.at ?? 0) === i) list[p++] = placed[j++]?.id ?? 0;
                if (i < old.length) list[p++] = old[i] ?? 0;
            }
        }
        start[dirs] = p;
        this.childStart = start;
        this.children = list.subarray (0, p);
        this.pending.clear ();
        this.relocated.clear ();
        this.relocatedFrom.clear ();
    }

    // ---- truth ----

    /** Records presence, version starts and latest metadata of every sampled entry in archive k. */
    recordTruth (k: number): void {
        for (const id of this.sample) {
            if (!this.visible (id)) continue;
            const path = this.pathOf (id);
            const type = this.type (id);
            let record = this.truth.get (path);
            if (record === undefined) {
                record = { path, id, type, cls: this.cls[id] ?? 0, archives: [], versions: [], size: null, mtime: null, link: null };
                this.truth.set (path, record);
            }
            const size = type === TYPE_FILE ? this.size (id) : null;
            // As tree.js stores it: size and mtime for files, only the target for links.
            const mtime = type === TYPE_FILE ? (this.mtime[id] ?? 0) * 1000 : null;
            const link = type === TYPE_LINK ? this.linkTarget (id) : null;
            const last = record.archives[record.archives.length - 1];
            // tree.js: a new version where (size, mtime, link) differ from the last stored ones; directories: presence runs.
            const fresh = type === TYPE_DIR ? last !== k - 1 : last === undefined || record.size !== size || record.mtime !== mtime || record.link !== link;
            if (fresh) record.versions.push (k);
            record.archives.push (k);
            record.size = size; record.mtime = mtime; record.link = link;
        }
    }

    /** Visible entries per type (for --describe and checks). */
    counts (): { files: number; links: number; dirs: number } {
        let files = 0, links = 0, dirs = 0;
        for (let id = 0; id < this.count; id++) {
            if (!this.visible (id)) continue;
            const type = this.type (id);
            if (type === TYPE_FILE) files++; else if (type === TYPE_LINK) links++; else dirs++;
        }
        return { files, links, dirs };
    }

    /** Name of archive k of this space. */
    archiveName (k: number): string { return archiveName (this.space.profile.id, k); }

    // ---- checkpoints ----

    /** Typed arrays and JSON state for a checkpoint. */
    snapshot (): { arrays: Record<string, Uint8Array | Uint32Array>; json: object } {
        const n = this.count, d = this.dirCount;
        return {
            arrays: {
                parent: this.parent.subarray (0, n), nameSeed: this.nameSeed.subarray (0, n), nameLen: this.nameLen.subarray (0, n),
                sizeLo: this.sizeLo.subarray (0, n), sizeHi: this.sizeHi.subarray (0, n), mtime: this.mtime.subarray (0, n),
                kind: this.kind.subarray (0, n), cls: this.cls.subarray (0, n), dirEntry: this.dirEntry.subarray (0, d),
                dirDepth: this.dirDepth.subarray (0, d), childStart: this.childStart, children: this.children
            },
            json: {
                archive: this.archive, count: n, dirCount: d, always: this.always, often: this.often, schedule: this.schedule,
                pool: this.pool, credits: this.credits, lastRename: this.lastRename, sample: [...this.sample], favored: [...this.favored],
                sampleRate: this.sampleRate, favorProbability: this.favorProbability, truth: [...this.truth.values ()]
            }
        };
    }

    /** Restores a snapshot (the space options must be the same). */
    restore (arrays: Record<string, Buffer>, json: CheckpointJson): void {
        const u32 = (name: string): Uint32Array => {
            const buf = arrays[name];
            if (buf === undefined) throw new Error ('checkpoint lacks ' + name);
            const copy = new Uint32Array (buf.length / 4);
            new Uint8Array (copy.buffer).set (buf);
            return copy;
        };
        const u8 = (name: string): Uint8Array => {
            const buf = arrays[name];
            if (buf === undefined) throw new Error ('checkpoint lacks ' + name);
            return new Uint8Array (buf);
        };
        this.count = json.count; this.dirCount = json.dirCount;
        this.parent = u32 ('parent'); this.nameSeed = u32 ('nameSeed'); this.nameLen = u8 ('nameLen');
        this.sizeLo = u32 ('sizeLo'); this.sizeHi = u8 ('sizeHi'); this.mtime = u32 ('mtime'); this.kind = u8 ('kind'); this.cls = u8 ('cls');
        this.dirEntry = u32 ('dirEntry'); this.dirDepth = u8 ('dirDepth'); this.childStart = u32 ('childStart'); this.children = u32 ('children');
        this.archive = json.archive; this.always = json.always; this.often = json.often; this.schedule = json.schedule;
        this.pool = json.pool; this.credits = json.credits; this.lastRename = json.lastRename;
        this.sample = new Set (json.sample); this.favored = new Set (json.favored);
        this.sampleRate = json.sampleRate; this.favorProbability = json.favorProbability;
        this.truth = new Map (json.truth.map (record => [record.path, record]));
    }
}

/** The JSON part of a checkpoint. */
export interface CheckpointJson {
    archive: number; count: number; dirCount: number; always: number[]; often: number[]; schedule: number[][]; pool: number[];
    credits: MockState['credits']; lastRename: number; sample: number[]; favored: number[]; sampleRate: number;
    favorProbability: number; truth: TruthPath[];
}

interface SubtreeStats { files: Uint32Array; blocked: Uint8Array; visited: number[]; }

/** A 32-bit key of a name (FNV-1a); equal keys count as a clash, which only costs a redraw. */
function nameKey (bytes: Uint8Array): number {
    let h = 0x811c9dc5 ^ bytes.length;
    for (let i = 0; i < bytes.length; i++) h = Math.imul (h ^ (bytes[i] ?? 0), 0x01000193);
    return h >>> 0;
}

/** Symlink target lengths: mostly short, a tail to 4095 bytes. */
function linkLength (rng: Rng): number {
    const u = rng.next ();
    if (u < 0.8) return rng.int (5, 60);
    if (u < 0.99) return Math.round (rng.logUniform (60, 1000));
    return Math.round (rng.logUniform (1000, MAX_PATH));
}

/** Index of the first element greater than x in an ascending array. */
function upperBound (array: Float64Array, x: number): number {
    let lo = 0, hi = array.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((array[mid] ?? 0) > x) hi = mid; else lo = mid + 1;
    }
    return lo;
}

/** Integer counts proportional to shares that sum exactly to total. */
function largestRemainder (shares: number[], total: number): number[] {
    const exact = shares.map (s => s * total);
    const counts = exact.map (Math.floor);
    let left = total - counts.reduce ((a, b) => a + b, 0);
    const order = exact.map ((x, i) => ({ i, r: x - Math.floor (x) })).sort ((a, b) => b.r - a.r || a.i - b.i);
    for (let j = 0; left > 0 && order.length > 0; j = (j + 1) % order.length, left--) {
        const i = order[j]?.i ?? 0;
        counts[i] = (counts[i] ?? 0) + 1;
    }
    return counts;
}
