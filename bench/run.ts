/**
 * Benchmark harness (VALIDATE_SQLITE_FOR_INDEX.md §8): drives the mock generator, the index CLI for
 * every format and select-sim through stages 0–7, measures every index step as a separate process, and
 * writes JSONL results to `results/<run-id>/`. Resumable: a second run with the same id continues
 * where the first stopped (generator checkpoints, the archives each index already holds, and the
 * stages recorded in `state.json`). See bench/README.md; `bench/report` turns the results into tables.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import argon2 from 'argon2';
import { openTreeEntry } from '../index/bot-reader';
import { seededRandom } from '../index/compare';
import { archiveNameFromListing } from '../index/listing';
import { recordIndexRepository, sqliteFile } from '../backup-index';
import { destinationPlans } from '../destinations';
import { ManagementStore } from '../management-store';
import { runGenerator, type ArchiveReport } from './mockgen';
import { SPACE_IDS, archiveName, type SpaceId } from './mock-space';
import { diskTest, machineInfo, memoryLimitSupport } from './run-machine';
import { measure, type Measured } from './run-process';
import { DEFAULT_RETENTION, pruneList } from './run-retention';
import { widestDirectories } from './select-sim-target';

const ROOT = path.resolve (__dirname, '../..');
const NODE = process.execPath;
const CLI = path.join (ROOT, 'dist/index-cli.js');
const SIM = path.join (ROOT, 'dist/bench/select-sim.js');
const PARSE = path.join (ROOT, 'dist/bench/run-parse.js');
const MOCKGEN = path.join (ROOT, 'dist/bench/mockgen.js');
const SERVER = path.join (ROOT, 'dist/server.js');

export type FormatId = 'bot' | 'sq1' | 'sq2' | 'sq2d';
export const FORMAT_IDS: readonly FormatId[] = ['bot', 'sq1', 'sq2', 'sq2d'];
const FORMAT_ARGS: Record<FormatId, string[]> = {
    bot: ['--format', 'bot'], sq1: ['--format', 'sqlite', '--schema', 'v1'], sq2: ['--format', 'sqlite', '--schema', 'v2'], sq2d: ['--format', 'sqlite', '--schema', 'v2']
};

export type CompareMode = 'all' | 'dirs' | 'sample';
const COMPARE_ARGS: Record<CompareMode, string[]> = {
    all: ['--full', '--archives', '0', '--histories', '-1'], dirs: ['--full', '--archives', '3', '--histories', '3'], sample: ['--depth', '2', '--sample', '500', '--archives', '3', '--histories', '5']
};
export interface SpacePlan { space: SpaceId; scale: number; archives: number; changeScale?: number }
export interface Profile {
    name: string;
    spaces: SpacePlan[];
    stages: number[];
    /** select-sim runs per workflow: warm parity pass, cold passes, after pruning, crash checks, server. */
    runs: number; coldRuns: number; afterRuns: number; crashRuns: number; serverRuns: number;
    /** Archives appended with daily pruning in stage 4. */
    appendDays: number;
    clients: number[];
    checkpointEvery: number;
    /** Keep the listings of stage 2 for one-shot builds (`tree.js -m`, `build --bulk`). */
    oneShot: boolean;
    /** Stage 1 and after stage 4: `all` = every directory, archive and history; `dirs` = every directory (3 archives, 3 histories each); `sample`. */
    compare: CompareMode;
    memoryLimits: string[];
}

const all = (scale: number, archives: number, changeScale?: number): SpacePlan[] => SPACE_IDS.map (space => ({ space, scale, archives, ...changeScale === undefined ? {} : { changeScale } }));
/** Profiles; `reduced` is sized for a 4-core, 7 GB development machine (≈ 2–3 hours). */
export const PROFILES: Record<string, Profile> = {
    smoke: { name: 'smoke', spaces: all (0.001, 10, 0.01), stages: [1], runs: 20, coldRuns: 0, afterRuns: 20, crashRuns: 0, serverRuns: 0, appendDays: 0,
        clients: [], checkpointEvery: 1, oneShot: false, compare: 'all', memoryLimits: [] },
    reduced: { name: 'reduced', spaces: [{ space: 'S1', scale: 0.1, archives: 40 }, { space: 'S2', scale: 0.02, archives: 40 }, { space: 'S3', scale: 0.01, archives: 40 }, { space: 'S4', scale: 0.005, archives: 40 }],
        stages: [0, 2, 3, 4, 5, 6, 7], runs: 100, coldRuns: 30, afterRuns: 30, crashRuns: 20, serverRuns: 30, appendDays: 10, clients: [1, 4, 16],
        checkpointEvery: 1, oneShot: true, compare: 'dirs', memoryLimits: ['1G', '2G'] },
    full: { name: 'full', spaces: all (1, 100), stages: [0, 2, 3, 4, 5, 6, 7], runs: 200, coldRuns: 200, afterRuns: 50, crashRuns: 200, serverRuns: 100, appendDays: 10,
        clients: [1, 4, 16], checkpointEvery: 5, oneShot: false, compare: 'sample', memoryLimits: ['1G', '2G'] }
};

/** `S1=0.1,S4=0.005` or a single value for every space. */
export function perSpace (text: string, spaces: readonly SpaceId[]): Map<SpaceId, number> {
    const result = new Map<SpaceId, number> ();
    for (const part of text.split (',')) {
        const [key, value] = part.includes ('=') ? part.split ('=') : [undefined, part];
        const number = Number (value);
        if (!Number.isFinite (number) || number <= 0) throw Error ('bad value ' + part);
        if (key === undefined) for (const space of spaces) result.set (space, number);
        else {
            if (!(SPACE_IDS as readonly string[]).includes (key)) throw Error ('unknown space ' + key);
            result.set (key as SpaceId, number);
        }
    }
    return result;
}

interface RunState { done: string[] }

class StopGenerator extends Error {}

function sleep (ms: number): Promise<void> { return new Promise (resolve => { setTimeout (resolve, ms); }); }

/** One benchmark run directory. */
export class Harness {
    readonly work: string;
    private state: RunState;
    private logFile: string;
    constructor (readonly dir: string, readonly profile: Profile, readonly formats: readonly FormatId[], readonly seed: number) {
        this.work = path.join (dir, 'work');
        fs.mkdirSync (this.work, { recursive: true, mode: 0o700 });
        const stateFile = path.join (dir, 'state.json');
        this.state = fs.existsSync (stateFile) ? JSON.parse (fs.readFileSync (stateFile, 'utf8')) as RunState : { done: [] };
        this.logFile = path.join (dir, 'run.log');
    }
    log (message: string): void {
        const line = new Date ().toISOString () + ' ' + message;
        process.stderr.write (line + '\n');
        fs.appendFileSync (this.logFile, line + '\n');
    }
    done (key: string): boolean { return this.state.done.includes (key); }
    mark (key: string): void {
        if (!this.done (key)) this.state.done.push (key);
        const file = path.join (this.dir, 'state.json');
        fs.writeFileSync (file + '.tmp', JSON.stringify (this.state, null, 1));
        fs.renameSync (file + '.tmp', file);
    }
    /** Appends one record to `results/<id>/<name>.jsonl`. */
    record (name: string, record: Record<string, unknown>): void {
        fs.appendFileSync (path.join (this.dir, name + '.jsonl'), JSON.stringify ({ at: new Date ().toISOString (), ...record }) + '\n');
    }
    result (name: string): string { return path.join (this.dir, name); }

    async run (): Promise<void> {
        const stages = this.profile.stages;
        if (stages.includes (0) && !this.done ('0')) await this.stage0 ();
        for (const plan of this.profile.spaces) {
            if (stages.includes (1)) await new SpaceRun (this, plan, true).smoke ();
            if (stages.some (stage => stage >= 2)) await new SpaceRun (this, plan).pipeline ();
        }
        this.log ('run complete: ' + this.dir);
    }

    /** Stage 0: machine data, disk test, generator throughput per space. */
    private async stage0 (): Promise<void> {
        this.log ('stage 0: machine data and calibration');
        const machine = machineInfo (this.work);
        fs.writeFileSync (path.join (this.dir, 'machine.json'), JSON.stringify (machine, null, 1) + '\n');
        this.record ('calibration', { kind: 'disk', ...diskTest (this.work) });
        for (const plan of this.profile.spaces) {
            const result = await measure ([NODE, MOCKGEN, '--space', plan.space, '--throughput', '--scale', String (plan.scale), '--archives', '2', '--seed', String (this.seed)]);
            let throughput: unknown = null;
            try { throughput = JSON.parse (result.stdout) as unknown; } catch { /* failed */ }
            this.record ('calibration', { kind: 'generator', space: plan.space, scale: plan.scale, ms: Math.round (result.ms), code: result.code, throughput });
        }
        this.mark ('0');
    }
}

/** The work of one space: generator, indexes per format, stages. */
class SpaceRun {
    readonly dir: string;
    readonly listings: string;
    readonly truth: string;
    private lines = new Map<number, number> ();
    /** `smoke`: stage 1 works in its own directory. */
    constructor (readonly h: Harness, readonly plan: SpacePlan, readonly smokeOnly = false) {
        this.dir = path.join (h.work, plan.space + (smokeOnly ? '-smoke' : ''));
        this.listings = path.join (this.dir, 'listings');
        this.truth = path.join (this.dir, 'truth.jsonl');
        for (const dir of [this.dir, this.listings, ...h.formats.map (f => path.join (this.formatDir (f), 'tmp'))]) fs.mkdirSync (dir, { recursive: true, mode: 0o700 });
    }
    get space (): SpaceId { return this.plan.space; }
    get A (): number { return this.plan.archives; }
    /** Archives the generator produces: stage 2, stage 4 and one more for stages 5 and 7. */
    get total (): number { return this.smokeOnly ? this.A : this.A + this.h.profile.appendDays + 1; }
    formatDir (f: FormatId): string { return path.join (this.dir, f); }
    file (f: FormatId, dir = this.formatDir (f)): string { return path.join (dir, f === 'bot' ? this.space + '-data-tree.bin' : this.space + '.sqlite'); }
    listingFile (k: number): string { return path.join (this.listings, archiveName (this.space, k) + '.json'); }
    changesFile (k: number): string { return path.join (this.listings, archiveName (this.space, k) + '.changes.json'); }
    private key (stage: number | string, ...rest: (string | number)[]): string { return [String (stage), this.space, ...rest.map (String)].join (':'); }

    /** Archive names (timestamp part) in an index, in index order. */
    archivesOf (f: FormatId, file = this.file (f)): Promise<string[]> { return indexArchives (file); }

    /** Runs the index CLI as a measured process with `TMPDIR` and disk sampling in the format's directory. */
    private async cli (f: FormatId, args: string[], dir = this.formatDir (f)): Promise<Measured> {
        return measure ([NODE, CLI, ...args, ...FORMAT_ARGS[f], '--metrics'], { diskDirectory: dir, env: { ...process.env, TMPDIR: path.join (dir, 'tmp') } });
    }
    private sizeOf (file: string): number {
        let size = 0;
        for (const suffix of ['', '-wal']) { try { size += fs.statSync (file + suffix).size; } catch { /* none */ } }
        return size;
    }
    private stepRecord (f: FormatId, op: string, k: number | null, archive: string, m: Measured, file: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
        const json = m.json ?? {};
        return {
            space: this.space, format: f, op, k, archive, ok: m.code === 0, code: m.code, ms: Math.round (m.ms), start: m.start, end: m.end,
            entriesRead: json.entriesRead ?? null, rowsWritten: json.rowsWritten ?? null, fileSize: this.sizeOf (file),
            metrics: json.metrics ?? null, disk: m.disk ?? null, time: m.time ?? null, lines: k === null ? null : this.lines.get (k) ?? null, ...extra,
            ...m.code === 0 ? {} : { stderr: m.stderr.slice (-1000) }
        };
    }

    /** Adds archive k to format f (sq2d from the change list, falling back to the listing when the builder asks for it). */
    async add (f: FormatId, k: number, dir = this.formatDir (f), listing = this.listingFile (k), changes = this.changesFile (k), killAfterMs?: number): Promise<Record<string, unknown> & { ok: boolean; ms: number; killed?: boolean }> {
        const file = this.file (f, dir);
        const name = archiveName (this.space, k);
        const existing = await this.archivesOf (f, file);
        const base = existing.at (-1);
        let m: Measured, fallback = false, viaChanges = false;
        const env = { ...process.env, TMPDIR: path.join (dir, 'tmp') };
        fs.mkdirSync (path.join (dir, 'tmp'), { recursive: true });
        const run = (args: string[]) => measure ([NODE, CLI, 'add', '--index', file, ...args, ...FORMAT_ARGS[f], '--metrics'], { diskDirectory: dir, env, killAfterMs });
        if (f === 'sq2d' && base !== undefined && fs.existsSync (changes)) {
            viaChanges = true;
            m = await run (['--changes', changes, '--base', base]);
            if (m.code === 2 && m.stderr.includes ('the change list lacks the metadata')) {
                fallback = true;
                m = await run (['--listing', listing]);
            }
        } else m = await run (['--listing', listing]);
        const record = this.stepRecord (f, 'add', k, nameOf (name), m, file, { changes: viaChanges, fallback, killed: m.killed });
        if (m.code !== 0 && !m.killed) throw Error (`${this.space} ${f}: add ${name} failed (${String (m.code)}): ${m.stderr.slice (-600)}`);
        return record as Record<string, unknown> & { ok: boolean; ms: number; killed?: boolean };
    }
    async remove (f: FormatId, name: string, dir = this.formatDir (f)): Promise<Record<string, unknown>> {
        const m = await this.cli (f, ['remove', '--index', this.file (f, dir), '--archive', name], dir);
        if (m.code !== 0) throw Error (`${this.space} ${f}: remove ${name} failed: ${m.stderr.slice (-600)}`);
        return this.stepRecord (f, 'remove', null, name, m, this.file (f, dir));
    }
    async stats (f: FormatId, k: number, stage: number): Promise<void> {
        const m = await measure ([NODE, CLI, 'stats', '--index', this.file (f), ...FORMAT_ARGS[f]], { timeVerbose: false });
        this.h.record ('sizes', { stage, space: this.space, format: f, k, ok: m.code === 0, stats: m.json ?? null });
    }

    /** Adds archive k to every format that lacks it (stage 2/4) and records each step under `name`. */
    private async addAll (k: number, results: string, stage: number): Promise<void> {
        const archive = nameOf (archiveName (this.space, k));
        if (fs.existsSync (this.listingFile (k)) && !this.h.done (this.key ('parse', k))) {
            const m = await measure ([NODE, PARSE, this.listingFile (k)]);
            this.h.record (results, { stage, space: this.space, format: 'parse', op: 'parse', k, archive, ok: m.code === 0, ms: Math.round (m.ms), lines: this.lines.get (k) ?? null,
                listingBytes: fileSize (this.listingFile (k)), changeBytes: fileSize (this.changesFile (k)), parsed: m.json ?? null, time: m.time ?? null });
            this.h.mark (this.key ('parse', k));
        }
        for (const f of this.h.formats) {
            if ((await this.archivesOf (f)).includes (archive)) continue;
            const record = await this.add (f, k);
            this.h.record (results, { stage, ...record });
            this.h.log (`${this.space} ${f} add #${String (k)} ${String (record.ms)} ms${record.fallback === true ? ' (listing fallback)' : ''}`);
        }
    }

    /** Stage 1: tiny scale, all formats, compare and truth (also after removing two archives). */
    async smoke (): Promise<void> {
        if (this.h.done (this.key (1))) return;
        this.h.log (`stage 1: ${this.space} at scale ${String (this.plan.scale)}, ${String (this.A)} archives`);
        await this.generate (async k => {
            await this.addAll (k, 'smoke', 1);
            fs.rmSync (this.listingFile (k), { force: true });
            fs.rmSync (this.changesFile (k), { force: true });
        });
        await this.checks ('smoke', 1, 'built', this.h.profile.runs);
        const names = await this.archivesOf ('bot');
        const removed = [names[1], names[Math.floor (names.length / 2)]].filter ((name): name is string => name !== undefined);
        for (const f of this.h.formats) {
            for (const name of removed) if ((await this.archivesOf (f)).includes (name)) this.h.record ('smoke', { stage: 1, ...await this.remove (f, name) });
        }
        await this.checks ('smoke', 1, 'after-remove', this.h.profile.afterRuns);
        this.h.mark (this.key (1));
    }

    /** compare (every SQLite format against bot) and a select-sim parity + truth pass. */
    private async checks (results: string, stage: number, label: string, runs: number): Promise<void> {
        const bot = this.file ('bot');
        const mode = this.h.profile.compare;
        for (const f of this.h.formats.filter (f => f !== 'bot')) {
            const m = await measure ([NODE, CLI, 'compare', '--index', bot, '--other-index', this.file (f), ...COMPARE_ARGS[mode], '--max-differences', '20'], { timeVerbose: false });
            const json = m.json ?? {};
            this.h.record (results, { stage, space: this.space, check: 'compare', label, format: f, mode, ok: m.code === 0, code: m.code, equal: json.equal ?? false, ms: Math.round (m.ms),
                directories: json.directories ?? null, pages: json.pages ?? null, histories: json.histories ?? null, differences: json.differences ?? null, ...m.code === 2 ? { stderr: m.stderr.slice (-600) } : {} });
            this.h.log (`${this.space} compare bot/${f} (${label}): ${json.equal === true ? 'equal' : 'DIFFERENT'}`);
        }
        if (runs > 0) {
            const summary = await this.sim (this.readers (), ['--truth', this.truthCopy (label), '--runs', String (runs), '--out', this.h.result (`fetch-${this.space}-${label}.jsonl`)]);
            this.h.record (results, { stage, space: this.space, check: 'select-sim', label, mode: 'parity', summary });
            this.h.log (`${this.space} select-sim (${label}): parity ${String (summary?.parity?.differences ?? '?')} differences, truth ${String (summary?.truth?.mismatches ?? '?')}/${String (summary?.truth?.checked ?? '?')} mismatches`);
        }
    }
    private truthCopy (label: string): string {
        const copy = path.join (this.dir, `truth-${label}.jsonl`);
        if (!fs.existsSync (copy) && fs.existsSync (this.truth)) fs.copyFileSync (this.truth, copy);
        return copy;
    }
    private readers (formats: readonly FormatId[] = this.h.formats): [string, string][] { return formats.map (f => [f, this.file (f)]); }
    private wide (): string[] {
        const file = path.join (this.dir, 'wide.json');
        if (fs.existsSync (file)) return JSON.parse (fs.readFileSync (file, 'utf8')) as string[];
        const source = this.h.formats.find (f => f === 'sq2' || f === 'sq1' || f === 'sq2d');
        if (source === undefined) return [];
        const wide = widestDirectories (this.file (source), 5).map (entry => entry.path);
        fs.writeFileSync (file, JSON.stringify (wide));
        return wide;
    }
    /** select-sim over `readers` (`[label, file]`, the first drives, default: every format); returns its summary. */
    private async sim (readers: [string, string][], args: string[]): Promise<SimSummaryLite | null> {
        const options: string[] = [];
        readers.forEach (([label, file], i) => options.push (...i === 0 ? ['--index', file, '--label', label] : ['--other-index', file, '--other-label', label]));
        const m = await measure ([NODE, SIM, ...options, '--seed', String (this.h.seed), ...this.wide ().flatMap (w => ['--wide', w]), ...args], { timeVerbose: false });
        if (m.code === 2) this.h.log (`${this.space} select-sim failed: ${m.stderr.slice (-400)}`);
        return m.json ?? null;
    }

    /** Runs the generator (resuming from its checkpoint) and calls `step` after each archive. */
    private async generate (step: (k: number, report: ArchiveReport | null) => Promise<void>): Promise<boolean> {
        // Listings left by an interrupted run are processed first.
        for (const name of fs.readdirSync (this.listings).filter (name => /^S\d-\d{4}-\d\d-\d\d-\d{6}\.json$/.test (name)).sort ()) {
            const k = archiveNumber (name);
            if (k !== null && k <= this.total) await step (k, null);
        }
        try {
            await runGenerator ({ space: this.space, seed: this.h.seed, scale: this.plan.scale, changeScale: this.plan.changeScale, archives: this.total,
                out: this.listings, changes: true, truth: this.truth, checkpoint: path.join (this.dir, 'checkpoint'), checkpointEvery: this.h.profile.checkpointEvery },
            { afterArchive: async report => {
                this.lines.set (report.archive, report.counts.lines);
                await step (report.archive, report);
            } });
        } catch (error) {
            if (!(error instanceof StopGenerator)) throw error;
            return false;
        }
        return true;
    }

    /** Stages 2–7 for this space. */
    async pipeline (): Promise<void> {
        const stages = this.h.profile.stages;
        const days = this.h.profile.appendDays;
        if (!this.h.done (this.key ('generated'))) {
            this.h.log (`${this.space}: scale ${String (this.plan.scale)}, ${String (this.A)} + ${String (days)} + 1 archives, formats ${this.h.formats.join (',')}`);
            const complete = await this.generate (async k => {
                if (k <= this.A) {
                    await this.addAll (k, 'generation', 2);
                    if (this.h.profile.oneShot) this.keepListing (k);
                    if (k === this.A) await this.atA ();
                } else if (k <= this.A + days) {
                    await this.atA ();
                    if (!stages.includes (4)) throw new StopGenerator ();
                    await this.day (k);
                    if (k === this.A + days) await this.afterAppends ();
                } else return;      // the last archive stays for stages 5 and 7
                fs.rmSync (this.listingFile (k), { force: true });
                fs.rmSync (this.changesFile (k), { force: true });
            });
            if (complete) this.h.mark (this.key ('generated'));
        }
        const next = fs.readdirSync (this.listings).filter (name => /^S\d-\d{4}-\d\d-\d\d-\d{6}\.json$/.test (name)).sort ()[0];
        const k = next === undefined ? null : archiveNumber (next);
        if (stages.includes (6) && !this.h.done (this.key (6))) {
            try { await this.stage6 (); }
            catch (error) {
                this.h.record ('server', { stage: 6, space: this.space, error: error instanceof Error ? error.message : String (error) });
                this.h.log (`${this.space} stage 6 failed: ${error instanceof Error ? error.message : String (error)}`);
            }
            this.h.mark (this.key (6));
        }
        if (k === null) { this.h.log (`${this.space}: no listing left for stages 5 and 7`); return; }
        if (stages.includes (5) && !this.h.done (this.key (5))) { await this.stage5 (k); this.h.mark (this.key (5)); }
        if (stages.includes (7) && !this.h.done (this.key (7))) { await this.stage7 (k); this.h.mark (this.key (7)); }
    }

    private keepListing (k: number): void {
        const keep = path.join (this.dir, 'keep');
        fs.mkdirSync (keep, { recursive: true });
        const target = path.join (keep, path.basename (this.listingFile (k)));
        if (!fs.existsSync (target) && fs.existsSync (this.listingFile (k))) fs.linkSync (this.listingFile (k), target);
    }

    /** After archive A: sizes, one-shot builds, stage 3. */
    private async atA (): Promise<void> {
        if (!this.h.done (this.key ('atA'))) {
            this.truthCopy ('A');
            for (const f of this.h.formats) await this.stats (f, this.A, 2);
            if (this.h.profile.oneShot) await this.oneShot ();
            this.h.mark (this.key ('atA'));
        }
        if (this.h.profile.stages.includes (3) && !this.h.done (this.key (3))) { await this.stage3 (); this.h.mark (this.key (3)); }
    }

    /** One-shot builds from the kept listings: `tree.js -c -m` and `build --bulk` (v2), where memory allows. */
    private async oneShot (): Promise<void> {
        const keep = path.join (this.dir, 'keep');
        if (!fs.existsSync (keep)) return;
        const dir = path.join (this.dir, 'oneshot');
        fs.mkdirSync (path.join (dir, 'tmp'), { recursive: true });
        for (const [f, args] of [['bot', ['--format', 'bot']], ['sq2', ['--format', 'sqlite', '--schema', 'v2', '--bulk']]] as [FormatId, string[]][]) {
            const file = this.file (f, dir);
            const m = await measure ([NODE, CLI, 'build', '--listings', keep, '--index', file, '--force', ...args, '--metrics'], { diskDirectory: dir, env: { ...process.env, TMPDIR: path.join (dir, 'tmp') } });
            this.h.record ('generation', { stage: 2, space: this.space, format: f, op: f === 'bot' ? 'one-shot -m' : 'one-shot --bulk', k: this.A, ok: m.code === 0, code: m.code, signal: m.signal,
                ms: Math.round (m.ms), fileSize: this.sizeOf (file), metrics: m.json?.metrics ?? null, disk: m.disk ?? null, time: m.time ?? null, ...m.code === 0 ? {} : { stderr: m.stderr.slice (-600) } });
            this.h.log (`${this.space} one-shot ${f}: ${m.code === 0 ? String (Math.round (m.ms)) + ' ms' : 'failed (' + String (m.code ?? m.signal) + ')'}`);
            fs.rmSync (file, { force: true });
        }
        fs.rmSync (keep, { recursive: true, force: true });
    }

    /** Stage 3: select-sim at A archives: a warm parity + truth pass over all formats, then a cold pass per format. */
    private async stage3 (): Promise<void> {
        this.h.log (`stage 3: ${this.space} select-sim warm (parity, truth) and cold`);
        const warm = await this.sim (this.readers (), ['--truth', this.truthCopy ('A'), '--runs', String (this.h.profile.runs), '--out', this.h.result (`fetch-${this.space}-warm.jsonl`)]);
        this.h.record ('fetch', { stage: 3, space: this.space, mode: 'warm', formats: this.h.formats, summary: warm });
        if (this.h.profile.coldRuns > 0) {
            for (const f of this.h.formats) {
                const cold = await this.sim (this.readers ([f]), ['--cold', '--runs', String (this.h.profile.coldRuns), '--out', this.h.result (`fetch-${this.space}-cold-${f}.jsonl`)]);
                this.h.record ('fetch', { stage: 3, space: this.space, mode: 'cold', formats: [f], summary: cold });
                this.h.log (`${this.space} cold ${f}: evict ${String (cold?.evict ?? '?')}`);
            }
        }
    }

    /** Stage 4, one day: add archive k to every format and prune it by the retention rule, with W1/W4 queries running meanwhile. */
    private async day (k: number): Promise<void> {
        if (this.h.done (this.key (4, k))) return;
        const archive = nameOf (archiveName (this.space, k));
        for (const f of this.h.formats) {
            const stop = path.join (this.dir, 'stop-' + f);
            fs.rmSync (stop, { force: true });
            const queries = measure ([NODE, SIM, '--index', this.file (f), '--label', f, '--workflow', 'W1,W4', '--runs', '2', '--seed', String (k), '--follow', '--pause-ms', '25',
                '--loop-until', stop, '--append', '--out', this.h.result (`append-queries-${this.space}-${f}.jsonl`)], { timeVerbose: false });
            const windows: [number, number][] = [];
            let result: Measured | undefined;
            try {
                await sleep (1000);
                if (!(await this.archivesOf (f)).includes (archive)) {
                    const added = await this.add (f, k);
                    windows.push ([Number (added.start), Number (added.end)]);
                    this.h.record ('append', { stage: 4, day: k - this.A, ...added });
                }
                for (const name of pruneList (await this.archivesOf (f), DEFAULT_RETENTION)) {
                    const removed = await this.remove (f, name);
                    windows.push ([Number (removed.start), Number (removed.end)]);
                    this.h.record ('append', { stage: 4, day: k - this.A, k, ...removed });
                }
                await sleep (500);
            } finally {
                fs.writeFileSync (stop, '');
                result = await queries;
            }
            this.h.record ('append', { stage: 4, day: k - this.A, k, space: this.space, format: f, op: 'queries', windows, ok: result.code !== 2, summary: result.json ?? null });
            this.h.log (`${this.space} day ${String (k - this.A)} ${f}: ${String (windows.length)} writes`);
        }
        this.h.mark (this.key (4, k));
    }

    /** After the last appended day: sizes, compare and select-sim parity + truth on the pruned indexes. */
    private async afterAppends (): Promise<void> {
        if (this.h.done (this.key ('after'))) return;
        this.truthCopy ('after-prune');
        for (const f of this.h.formats) await this.stats (f, this.A + this.h.profile.appendDays, 4);
        await this.checks ('append', 4, 'after-prune', this.h.profile.afterRuns);
        this.h.mark (this.key ('after'));
    }

    private copyIndex (f: FormatId, to: string): void {
        fs.rmSync (to, { recursive: true, force: true });
        fs.mkdirSync (path.join (to, 'tmp'), { recursive: true, mode: 0o700 });
        for (const suffix of ['', '-wal', '-shm']) {
            const source = this.file (f) + suffix;
            if (fs.existsSync (source)) fs.copyFileSync (source, this.file (f, to) + suffix);
        }
    }

    /** Stage 5: the next add and W1/W4 under `systemd-run --scope -p MemoryMax=…`, on copies. */
    private async stage5 (k: number): Promise<void> {
        const support = memoryLimitSupport ();
        if (!support.available) {
            this.h.record ('memory', { stage: 5, space: this.space, skipped: true, reason: support.reason });
            this.h.log (`stage 5 skipped: ${String (support.reason)}`);
            return;
        }
        for (const limit of this.h.profile.memoryLimits) {
            for (const f of this.h.formats) {
                const dir = path.join (this.dir, 'memory', f);
                this.copyIndex (f, dir);
                const prefix = ['systemd-run', '--scope', '-p', 'MemoryMax=' + limit, '-p', 'MemorySwapMax=0', '--quiet', '--'];
                const file = this.file (f, dir);
                const base = (await this.archivesOf (f, file)).at (-1);
                const args = f === 'sq2d' && base !== undefined ? ['--changes', this.changesFile (k), '--base', base] : ['--listing', this.listingFile (k)];
                const m = await measure ([NODE, CLI, 'add', '--index', file, ...args, ...FORMAT_ARGS[f], '--metrics'], { prefix, diskDirectory: dir, env: { ...process.env, TMPDIR: path.join (dir, 'tmp') } });
                this.h.record ('memory', { stage: 5, space: this.space, limit, format: f, op: 'add', ok: m.code === 0, code: m.code, signal: m.signal, ms: Math.round (m.ms), metrics: m.json?.metrics ?? null, time: m.time ?? null });
                const q = await measure ([NODE, SIM, '--index', file, '--label', f, '--workflow', 'W1,W4', '--runs', '20', '--seed', String (this.h.seed)], { prefix, timeVerbose: false });
                this.h.record ('memory', { stage: 5, space: this.space, limit, format: f, op: 'queries', ok: q.code !== 2 && q.signal === null, code: q.code, signal: q.signal, ms: Math.round (q.ms), summary: q.json ?? null });
                fs.rmSync (dir, { recursive: true, force: true });
            }
        }
    }

    /**
     * The index files the server of stage 6 opens for a format. bot: the bot index itself. SQLite formats: the
     * shadow-mode layout (`SPACE-data-tree.bin` with `SPACE-data-tree.sqlite` next to it) in `cwd/index`, as
     * hard links (copies across file systems) after the SQLite file's WAL has been checkpointed into it.
     */
    private serverIndex (f: FormatId, cwd: string): string {
        if (f === 'bot') return this.file ('bot');
        const source = this.file (f);
        if (!fs.existsSync (this.file ('bot'))) throw Error ('the server needs the bot index next to the SQLite index: run with bot in --formats');
        const db = new DatabaseSync (source);
        try { db.exec ('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close (); }
        if ((fileSize (source + '-wal') ?? 0) > 0) throw Error ('the WAL of ' + source + ' could not be checkpointed');
        const dir = path.join (cwd, 'index');
        fs.mkdirSync (dir, { recursive: true, mode: 0o700 });
        const bot = path.join (dir, this.space + '-data-tree.bin');
        const link = (from: string, to: string) => {
            try { fs.linkSync (from, to); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
                fs.copyFileSync (from, to);
            }
        };
        link (this.file ('bot'), bot);
        link (source, bot.replace (/\.bin$/, '.sqlite'));
        return bot;
    }

    /** Stage 6: the real server with its generated configuration per format, select-sim --http with 1/4/16 clients. */
    private async stage6 (): Promise<void> {
        for (const f of this.h.formats) {
            const cwd = path.join (this.dir, 'server-' + f);
            fs.rmSync (cwd, { recursive: true, force: true });
            fs.mkdirSync (path.join (cwd, 'etc'), { recursive: true, mode: 0o700 });
            const password = randomBytes (18).toString ('base64url');
            await serverConfiguration (cwd, this.space, this.serverIndex (f, cwd), password, f !== 'bot');
            const server = await startServer (cwd);
            try {
                // The server falls back to bOt when it cannot open the SQLite index; that must not count as SQLite.
                if (f !== 'bot' && !fs.readFileSync (path.join (cwd, 'server.log'), 'utf8').includes ('Opened SQLite index ' + this.space + ':')) {
                    throw Error ('the server did not open the SQLite index (see ' + path.join (cwd, 'server.log') + ')');
                }
                for (const clients of this.h.profile.clients) {
                    const m = await measure ([NODE, SIM, '--http', server.url, '--backup', this.space, '--label', 'http-' + f, '--workflow', 'W1,W4', '--runs', String (this.h.profile.serverRuns),
                        '--concurrency', String (clients), '--seed', String (this.h.seed), '--out', this.h.result (`server-${this.space}-${f}-${String (clients)}.jsonl`)],
                    { timeVerbose: false, env: { ...process.env, BENCH_USER: 'bench', BENCH_PASSWORD: password } });
                    const summary = (m.json ?? null) as SimSummaryLite | null;
                    const steps = Object.values (summary?.workflows ?? {}).reduce ((total, w) => total + (w?.steps ?? 0), 0);
                    this.h.record ('server', { stage: 6, space: this.space, format: f, clients, ok: m.code !== 2, ms: Math.round (m.ms), steps, stepsPerSecond: steps / (m.ms / 1000),
                        serverRssKiB: processRss (server.child.pid), summary, ...m.code === 2 ? { stderr: m.stderr.slice (-600) } : {} });
                    this.h.log (`${this.space} server ${f} ${String (clients)} clients: ${String (Math.round (steps / (m.ms / 1000)))} steps/s`);
                }
            } finally {
                await server.stop ();
            }
        }
    }

    /** Stage 7: kill -9 of each builder at a random point of an add, then compare, W1 and a repeated add. */
    private async stage7 (k: number): Promise<void> {
        const random = seededRandom (this.h.seed * 7919 + k);
        for (const f of this.h.formats) {
            try { await this.crash (f, k, random); }
            catch (error) {
                this.h.record ('crash', { stage: 7, space: this.space, format: f, k, error: error instanceof Error ? error.message : String (error) });
                this.h.log (`${this.space} crash ${f}: ERROR ${error instanceof Error ? error.message : String (error)}`);
            }
        }
    }
    private async crash (f: FormatId, k: number, random: () => number): Promise<void> {
        const base = path.join (this.dir, 'crash', f);
        const before = path.join (base, 'before'), after = path.join (base, 'after'), crashed = path.join (base, 'crashed');
        this.copyIndex (f, before);
        this.copyIndex (f, after);
        const clean = await this.add (f, k, after);
        let delay = Number (clean.ms) * (0.1 + 0.8 * random ()), attempts = 0, killed = false;
        for (; attempts < 4 && !killed; attempts++) {
            this.copyIndex (f, crashed);
            killed = (await this.add (f, k, crashed, undefined, undefined, delay)).killed === true;
            if (!killed) delay /= 2;
        }
        const leftover = fs.existsSync (this.file (f, crashed) + '.new') ? fileSize (this.file (f, crashed) + '.new') : 0;
        const journal = ['-wal', '-journal'].map (suffix => [suffix, fileSize (this.file (f, crashed) + suffix)] as const).filter (([, size]) => size !== null);
        // A reader opening the file after the crash (read-only, as the server does); then a read-write open recovers it if needed.
        const readOnly = await readOnlyOpen (f, this.file (f, crashed));
        let recoveredBy: string | null = null;
        if (readOnly !== null && f !== 'bot') {
            const db = new DatabaseSync (this.file (f, crashed));
            db.prepare ('SELECT count (*) FROM archive').get ();
            db.close ();
            recoveredBy = 'read-write open';
        }
        const compareTo = async (other: string) => {
            const m = await measure ([NODE, CLI, 'compare', '--index', this.file (f, crashed), '--other-index', this.file (f, other), ...COMPARE_ARGS[this.h.profile.compare === 'all' ? 'all' : 'sample'], '--max-differences', '10'], { timeVerbose: false });
            return { code: m.code, equal: m.json?.equal === true, directories: m.json?.directories ?? null, differences: (m.json?.differences as unknown[] | undefined)?.length ?? null, stderr: m.code === 2 ? m.stderr.slice (-400) : undefined };
        };
        let integrity: string | null = null;
        if (f !== 'bot') {
            const db = new DatabaseSync (this.file (f, crashed), { readOnly: true });
            try { integrity = (db.prepare ('PRAGMA quick_check').all () as { quick_check: string }[]).map (row => row.quick_check).join ('; '); }
            finally { db.close (); }
        }
        const unchanged = await compareTo (before);
        const completed = unchanged.equal ? null : await compareTo (after);
        const w1 = await this.sim ([[f + '-crashed', this.file (f, crashed)], [f + '-before', this.file (f, before)]],
            ['--workflow', 'W1', '--runs', String (this.h.profile.crashRuns), '--out', this.h.result (`crash-${this.space}-${f}.jsonl`)]);
        const recovered = killed ? await this.add (f, k, crashed) : null;
        const again = recovered ? await compareTo (after) : null;
        this.h.record ('crash', { stage: 7, space: this.space, format: f, k, cleanMs: clean.ms, killAfterMs: Math.round (delay), attempts, killed, leftoverNewBytes: leftover,
            journalAfterKill: Object.fromEntries (journal), readOnlyOpen: readOnly === null ? 'ok' : readOnly, recoveredBy, integrity,
            state: unchanged.equal ? 'unchanged' : completed?.equal ? 'completed' : 'different', compareBefore: unchanged, compareAfter: completed,
            w1: { parityDifferences: w1?.parity?.differences ?? null, errors: w1?.errors?.length ?? null, steps: w1?.workflows?.W1?.steps ?? null },
            recovered: recovered ? { ok: recovered.ok, ms: recovered.ms, equalToCleanAdd: again?.equal ?? false } : null });
        this.h.log (`${this.space} crash ${f}: ${killed ? 'killed after ' + String (Math.round (delay)) + ' ms' : 'not killed'}, ${unchanged.equal ? 'unchanged' : completed?.equal ? 'completed' : 'DIFFERENT'}, W1 parity ${String (w1?.parity?.differences ?? '?')}`);
        fs.rmSync (base, { recursive: true, force: true });
    }
}

/** The part of select-sim's summary the harness reads. */
interface SimSummaryLite {
    evict?: string;
    parity?: { compared: number; differences: number };
    truth?: { checked: number; mismatches: number };
    errors?: string[];
    workflows?: Record<string, { steps: number } | undefined>;
}

/** Archive number k of a listing file name (daily from 2026-01-01). */
function archiveNumber (file: string): number | null {
    const name = archiveNameFromListing (file);
    if (name === null) return null;
    return Math.round ((Date.UTC (Number (name.slice (0, 4)), Number (name.slice (5, 7)) - 1, Number (name.slice (8, 10))) - Date.UTC (2026, 0, 1)) / 86400000) + 1;
}
function nameOf (archive: string): string { return archiveNameFromListing (archive) ?? archive; }
function fileSize (file: string): number | null { try { return fs.statSync (file).size; } catch { return null; } }

/** Archive names in an index file (empty if there is none yet). */
export async function indexArchives (file: string): Promise<string[]> {
    if (!fs.existsSync (file)) return [];
    if (file.endsWith ('.bin')) {
        const entry = await openTreeEntry (file);
        try { return entry.archives.filter ((name): name is string => name !== null); }
        finally { await entry.db.close (); }
    }
    // After a crash only a read-write connection can roll back or recover the file.
    let db: DatabaseSync;
    try { db = new DatabaseSync (file, { readOnly: true }); db.prepare ('SELECT 1 FROM archive').get (); }
    catch { db = new DatabaseSync (file); }
    try { return (db.prepare ('SELECT name FROM archive WHERE live = 1 ORDER BY ordinal').all () as { name: string }[]).map (row => row.name); }
    finally { db.close (); }
}

/** Opens an index file read-only as a reader would (a fresh process); the error if that fails. */
async function readOnlyOpen (f: FormatId, file: string): Promise<string | null> {
    const m = await measure ([NODE, CLI, 'archives', '--index', file, ...FORMAT_ARGS[f]], { timeVerbose: false });
    return m.code === 0 ? null : m.stderr.trim ().slice (-300) || 'exit ' + String (m.code);
}

function processRss (pid: number | undefined): number | null {
    if (pid === undefined) return null;
    try { return Number (/VmHWM:\s+(\d+)/.exec (fs.readFileSync (`/proc/${String (pid)}/status`, 'utf8'))?.[1] ?? NaN); } catch { return null; }
}

/** A configuration for `dist/server.js` in `cwd`: one external source whose destination `space` serves `indexFile`, and a browse-only user. */
/** A server configuration with one destination; `sqlite`: shadow mode serving the SQLite index next to `indexFile`. */
async function serverConfiguration (cwd: string, space: string, indexFile: string, password: string, sqlite = false): Promise<void> {
    fs.writeFileSync (path.join (cwd, 'etc', 'server.json'), JSON.stringify ({ httpPort: 0 }) + '\n', { mode: 0o600 });
    const store = await ManagementStore.open (path.join (cwd, 'etc'));
    const passwordHash = await argon2.hash (password);
    await store.update (draft => {
        draft.repositories.push ({ id: 'bench', name: 'Benchmark', location: path.join (cwd, 'no-repository') } as typeof draft.repositories[number]);
        draft.sources.push ({ id: 'bench', name: 'Benchmark', origin: { type: 'external' },
            destinations: [{ id: space, name: space, repository: 'bench', indexFile, ...sqlite ? { indexFormats: ['bot', 'sqlite'], servedIndex: 'sqlite' } : {} }] } as unknown as typeof draft.sources[number]);
        draft.users.push ({ id: 'bench', enabled: true, admin: false, passwordHash, access: { bench: 'browse' } } as unknown as typeof draft.users[number]);
    });
    const plan = destinationPlans (store.snapshot ()).find (item => item.id === space);
    if (!plan) throw Error ('no destination plan for ' + space);
    await recordIndexRepository (plan);
    if (sqlite) await recordIndexRepository (plan, sqliteFile (plan));
}

/** Starts `dist/server.js` in `cwd` and waits until it listens and has opened its trees. */
async function startServer (cwd: string): Promise<{ url: string; child: ChildProcess; stop: () => Promise<void> }> {
    const log = fs.openSync (path.join (cwd, 'server.log'), 'a', 0o600);
    const child = spawn (NODE, [SERVER], { cwd, stdio: ['ignore', 'pipe', log] });
    let port: number | null = null, opened = false, text = '';
    const ready = new Promise<void> ((resolve, reject) => {
        const timer = setTimeout (() => reject (Error ('server did not start: ' + text.slice (-500))), 60000);
        child.stdout?.on ('data', (chunk: Buffer) => {
            fs.writeSync (log, chunk);
            if (port !== null && opened) return;
            text += chunk.toString ('utf8');
            port ??= Number (/listening on port (\d+)/.exec (text)?.[1] ?? NaN) || null;
            opened ||= text.includes ('All data opened successfully');
            if (port !== null && opened) { clearTimeout (timer); resolve (); }
        });
        child.on ('exit', code => { clearTimeout (timer); reject (Error ('server exited with ' + String (code) + ': ' + text.slice (-500))); });
    });
    await ready;
    return {
        url: 'http://127.0.0.1:' + String (port), child,
        stop: async () => {
            const exited = new Promise<void> (resolve => { child.once ('exit', () => resolve ()); });
            child.kill ('SIGTERM');
            await Promise.race ([exited, sleep (10000)]);
            if (child.exitCode === null) child.kill ('SIGKILL');
            fs.closeSync (log);
        }
    };
}

const USAGE = `Usage: node dist/bench/run.js --profile smoke|reduced|full [--run-id ID] [--results DIR]
        [--spaces S1,S2] [--stages 0,2,3] [--archives N|S1=N,…] [--scale F|S1=F,…] [--formats bot,sq1,sq2,sq2d]
        [--runs N] [--cold-runs N] [--after-runs N] [--crash-runs N] [--server-runs N] [--append-days N] [--clients 1,4,16] [--seed S]`;

export async function main (argv: string[]): Promise<void> {
    const values = new Map<string, string> ();
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i] ?? '';
        const value = argv[i + 1];
        if (!arg.startsWith ('--') || value === undefined) throw Error (USAGE);
        values.set (arg.slice (2), value);
        i++;
    }
    const base = PROFILES[values.get ('profile') ?? ''];
    if (!base) throw Error (USAGE);
    const profile: Profile = structuredClone (base);
    const spaces = values.get ('spaces')?.split (',').map (s => s.trim ().toUpperCase ()) ?? profile.spaces.map (plan => plan.space);
    for (const space of spaces) if (!(SPACE_IDS as readonly string[]).includes (space)) throw Error ('unknown space ' + space);
    profile.spaces = profile.spaces.filter (plan => spaces.includes (plan.space));
    const archives = values.get ('archives'), scale = values.get ('scale');
    if (archives !== undefined) for (const [space, n] of perSpace (archives, spaces as SpaceId[])) { const plan = profile.spaces.find (p => p.space === space); if (plan) plan.archives = Math.round (n); }
    if (scale !== undefined) for (const [space, n] of perSpace (scale, spaces as SpaceId[])) { const plan = profile.spaces.find (p => p.space === space); if (plan) plan.scale = n; }
    const list = (name: string) => values.get (name)?.split (',').map (Number);
    profile.stages = list ('stages') ?? profile.stages;
    profile.clients = list ('clients') ?? profile.clients;
    const number = (name: string, fallback: number) => { const value = values.get (name); return value === undefined ? fallback : Number (value); };
    profile.runs = number ('runs', profile.runs);
    profile.coldRuns = number ('cold-runs', profile.coldRuns);
    profile.appendDays = number ('append-days', profile.appendDays);
    profile.afterRuns = number ('after-runs', profile.afterRuns);
    profile.crashRuns = number ('crash-runs', profile.crashRuns);
    profile.serverRuns = number ('server-runs', profile.serverRuns);
    const formats = (values.get ('formats')?.split (',') ?? [...FORMAT_IDS]) as FormatId[];
    for (const f of formats) if (!FORMAT_IDS.includes (f)) throw Error ('unknown format ' + f);
    if (formats[0] !== 'bot') throw Error ('--formats must start with bot (the reference)');
    const seed = number ('seed', 1);
    const id = values.get ('run-id') ?? new Date ().toISOString ().slice (0, 10) + '-' + profile.name;
    const dir = path.resolve (values.get ('results') ?? path.join (ROOT, 'results'), id);
    fs.mkdirSync (dir, { recursive: true, mode: 0o700 });
    const runFile = path.join (dir, 'run.json');
    if (fs.existsSync (runFile)) {
        const previous = JSON.parse (fs.readFileSync (runFile, 'utf8')) as { profile: Profile; seed: number };
        for (const plan of profile.spaces) {
            const old = previous.profile.spaces.find (p => p.space === plan.space);
            if (old && (old.scale !== plan.scale || old.archives !== plan.archives || previous.seed !== seed || previous.profile.appendDays !== profile.appendDays)) {
                throw Error (`${id} was started with other settings for ${plan.space}; use another --run-id`);
            }
        }
    }
    // A copy of the build outside the checkout names its commit in BENCH_COMMIT.
    const commit = spawnSync ('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout?.trim () || process.env.BENCH_COMMIT || null;
    const runs = fs.existsSync (runFile) ? (JSON.parse (fs.readFileSync (runFile, 'utf8')) as { invocations?: unknown[] }).invocations ?? [] : [];
    fs.writeFileSync (runFile, JSON.stringify ({ id, profile, formats, seed, commit, retention: DEFAULT_RETENTION,
        invocations: [...runs, { at: new Date ().toISOString (), argv: ['node', 'dist/bench/run.js', ...argv] }] }, null, 1) + '\n');
    await new Harness (dir, profile, formats, seed).run ();
}

if (require.main === module) {
    main (process.argv.slice (2)).catch ((error: unknown) => {
        console.error ('* ' + (error instanceof Error ? error.message : String (error)));
        process.exitCode = 1;
    });
}
