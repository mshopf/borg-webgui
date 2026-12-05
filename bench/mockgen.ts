// Mock data generator (VALIDATE_SQLITE_FOR_INDEX.md §6): Borg listings, change lists and ground truth
// for the spaces S1–S4 without creating files or running Borg. See bench/README.md.
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { CHANGE_MODEL, PROFILES, SPACE_IDS, archiveName, changePlan, classSizes, scaleSpace } from './mock-space';
import type { SpaceId, SpaceOptions } from './mock-space';
import { MockState } from './mock-state';
import type { StepStats } from './mock-state';
import { changeChunks, changeRecords, listingChunks, truthChunks } from './mock-listing';
import type { ChangeRecord, ListingCounts } from './mock-listing';
import { COMPRESSIONS, discard, listingSuffix, loadCheckpoint, saveCheckpoint, waitForRoom, writeAtomic } from './mock-output';
import type { CheckpointIdentity, Compression } from './mock-output';
import { Materializer, listingRecords } from './mock-materialize';

/** Options of a generator run (the CLI flags). */
export interface GeneratorOptions extends SpaceOptions {
    /** Directory for listings (and change lists). */
    out?: string;
    /** Also write NAME.changes.json[.gz|.zst] for archives 2…N. */
    changes?: boolean;
    /** Truth file, rewritten after every archive. */
    truth?: string;
    checkpoint?: string;
    checkpointEvery?: number;
    /** Wait until fewer than this many listing files are in `out` before writing the next archive. */
    keep?: number;
    compress?: Compression;
    /** Keep a real directory tree equal to the current archive (S2 profile, sizes capped at 4 KiB). */
    materialize?: string;
    /** Progress lines on stderr. */
    verbose?: boolean;
}

/** What one archive produced. */
export interface ArchiveReport {
    archive: number;
    name: string;
    listing: string | null;
    changes: string | null;
    counts: ListingCounts;
    written: number;
    changeRecords: { add: number; modify: number; delete: number };
    stats: StepStats | null;
    ms: { step: number; listing: number; changes: number; truth: number; checkpoint: number; materialize: number; wait: number };
}

/** Hooks for tests and harnesses that drive the generator in-process. */
export interface GeneratorHooks {
    /** Called after archive k is complete (files renamed into place, materialized tree updated). */
    afterArchive? (report: ArchiveReport, state: MockState): Promise<void> | void;
}

function identity (state: MockState): CheckpointIdentity {
    const s = state.space;
    return { space: s.profile.id, seed: s.seed, scale: s.scale, changeScale: s.changeScale, archives: s.archives, sizeCap: s.sizeCap, truthSample: s.truthSample };
}

function scaled (options: GeneratorOptions): SpaceOptions {
    return { ...options, sizeCap: options.materialize !== undefined ? options.sizeCap ?? 4096 : options.sizeCap };
}

/** Runs the generator: one archive at a time, resumable from checkpoints. */
export async function runGenerator (options: GeneratorOptions, hooks: GeneratorHooks = {}): Promise<{ state: MockState; reports: ArchiveReport[] }> {
    const state = new MockState (scaleSpace (scaled (options)));
    const compress = options.compress ?? 'none';
    const reports: ArchiveReport[] = [];
    if (options.out !== undefined) fs.mkdirSync (options.out, { recursive: true });
    const materializer = options.materialize !== undefined ? new Materializer (options.materialize) : undefined;
    if (materializer !== undefined) fs.mkdirSync (materializer.dir, { recursive: true });

    const resumed = options.checkpoint !== undefined ? loadCheckpoint (options.checkpoint, state, identity (state)) : 0;
    if (resumed === 0) {
        const t = performance.now ();
        state.build ();
        if (options.verbose) process.stderr.write (JSON.stringify ({ built: state.space.profile.id, entries: state.count, ms: Math.round (performance.now () - t) }) + '\n');
    }
    for (let k = resumed > 0 ? resumed + 1 : 1; k <= state.space.archives; k++) {
        const ms = { step: 0, listing: 0, changes: 0, truth: 0, checkpoint: 0, materialize: 0, wait: 0 };
        let t = performance.now ();
        let stats: StepStats | null = null;
        let records: ChangeRecord[] = [];
        if (k > 1) {
            const result = state.step ();
            stats = result.stats;
            if (options.changes === true || materializer !== undefined) records = changeRecords (state, result.changes);
        }
        ms.step = performance.now () - t;

        t = performance.now ();
        if (options.out !== undefined && options.keep !== undefined && options.keep > 0) await waitForRoom (options.out, state.space.profile.id, options.keep);
        ms.wait = performance.now () - t;

        t = performance.now ();
        if (materializer !== undefined) {
            if (k === 1) materializer.initial (state.rootName, listingRecords (listingChunks (state)));
            else for (const record of records) materializer.apply (record);
        }
        ms.materialize = performance.now () - t;

        const name = archiveName (state.space.profile.id, k);
        let changesFile: string | null = null;
        t = performance.now ();
        if (options.out !== undefined && options.changes === true && k > 1) {
            changesFile = path.join (options.out, name + '.changes' + listingSuffix (compress));
            await writeAtomic (changesFile, changeChunks (records), compress);
        }
        ms.changes = performance.now () - t;

        t = performance.now ();
        const counts: ListingCounts = { lines: 0, bytes: 0, files: 0, links: 0, dirs: 0, fileBytes: 0 };
        let listing: string | null = null, written = 0;
        if (options.out !== undefined) {
            listing = path.join (options.out, name + listingSuffix (compress));
            written = (await writeAtomic (listing, listingChunks (state, counts), compress)).written;
        }
        ms.listing = performance.now () - t;

        t = performance.now ();
        if (options.truth !== undefined) await writeAtomic (options.truth, truthChunks (state), 'none');
        ms.truth = performance.now () - t;

        t = performance.now ();
        if (options.checkpoint !== undefined && (k % (options.checkpointEvery ?? 1) === 0 || k === state.space.archives)) {
            saveCheckpoint (options.checkpoint, state, identity (state));
        }
        ms.checkpoint = performance.now () - t;

        const changeCounts = { add: 0, modify: 0, delete: 0 };
        for (const record of records) changeCounts[record.op]++;
        const report: ArchiveReport = { archive: k, name, listing, changes: changesFile, counts, written, changeRecords: changeCounts, stats, ms };
        for (const key of Object.keys (ms) as (keyof typeof ms)[]) ms[key] = Math.round (ms[key]);
        reports.push (report);
        if (options.verbose) process.stderr.write (JSON.stringify ({ archive: k, name, lines: counts.lines, bytes: counts.bytes, written, changes: changeCounts, ms }) + '\n');
        await hooks.afterArchive?.(report, state);
    }
    return { state, reports };
}

/** Space parameters, change plan and class sizes without building the tree (--describe). */
export function describe (options: SpaceOptions): object {
    const space = scaleSpace (options);
    const plan = changePlan (space);
    const classes = classSizes (space, plan);
    const per = plan.changedFiles.slice (2);
    const bytes = plan.changedBytes.slice (2);
    const profile = space.profile;
    const entries = space.files + space.dirs;
    const pathBytes = profile.depthMode * (profile.dirNames.median + 1) + profile.fileNames.median;
    return {
        space: profile.id, title: profile.title, root: profile.root, seed: space.seed, scale: space.scale, changeScale: space.changeScale,
        archives: space.archives,
        files: space.files, dirs: space.dirs, totalBytes: space.totalBytes, maxDepth: profile.maxDepth,
        names: { files: profile.fileNames, dirs: profile.dirNames, style: profile.style },
        sizes: { lognormalSigma: profile.sizeSigma, zeroShare: profile.zeroShare, cap: space.sizeCap },
        linkShare: profile.linkShare, emptyLeafShare: profile.emptyLeafShare, wideDirectories: space.wide,
        changes: {
            budget: plan.budget,
            changedFilesPerArchive: per.length > 0 ? { min: Math.min (...per), max: Math.max (...per), mean: Math.round (plan.budget / per.length) } : null,
            changedBytesPerArchive: bytes.length > 0 ? { min: Math.min (...bytes), max: Math.max (...bytes) } : null,
            operationShares: CHANGE_MODEL.ops, subtreeFiles: space.subtreeFiles, renameFiles: space.renameFiles, renameEvery: CHANGE_MODEL.renameEvery
        },
        classes,
        truthSample: space.truthSample,
        estimates: {
            listingBytesPerArchive: Math.round (entries * (110 + pathBytes + 6)),
            stateBytes: Math.round (entries * 25),
            checkpointBytes: Math.round (entries * 25)
        }
    };
}

/** Measures generation speed without writing files (--throughput). */
export async function throughput (options: SpaceOptions & { compress?: Compression }): Promise<object> {
    const state = new MockState (scaleSpace (options));
    const before = process.memoryUsage ();
    let t = performance.now ();
    state.build ();
    const buildMs = performance.now () - t;
    const after = process.memoryUsage ();
    const archives: object[] = [];
    let lines = 0, bytes = 0, ms = 0;
    for (let k = 1; k <= state.space.archives; k++) {
        let stepMs = 0;
        if (k > 1) { t = performance.now (); state.step (); stepMs = performance.now () - t; }
        const counts: ListingCounts = { lines: 0, bytes: 0, files: 0, links: 0, dirs: 0, fileBytes: 0 };
        t = performance.now ();
        await discard (listingChunks (state, counts), 'none');
        const encodeMs = performance.now () - t;
        let compressed: object | undefined;
        if (options.compress !== undefined && options.compress !== 'none') {
            t = performance.now ();
            const result = await discard (listingChunks (state), options.compress);
            const c = performance.now () - t;
            compressed = { ms: Math.round (c), written: result.written, linesPerSecond: Math.round (counts.lines / c * 1000) };
        }
        lines += counts.lines; bytes += counts.bytes; ms += encodeMs;
        archives.push ({
            archive: k, lines: counts.lines, bytes: counts.bytes, stepMs: Math.round (stepMs), encodeMs: Math.round (encodeMs),
            linesPerSecond: Math.round (counts.lines / encodeMs * 1000), mbPerSecond: Math.round (counts.bytes / encodeMs / 1000), compressed
        });
    }
    const memory = process.memoryUsage ();
    return {
        space: state.space.profile.id, scale: state.space.scale, entries: state.count, buildMs: Math.round (buildMs),
        bytesPerEntry: { arrays: +(state.arrayBytes () / state.count).toFixed (1), heapDelta: +((after.heapUsed + after.arrayBuffers - before.heapUsed - before.arrayBuffers) / state.count).toFixed (1) },
        rssMiB: Math.round (memory.rss / 1048576),
        encode: { lines, bytes, linesPerSecond: Math.round (lines / ms * 1000), mbPerSecond: Math.round (bytes / ms / 1000) },
        archives
    };
}

const USAGE = `Usage:
  node dist/bench/mockgen.js --space S1|S2|S3|S4 --out DIR [--archives N] [--seed S] [--scale F] [--change-scale F]
        [--changes] [--truth FILE] [--truth-sample N] [--checkpoint DIR] [--checkpoint-every N] [--keep N]
        [--compress none|gz|zst] [--materialize DIR] [--quiet]
  node dist/bench/mockgen.js --space S3 --describe [--archives N] [--seed S] [--scale F]
  node dist/bench/mockgen.js --space S3 --throughput [--archives N] [--scale F] [--compress gz|zst]`;

function parse (argv: string[]): Record<string, string | true> {
    const flags: Record<string, string | true> = {};
    const booleans = new Set (['changes', 'describe', 'throughput', 'quiet', 'help']);
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i] ?? '';
        if (!arg.startsWith ('--')) throw new Error ('unexpected argument ' + arg);
        const key = arg.slice (2);
        if (booleans.has (key)) flags[key] = true;
        else {
            const value = argv[++i];
            if (value === undefined) throw new Error ('missing value for ' + arg);
            flags[key] = value;
        }
    }
    return flags;
}

async function main (): Promise<void> {
    const flags = parse (process.argv.slice (2));
    if (flags.help === true || flags.space === undefined) {
        console.error (USAGE);
        process.exit (flags.help === true ? 0 : 2);
    }
    const text = (key: string): string | undefined => typeof flags[key] === 'string' ? flags[key] : undefined;
    const number = (key: string, fallback?: number): number | undefined => {
        const value = text (key);
        if (value === undefined) return fallback;
        const n = Number (value);
        if (!Number.isFinite (n) || n <= 0) throw new Error (`--${key} needs a positive number`);
        return n;
    };
    const space = text ('space') as SpaceId;
    if (!SPACE_IDS.includes (space)) throw new Error ('--space must be one of ' + SPACE_IDS.join (', '));
    const compress = (text ('compress') ?? 'none') as Compression;
    if (!COMPRESSIONS.includes (compress)) throw new Error ('--compress must be none, gz or zst');
    const base: SpaceOptions = {
        space, seed: number ('seed', 1) ?? 1, scale: number ('scale', 1) ?? 1, changeScale: number ('change-scale'),
        archives: Math.round (number ('archives', flags.throughput === true ? 3 : 100) ?? 100), truthSample: number ('truth-sample')
    };
    if (flags.describe === true) {
        console.log (JSON.stringify (describe (base), null, 2));
        return;
    }
    if (flags.throughput === true) {
        console.log (JSON.stringify (await throughput ({ ...base, compress }), null, 2));
        return;
    }
    const materialize = text ('materialize');
    if (materialize !== undefined && space !== 'S2') console.error ('note: --materialize is meant for the S2 profile');
    if (text ('out') === undefined && materialize === undefined) throw new Error ('--out DIR is required');
    const { reports } = await runGenerator ({
        ...base, out: text ('out'), changes: flags.changes === true, truth: text ('truth'), checkpoint: text ('checkpoint'),
        checkpointEvery: number ('checkpoint-every'), keep: number ('keep'), compress, materialize, verbose: flags.quiet !== true
    });
    const last = reports[reports.length - 1];
    if (flags.quiet !== true && last !== undefined) console.error (JSON.stringify ({ done: last.name, archives: reports.length }));
}

if (require.main === module) {
    main ().catch ((e: unknown) => {
        console.error ('* ' + (e instanceof Error ? e.message : String (e)));
        process.exit (1);
    });
}

export { PROFILES };
