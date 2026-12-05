// Space profiles and the change model of VALIDATE_SQLITE_FOR_INDEX.md §6.2–§6.4.
import { Rng, hashString } from './mock-random';

export type SpaceId = 'S1' | 'S2' | 'S3' | 'S4';
export const SPACE_IDS: readonly SpaceId[] = ['S1', 'S2', 'S3', 'S4'];
export type NameStyle = 'research' | 'projects' | 'home' | 'mail';

/** Byte-length distribution of names: log-normal around a median, clamped. */
export interface LengthModel { min: number; max: number; median: number; sigma: number; }

/** The full-scale description of one space (§6.2). */
export interface SpaceProfile {
    id: SpaceId;
    title: string;
    /** Top-level directory, the first line of every listing. */
    root: string;
    style: NameStyle;
    totalBytes: number;
    files: number;
    dirs: number;
    /** Maximum number of path components, including the file name. */
    maxDepth: number;
    /** Directory depths (root = 1): Gaussian rise up to the mode, exponential tail after it. */
    depthMode: number; depthWidth: number; depthTail: number;
    fileNames: LengthModel;
    dirNames: LengthModel;
    /** Share of files with names at the 255-byte limit (at least two per space). */
    maxNameShare: number;
    /** Log-normal shape of file sizes; sizes are scaled so that their sum is totalBytes. */
    sizeSigma: number;
    zeroShare: number;
    linkShare: number;
    /** Share of the directories without subdirectories that get no files (empty directories). */
    emptyLeafShare: number;
    /** Files only in directories without subdirectories (maildir). */
    leafFilesOnly: boolean;
    /** Pareto tail index of subdirectories per directory and of files per directory. */
    fanoutAlpha: number;
    fileAlpha: number;
    /** Explicit wide directories (entries at full scale). */
    wide: number[];
    /** Rare names with trailing spaces, line breaks, quotes and backslashes. */
    oddNameShare: number;
}

const TB = 1e12;

export const PROFILES: Record<SpaceId, SpaceProfile> = {
    S1: {
        id: 'S1', title: 'research', root: 'research', style: 'research', totalBytes: 10 * TB, files: 100_000, dirs: 2_000,
        maxDepth: 6, depthMode: 4, depthWidth: 1, depthTail: 0.6,
        fileNames: { min: 20, max: 120, median: 44, sigma: 0.35 }, dirNames: { min: 4, max: 60, median: 16, sigma: 0.4 },
        maxNameShare: 0.0005, sizeSigma: 2.0, zeroShare: 0.005, linkShare: 0.002, emptyLeafShare: 0.03,
        leafFilesOnly: false, fanoutAlpha: 1.3, fileAlpha: 1.2, wide: [5_000, 3_000], oddNameShare: 0
    },
    S2: {
        id: 'S2', title: 'projects', root: 'projects', style: 'projects', totalBytes: 6 * TB, files: 5_000_000, dirs: 300_000,
        maxDepth: 15, depthMode: 6, depthWidth: 2, depthTail: 1.5,
        fileNames: { min: 4, max: 80, median: 16, sigma: 0.5 }, dirNames: { min: 2, max: 40, median: 9, sigma: 0.5 },
        maxNameShare: 0.00005, sizeSigma: 2.5, zeroShare: 0.02, linkShare: 0.01, emptyLeafShare: 0.05,
        leafFilesOnly: false, fanoutAlpha: 1.2, fileAlpha: 1.2, wide: [20_000, 10_000], oddNameShare: 0
    },
    S3: {
        id: 'S3', title: 'home', root: 'home', style: 'home', totalBytes: 4 * TB, files: 20_000_000, dirs: 1_500_000,
        maxDepth: 30, depthMode: 7, depthWidth: 2.5, depthTail: 3,
        fileNames: { min: 1, max: 255, median: 13, sigma: 0.7 }, dirNames: { min: 1, max: 255, median: 9, sigma: 0.7 },
        maxNameShare: 0.00005, sizeSigma: 2.5, zeroShare: 0.05, linkShare: 0.03, emptyLeafShare: 0.08,
        leafFilesOnly: false, fanoutAlpha: 1.15, fileAlpha: 1.1, wide: [50_000, 20_000, 10_000], oddNameShare: 0.0005
    },
    S4: {
        id: 'S4', title: 'mail', root: 'mail', style: 'mail', totalBytes: 2 * TB, files: 50_000_000, dirs: 200_000,
        maxDepth: 6, depthMode: 5, depthWidth: 0.7, depthTail: 0.4,
        fileNames: { min: 40, max: 70, median: 54, sigma: 0.08 }, dirNames: { min: 3, max: 30, median: 8, sigma: 0.4 },
        maxNameShare: 0.000001, sizeSigma: 1.5, zeroShare: 0, linkShare: 0.0005, emptyLeafShare: 0.02,
        leafFilesOnly: true, fanoutAlpha: 1.3, fileAlpha: 1.05, wide: [200_000, 180_000, 150_000, 120_000, 100_000, 100_000, 80_000], oddNameShare: 0
    }
};

/** The change model of §6.3 (full-scale values) and the class shares of §6.4. */
export const CHANGE_MODEL = {
    changedFiles: [100, 20_000] as const,
    changedBytes: [100e6, 10e9] as const,
    /** modify : touch within class events (§6.3: 70 % : 5 %). */
    touchShare: 5 / 75,
    /** Shares of the structural budget (§6.3: add 12, delete 6, re-create 1 + 1, subtree add/delete 3, rename 2). */
    ops: { add: 12, delete: 6, recreateSame: 1, recreateNew: 1, subtree: 3, rename: 2 },
    subtreeFiles: [10, 2_000] as const,
    renameFiles: [100, 5_000] as const,
    renameEvery: 10,
    classes: { once: 0.40, few: 0.20, often: 0.05, always: 0.02 },
    fewChanges: [2, 5] as const,
    oftenProbability: [0.1, 0.3] as const,
    alwaysFiles: [20, 100] as const,
    /** Class files are capped to this share of all files (S1 has fewer files than change events). */
    maxClassShare: 0.25
};

/** Options that select and scale a space. */
export interface SpaceOptions {
    space: SpaceId;
    seed: number;
    archives: number;
    /** Multiplies files, directories, bytes and change counts. */
    scale: number;
    /** Multiplies change counts only (defaults to scale); smoke tests use it to get structural operations at tiny scales. */
    changeScale?: number;
    /** Materialize profile: sizes capped at this many bytes, no names that Borg patterns cannot reproduce, no 4 KB paths. */
    sizeCap?: number;
    /** Number of truth paths (default 10 000 × scale, at least 100). */
    truthSample?: number;
}

/** A space after scaling: counts are integers. */
export interface ScaledSpace {
    profile: SpaceProfile;
    seed: number;
    archives: number;
    scale: number;
    changeScale: number;
    files: number;
    dirs: number;
    totalBytes: number;
    wide: number[];
    sizeCap: number;
    materialize: boolean;
    truthSample: number;
    subtreeFiles: [number, number];
    renameFiles: [number, number];
}

/** Applies --scale and the other options to a profile. */
export function scaleSpace (options: SpaceOptions): ScaledSpace {
    const profile = PROFILES[options.space];
    const scale = options.scale;
    const changeScale = options.changeScale ?? scale;
    const files = Math.max (20, Math.round (profile.files * scale));
    const dirs = Math.max (6, Math.min (Math.round (profile.dirs * scale), Math.floor (files / 2)));
    const wide = profile.wide.map (n => Math.round (n * scale)).filter (n => n >= 20 && n < files / 4);
    const subLo = Math.max (3, Math.round (CHANGE_MODEL.subtreeFiles[0] * changeScale));
    const renLo = Math.max (5, Math.round (CHANGE_MODEL.renameFiles[0] * changeScale));
    return {
        profile, seed: options.seed, archives: options.archives, scale, changeScale, files, dirs,
        totalBytes: profile.totalBytes * scale, wide,
        sizeCap: options.sizeCap ?? 2 ** 40 - 1, materialize: options.sizeCap !== undefined,
        truthSample: options.truthSample ?? Math.max (100, Math.round (10_000 * scale)),
        subtreeFiles: [subLo, Math.max (subLo * 6, Math.round (CHANGE_MODEL.subtreeFiles[1] * changeScale))],
        renameFiles: [renLo, Math.max (renLo * 8, Math.round (CHANGE_MODEL.renameFiles[1] * changeScale))]
    };
}

/** Per-archive change targets (index k = archive number, 1-based; archive 1 is the initial state). */
export interface ChangePlan {
    changedFiles: number[];
    changedBytes: number[];
    budget: number;
}

/** Draws changedFiles_k and changedBytes_k (§6.3) for every archive; independent of the tree. */
export function changePlan (space: ScaledSpace): ChangePlan {
    const rng = new Rng (space.seed, hashString (space.profile.id + '/plan'));
    const changedFiles = [0, 0], changedBytes = [0, 0];
    let budget = 0;
    for (let k = 2; k <= space.archives; k++) {
        const files = rng.round (rng.logUniform (CHANGE_MODEL.changedFiles[0], CHANGE_MODEL.changedFiles[1]) * space.changeScale);
        const bytes = Math.round (rng.logUniform (CHANGE_MODEL.changedBytes[0], CHANGE_MODEL.changedBytes[1]) * space.scale);
        changedFiles.push (files);
        changedBytes.push (bytes);
        budget += files;
    }
    return { changedFiles, changedBytes, budget };
}

/** Number of files per change-frequency class (§6.4), derived from the change budget. */
export interface ClassSizes { once: number; few: number; often: number; always: number; capped: boolean; }

/** Derives the class sizes from the budget B = Σ changedFiles_k. */
export function classSizes (space: ScaledSpace, plan: ChangePlan): ClassSizes {
    const backups = space.archives - 1;
    if (backups < 1) return { once: 0, few: 0, often: 0, always: 0, capped: false };
    const B = plan.budget;
    const c = CHANGE_MODEL.classes;
    const lo = Math.max (1, Math.round (CHANGE_MODEL.alwaysFiles[0] * space.changeScale));
    const hi = Math.max (lo, Math.round (CHANGE_MODEL.alwaysFiles[1] * space.changeScale));
    const always = Math.min (hi, Math.max (lo, Math.round (c.always * B / backups)));
    let fewMean = 0;
    for (let n = CHANGE_MODEL.fewChanges[0]; n <= CHANGE_MODEL.fewChanges[1]; n++) fewMean += Math.min (n, backups);
    fewMean /= CHANGE_MODEL.fewChanges[1] - CHANGE_MODEL.fewChanges[0] + 1;
    const oftenMean = (CHANGE_MODEL.oftenProbability[0] + CHANGE_MODEL.oftenProbability[1]) / 2 * backups;
    let once = c.once * B, few = c.few * B / fewMean, often = c.often * B / oftenMean;
    const limit = CHANGE_MODEL.maxClassShare * space.files - always;
    const capped = once + few + often > limit;
    if (capped) {
        const f = Math.max (0, limit) / (once + few + often);
        once *= f; few *= f; often *= f;
    }
    return { once: Math.round (once), few: Math.round (few), often: Math.round (often), always, capped };
}

/** Archive name of archive k (1-based): daily at 03:00 UTC from the start date, so tree.js parses it. */
export function archiveName (space: SpaceId, k: number, start = Date.UTC (2026, 0, 1)): string {
    const day = new Date (start + (k - 1) * 86_400_000);
    return `${space}-${day.toISOString ().slice (0, 10)}-030000`;
}
/** Seconds since the epoch at which archive k is taken. */
export function archiveTime (k: number, start = Date.UTC (2026, 0, 1)): number {
    return (start + (k - 1) * 86_400_000) / 1000 + 3 * 3600;
}
