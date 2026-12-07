/**
 * Report generator (VALIDATE_SQLITE_FOR_INDEX.md §11): reads the JSONL results of `bench/run` in
 * `results/<run-id>/` and writes `report.md` (tables per space and format, the criteria of §11 with
 * PASS/FAIL/n.a.) and CSV files next to it.
 *
 *   node dist/bench/report.js results/<run-id> [--out FILE] [--title TEXT]
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { distribution, median, type Distribution } from './report-stats';

type Rec = Record<string, unknown>;
const IO_TYPES = ['ff', 'page', 'decorate', 'exact'] as const;

/** Every record of a JSONL file (missing file: none). */
export async function readJsonl (file: string): Promise<Rec[]> {
    const records: Rec[] = [];
    await eachJsonl (file, record => { records.push (record); });
    return records;
}
/** Streams a JSONL file record by record. */
export async function eachJsonl (file: string, each: (record: Rec) => void): Promise<void> {
    if (!fs.existsSync (file)) return;
    const lines = readline.createInterface ({ input: fs.createReadStream (file, 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) if (line.trim () !== '') each (JSON.parse (line) as Rec);
}

function num (value: unknown): number | null { return typeof value === 'number' && Number.isFinite (value) ? value : null; }
function str (value: unknown): string { return typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify (value); }
function obj (value: unknown): Rec { return typeof value === 'object' && value !== null && !Array.isArray (value) ? value as Rec : {}; }
function sum (values: (number | null)[]): number | null {
    const known = values.filter ((value): value is number => value !== null);
    return known.length ? known.reduce ((a, b) => a + b, 0) : null;
}

/** Milliseconds with 2–3 significant digits. */
export function fmtMs (value: number | null | undefined): string {
    if (value === null || value === undefined || !Number.isFinite (value)) return '–';
    if (value >= 100) return String (Math.round (value));
    if (value >= 10) return value.toFixed (1);
    if (value >= 1) return value.toFixed (2);
    return value.toFixed (3);
}
/** Bytes in B/kB/MB/GB (decimal). */
export function fmtBytes (value: number | null | undefined): string {
    if (value === null || value === undefined || !Number.isFinite (value)) return '–';
    const units = ['B', 'kB', 'MB', 'GB', 'TB'];
    let unit = 0, scaled = value;
    while (Math.abs (scaled) >= 1000 && unit < units.length - 1) { scaled /= 1000; unit++; }
    return (unit === 0 ? String (Math.round (scaled)) : scaled.toFixed (scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2)) + ' ' + (units[unit] ?? '');
}
function fmtRatio (value: number | null): string { return value === null || !Number.isFinite (value) ? '–' : value.toFixed (2) + '×'; }
function fmtDist (d: Distribution | undefined): string {
    return d && d.n ? `${fmtMs (d.p50)} / ${fmtMs (d.p95)} / ${fmtMs (d.p99)} / ${fmtMs (d.max)}` : '–';
}

/** A Markdown table. */
export function table (header: string[], rows: string[][]): string {
    const escape = (cell: string) => cell.replace (/\|/g, '\\|').replace (/\n/g, ' ');
    return ['| ' + header.map (escape).join (' | ') + ' |', '|' + header.map (() => ' --- ').join ('|') + '|', ...rows.map (row => '| ' + row.map (escape).join (' | ') + ' |')].join ('\n') + '\n';
}
function csv (header: string[], rows: (string | number | null | boolean)[][]): string {
    const cell = (value: string | number | null | boolean) => {
        const text = value === null ? '' : String (value);
        return /[",\n]/.test (text) ? '"' + text.replace (/"/g, '""') + '"' : text;
    };
    return [header.join (','), ...rows.map (row => row.map (cell).join (','))].join ('\n') + '\n';
}

/** Latencies of step files: workflow → step type → reader label → ms values (and `sync` values). */
type Buckets = Map<string, Map<string, Map<string, number[]>>>;
function bucket (buckets: Buckets, w: string, type: string, label: string): number[] {
    let byType = buckets.get (w);
    if (!byType) buckets.set (w, byType = new Map<string, Map<string, number[]>> ());
    let byLabel = byType.get (type);
    if (!byLabel) byType.set (type, byLabel = new Map<string, number[]> ());
    let list = byLabel.get (label);
    if (!list) byLabel.set (label, list = []);
    return list;
}
async function stepBuckets (file: string, filter: (step: Rec) => boolean = () => true): Promise<{ ms: Buckets; sync: Buckets }> {
    const ms: Buckets = new Map<string, Map<string, Map<string, number[]>>> (), sync: Buckets = new Map<string, Map<string, Map<string, number[]>>> ();
    await eachJsonl (file, step => {
        if (step.error !== undefined || !filter (step)) return;
        const w = str (step.w), type = str (step.type);
        for (const [label, value] of Object.entries (obj (step.ms))) if (typeof value === 'number') bucket (ms, w, type, label).push (value);
        for (const [label, value] of Object.entries (obj (step.sync))) if (typeof value === 'number') bucket (sync, w, type, label).push (value);
    });
    return { ms, sync };
}
function allOf (buckets: Buckets, label: string, types: readonly string[], workflows?: readonly string[]): number[] {
    const values: number[] = [];
    for (const [w, byType] of buckets) {
        if (workflows && !workflows.includes (w)) continue;
        for (const [type, byLabel] of byType) if (types.includes (type)) values.push (...byLabel.get (label) ?? []);
    }
    return values;
}

interface Verdict { result: 'PASS' | 'FAIL' | 'n.a.'; detail: string }
function verdict (ok: boolean | null, detail: string): Verdict { return { result: ok === null ? 'n.a.' : ok ? 'PASS' : 'FAIL', detail }; }
function showVerdict (v: Verdict): string { return v.result + (v.detail ? ' (' + v.detail + ')' : ''); }

/** Builds the report of a run directory; returns the Markdown and writes the CSV files. */
export async function buildReport (dir: string, options: { title?: string } = {}): Promise<string> {
    const read = (name: string) => readJsonl (path.join (dir, name));
    const run = fs.existsSync (path.join (dir, 'run.json')) ? JSON.parse (fs.readFileSync (path.join (dir, 'run.json'), 'utf8')) as Rec : {};
    const machine = fs.existsSync (path.join (dir, 'machine.json')) ? JSON.parse (fs.readFileSync (path.join (dir, 'machine.json'), 'utf8')) as Rec : null;
    const profile = obj (run.profile);
    const formats = (Array.isArray (run.formats) ? run.formats : ['bot', 'sq1', 'sq2', 'sq2d']) as string[];
    const sqlite = formats.filter (f => f !== 'bot');
    const spacePlans = (Array.isArray (profile.spaces) ? profile.spaces : []) as Rec[];
    const [calibration, generation, sizes, smoke, fetch, append, memory, server, crash] = await Promise.all (
        ['calibration', 'generation', 'sizes', 'smoke', 'fetch', 'append', 'memory', 'server', 'crash'].map (name => read (name + '.jsonl')));
    const spaces = [...new Set ([...spacePlans.map (plan => str (plan.space)), ...[...generation ?? [], ...smoke ?? []].map (r => str (r.space))])].filter (Boolean).sort ();
    const name = str (profile.name) || 'unknown';
    const out: string[] = [];
    const csvFiles: Record<string, string> = {};

    out.push (`# ${options.title ?? 'SQLite restore index: benchmark results'}\n`);
    out.push (`Run \`${str (run.id)}\`, profile **${name}**, seed ${str (run.seed)}, commit \`${str (run.commit).slice (0, 12) || 'unknown'}\`. Generated by \`bench/report\` from \`results/${str (run.id)}/\`.\n`);
    if (name !== 'full') {
        out.push (`> **This is a ${name} profile. Its results do not decide the question** (VALIDATE_SQLITE_FOR_INDEX.md §10–11):`
            + ' the spaces are scaled down, there are fewer archives than in production, and the machine is smaller than §10 asks for.'
            + ' They check the tools and show tendencies; the decision needs the full profile on the big machine.\n');
    }
    if (spacePlans.length) {
        out.push (table (['Space', 'Scale', 'Archives (stage 2)', 'Appended (stage 4)', 'Stages'], spacePlans.map (p => [str (p.space), str (p.scale), str (p.archives), str (profile.appendDays), (Array.isArray (profile.stages) ? profile.stages : []).join (', ')])));
    }

    // Machine
    if (machine) {
        const tools = obj (machine.tools);
        const disk = (calibration ?? []).find (r => r.kind === 'disk');
        out.push ('## Machine\n');
        out.push (table (['Item', 'Value'], [
            ['CPU', `${str (machine.cpu)} (${str (machine.cores)} logical cores)`],
            ['Memory', `${fmtBytes (num (machine.memoryBytes))} (available at start ${fmtBytes (num (machine.memAvailableBytes))}), swap ${fmtBytes (num (machine.swapBytes))}`],
            ['Work disk', `${str (machine.device)}, ${fmtBytes (num (machine.freeBytes))} free of ${fmtBytes (num (machine.totalBytes))}`],
            ['Block devices / RAID', `${str (machine.blockDevices).replace (/\n/g, '; ')} ${machine.raid ? '— ' + str (machine.raid).replace (/\n/g, '; ') : ''}`],
            ['System', `Linux ${str (machine.kernel)}, Node ${str (machine.node)}, SQLite ${str (machine.sqlite)}, uid ${str (machine.uid)}, load ${str (machine.loadAverage)}`],
            ['Cold cache', str (tools.evict) === 'drop_caches' ? 'drop_caches' : str (tools.evict) === 'fadvise' ? 'per file: `dd iflag=nocache count=0` (POSIX_FADV_DONTNEED); /proc/sys/vm/drop_caches not writable' : 'not available (warm only)'],
            ['/usr/bin/time -v', tools.timeVerbose === true ? 'yes' : 'no (CLI --metrics: process.resourceUsage + /proc/self/io)'],
            ['Memory limits', obj (tools.memoryLimit).available === true ? 'systemd-run' : 'not available: ' + str (obj (tools.memoryLimit).reason)],
            ...disk ? [['Disk test (1 GiB file)', `sequential write ${str (disk.sequentialWriteMBps)} MB/s, read ${str (disk.sequentialReadMBps)} MB/s, random 4 KiB read p50 ${str (obj (disk.random4k).p50Ms)} ms, p99 ${str (obj (disk.random4k).p99Ms)} ms (${str (obj (disk.random4k).iops)} IOPS, cache: ${str (disk.evict)})`]] : []
        ]));
        const generators = (calibration ?? []).filter (r => r.kind === 'generator');
        if (generators.length) {
            out.push (table (['Space', 'Scale', 'Entries', 'Generator lines/s', 'MB/s'], generators.map (r => {
                const t = obj (r.throughput);
                return [str (r.space), str (r.scale), str (t.entries), str (obj (t.encode).linesPerSecond), str (obj (t.encode).mbPerSecond)];
            })));
        }
    }

    // Correctness
    out.push ('## Correctness\n');
    const checkRows: string[][] = [];
    for (const record of [...smoke ?? [], ...append ?? []].filter (r => r.check === 'compare')) {
        checkRows.push ([str (record.space), 'stage ' + str (record.stage) + ' ' + str (record.label), 'compare bot/' + str (record.format) + ' (' + (str (record.mode) || (record.full === true ? 'all' : 'sample')) + ')',
            record.equal === true ? 'equal' : '**DIFFERENT**', `${str (record.directories)} directories, ${str (record.pages)} pages, ${str (record.histories)} histories`]);
    }
    const simChecks = [...smoke ?? [], ...append ?? []].filter (r => r.check === 'select-sim');
    for (const record of [...simChecks, ...(fetch ?? []).filter (r => r.mode === 'warm')]) {
        const summary = obj (record.summary);
        const parity = obj (summary.parity), truth = obj (summary.truth);
        checkRows.push ([str (record.space), record.stage === 3 ? 'stage 3 warm' : 'stage ' + str (record.stage) + ' ' + str (record.label), 'select-sim parity + truth (all workflows)',
            num (parity.differences) === 0 && num (truth.mismatches) === 0 ? 'ok' : '**' + str (parity.differences) + ' differences, ' + str (truth.mismatches) + ' truth mismatches**',
            `${str (parity.compared)} comparisons, ${str (truth.checked)} truth checks${truth.bound === false ? ' (truth not bound)' : ''}, ${str ((summary.errors as unknown[] | undefined)?.length ?? 0)} errors`]);
    }
    out.push (checkRows.length ? table (['Space', 'When', 'Check', 'Result', 'Coverage'], checkRows) : 'No correctness checks recorded.\n');
    const differences = [...simChecks, ...fetch ?? []].flatMap (r => (obj (r.summary).differences as Rec[] | undefined) ?? []);
    if (differences.length) out.push ('First differences:\n\n```json\n' + differences.slice (0, 5).map (d => JSON.stringify (d)).join ('\n') + '\n```\n');
    const issues = [...simChecks, ...fetch ?? []].flatMap (r => (obj (r.summary).truthIssues as Rec[] | undefined) ?? []);
    if (issues.length) out.push ('First truth mismatches:\n\n```json\n' + issues.slice (0, 5).map (d => JSON.stringify (d)).join ('\n') + '\n```\n');

    // Generation
    const adds = (generation ?? []).filter (r => r.op === 'add' && r.ok === true);
    const genCsv: (string | number | null | boolean)[][] = [];
    const final = new Map<string, number | null> ();
    if (adds.length) {
        out.push ('## Generation (stage 2)\n');
        out.push ('Every archive added to every format as its own process (`index-cli add`, bot: `tree.js -c -i`). CPU, RSS and bytes come from the CLI\'s `--metrics` (self + tree.js); bytes are `/proc/<pid>/io` `write_bytes`. Peak disk: the format\'s directory sampled every 200 ms (bOt `.new`, SQLite WAL and temporary files).\n');
        const rows: string[][] = [];
        for (const space of spaces) {
            const parse = (generation ?? []).filter (r => r.space === space && r.op === 'parse');
            for (const f of formats) {
                const list = adds.filter (r => r.space === space && r.format === f).sort ((a, b) => (num (a.k) ?? 0) - (num (b.k) ?? 0));
                if (!list.length) continue;
                const metrics = list.map (r => obj (r.metrics));
                const last = list.at (-1);
                final.set (space + ':' + f, num (last?.fileSize));
                rows.push ([space, f, String (list.length), fmtMs (sum (list.map (r => num (r.ms)))), fmtMs (sum (metrics.map (m => (num (m.cpuUserMs) ?? 0) + (num (m.cpuSystemMs) ?? 0)))),
                    fmtBytes (Math.max (...metrics.map (m => num (m.maxRssKiB) ?? 0)) * 1024), fmtBytes (sum (metrics.map (m => num (m.writeBytes)))), fmtBytes (num (last?.fileSize)),
                    fmtBytes (Math.max (...list.map (r => num (obj (r.disk).peak) ?? 0))), f === 'sq2d' ? String (list.filter (r => r.fallback === true).length) : '']);
                for (const r of list) {
                    const m = obj (r.metrics);
                    genCsv.push ([space, f, str (r.op), num (r.k), num (r.ms), (num (m.cpuUserMs) ?? 0) + (num (m.cpuSystemMs) ?? 0), num (m.maxRssKiB), num (m.writeBytes), num (m.readBytes), num (r.fileSize), num (obj (r.disk).peak), r.fallback === true, num (r.lines)]);
                }
            }
            if (parse.length) rows.push ([space, 'parse only', String (parse.length), fmtMs (sum (parse.map (r => num (r.ms)))), '', '', '', '', '', '']);
        }
        out.push (table (['Space', 'Format', 'Adds', 'Total time (ms)', 'CPU (ms)', 'Max RSS', 'Written', 'Size at end', 'Peak disk', 'sq2d listing fallbacks'], rows));
        // Growth curves.
        for (const space of spaces) {
            const ks = [...new Set (adds.filter (r => r.space === space).map (r => num (r.k) ?? 0))].sort ((a, b) => a - b);
            if (ks.length < 2) continue;
            const pick = [...new Set ([0, 0.25, 0.5, 0.75, 1].map (q => ks[Math.round (q * (ks.length - 1))] ?? 0))];
            out.push (`Per-archive add time and file size, ${space}:\n`);
            out.push (table (['Archive', ...formats], pick.map (k => [String (k), ...formats.map (f => {
                const r = adds.find (item => item.space === space && item.format === f && item.k === k);
                return r ? `${fmtMs (num (r.ms))} ms, ${fmtBytes (num (r.fileSize))}` : '–';
            })])));
        }
        const oneShots = (generation ?? []).filter (r => String (r.op).startsWith ('one-shot'));
        if (oneShots.length) {
            out.push ('One-shot builds from all listings of stage 2:\n');
            out.push (table (['Space', 'Build', 'Result', 'Time (ms)', 'Max RSS', 'Written', 'Size'], oneShots.map (r => [str (r.space), '`' + (r.format === 'bot' ? 'tree.js -c -m' : 'index-cli build --bulk (v2)') + '`',
                r.ok === true ? 'ok' : 'failed (' + str (r.code ?? r.signal) + ')', fmtMs (num (r.ms)), fmtBytes ((num (obj (r.metrics).maxRssKiB) ?? NaN) * 1024), fmtBytes (num (obj (r.metrics).writeBytes)), fmtBytes (num (r.fileSize))])));
        }
        csvFiles['generation.csv'] = csv (['space', 'format', 'op', 'k', 'ms', 'cpu_ms', 'max_rss_kib', 'write_bytes', 'read_bytes', 'file_size', 'peak_disk', 'fallback', 'lines'], genCsv);
    }

    // Sizes
    const sizeRows: string[][] = [], sizeCsv: (string | number | null)[][] = [];
    const tableRows: string[][] = [];
    for (const record of sizes ?? []) {
        const stats = obj (record.stats);
        sizeRows.push ([str (record.space), 'stage ' + str (record.stage), str (record.k), str (record.format), fmtBytes (num (stats.fileSize)), str (stats.entries), str (stats.pageCount), fmtBytes (num (stats.walSize))]);
        sizeCsv.push ([str (record.space), str (record.format), num (record.stage), num (record.k), '', num (stats.fileSize)]);
        for (const t of (stats.tables as Rec[] | undefined) ?? []) {
            sizeCsv.push ([str (record.space), str (record.format), num (record.stage), num (record.k), str (t.name), num (t.bytes)]);
            if (record.stage === 2) tableRows.push ([str (record.space), str (record.format), str (t.name), fmtBytes (num (t.bytes)), str (t.pages), num (t.payload) !== null && num (t.bytes) ? Math.round (100 * (num (t.payload) ?? 0) / (num (t.bytes) ?? 1)) + ' %' : '–']);
        }
    }
    if (sizeRows.length) {
        out.push ('## Index sizes\n');
        out.push (table (['Space', 'When', 'Archives', 'Format', 'File size', 'Entries', 'Pages', 'WAL'], sizeRows));
        if (tableRows.length) {
            out.push ('SQLite size per table and index (`dbstat`, after stage 2):\n');
            out.push (table (['Space', 'Format', 'Table / index', 'Bytes', 'Pages', 'Payload'], tableRows));
        }
        csvFiles['sizes.csv'] = csv (['space', 'format', 'stage', 'k', 'table', 'bytes'], sizeCsv);
    }

    // Appending
    const appendOps = (append ?? []).filter (r => r.op === 'add' || r.op === 'remove');
    const dayCost = new Map<string, { ms: number; bytes: number; days: number }> ();
    if (appendOps.length) {
        out.push ('## Appending with daily pruning (stage 4)\n');
        out.push (`Archives ${str (obj (spacePlans[0]).archives ?? '')}+1 … +${str (profile.appendDays)}, each followed by \`borg prune --keep-daily 14 --keep-weekly 8 --keep-monthly 24\` semantics on the archive names; a W1/W4 query loop (one run every 25 ms) reads the same index meanwhile.\n`);
        const rows: string[][] = [], appendCsv: (string | number | null | boolean)[][] = [];
        for (const space of spaces) {
            for (const f of formats) {
                const list = appendOps.filter (r => r.space === space && r.format === f);
                if (!list.length) continue;
                const addsF = list.filter (r => r.op === 'add'), removes = list.filter (r => r.op === 'remove');
                const days = new Map<number, { ms: number; bytes: number }> ();
                for (const r of list) {
                    const day = num (r.day) ?? 0;
                    const entry = days.get (day) ?? { ms: 0, bytes: 0 };
                    entry.ms += num (r.ms) ?? 0;
                    entry.bytes += num (obj (r.metrics).writeBytes) ?? 0;
                    days.set (day, entry);
                    appendCsv.push ([space, f, day, str (r.op), str (r.archive), num (r.ms), num (obj (r.metrics).writeBytes), num (r.fileSize), num (obj (r.disk).peak)]);
                }
                const totals = { ms: [...days.values ()].reduce ((a, b) => a + b.ms, 0), bytes: [...days.values ()].reduce ((a, b) => a + b.bytes, 0), days: days.size };
                dayCost.set (space + ':' + f, totals);
                const bot = dayCost.get (space + ':bot');
                rows.push ([space, f, `${String (addsF.length)} × ${fmtMs (median (addsF.map (r => num (r.ms) ?? NaN)))}`, removes.length ? `${String (removes.length)} × ${fmtMs (median (removes.map (r => num (r.ms) ?? NaN)))}` : '0',
                    fmtMs (median ([...days.values ()].map (d => d.ms))), fmtBytes (median ([...days.values ()].map (d => d.bytes))), fmtMs (totals.ms), fmtBytes (totals.bytes),
                    f === 'bot' || !bot ? '' : `${fmtRatio (totals.ms / bot.ms)} time, ${fmtRatio (totals.bytes / bot.bytes)} bytes`, fmtBytes (Math.max (...list.map (r => num (obj (r.disk).peak) ?? 0)))]);
            }
        }
        out.push (table (['Space', 'Format', 'Adds × median ms', 'Removals × median ms', 'Day (add + prune) median ms', 'Day median written', 'All days ms', 'All days written', 'vs bot', 'Peak disk'], rows));
        csvFiles['append.csv'] = csv (['space', 'format', 'day', 'op', 'archive', 'ms', 'write_bytes', 'file_size', 'peak_disk'], appendCsv);

        // Queries during writes.
        const qRows: string[][] = [];
        for (const space of spaces) {
            for (const f of formats) {
                const windows = (append ?? []).filter (r => r.op === 'queries' && r.space === space && r.format === f).flatMap (r => (r.windows as [number, number][] | undefined) ?? []);
                // Error steps per workflow (the summary lists at most 50 messages).
                const errors = (append ?? []).filter (r => r.op === 'queries' && r.space === space && r.format === f).reduce ((total, r) => {
                    const counted = Object.values (obj (obj (r.summary).workflows)).reduce<number> ((sum, w) => sum + (num (obj (w).errors) ?? 0), 0);
                    return total + (counted || ((obj (r.summary).errors as unknown[] | undefined)?.length ?? 0));
                }, 0);
                if (!windows.length) continue;
                const during: number[] = [], idle: number[] = [];
                await eachJsonl (path.join (dir, `append-queries-${space}-${f}.jsonl`), step => {
                    if (step.error !== undefined || !['ff', 'page', 'decorate'].includes (str (step.type))) return;
                    const t = num (step.t) ?? 0, ms = num (obj (step.ms)[f]);
                    if (ms === null) return;
                    (windows.some (([start, end]) => t >= start && t <= end) ? during : idle).push (ms);
                });
                qRows.push ([space, f, fmtDist (distribution (idle)), String (idle.length), fmtDist (distribution (during)), String (during.length), String (errors)]);
            }
        }
        if (qRows.length) {
            out.push ('Query latency (ms, p50 / p95 / p99 / max of ff, page and decorate steps) of the W1/W4 loop, outside and during the index writes:\n');
            out.push (table (['Space', 'Format', 'Idle', 'n', 'During writes', 'n', 'Failed runs (archive table changed)'], qRows));
        }
    }

    // Fetching
    const warmSteps = new Map<string, { ms: Buckets; sync: Buckets }> (), coldSteps = new Map<string, Buckets> ();
    // Maximum event-loop delay of the cold passes over W1–W5 (one UI request at a time). W6 is left out: its selection
    // rebuild and exact-count walk do not yield, so its delay mixes the tool's work with the reader's.
    const eld = new Map<string, number> ();
    const fetchCsv: (string | number | null)[][] = [];
    for (const space of spaces) {
        const warmFile = path.join (dir, `fetch-${space}-warm.jsonl`);
        if (fs.existsSync (warmFile)) warmSteps.set (space, await stepBuckets (warmFile));
        for (const f of formats) {
            const coldFile = path.join (dir, `fetch-${space}-cold-${f}.jsonl`);
            if (!fs.existsSync (coldFile)) continue;
            const { ms } = await stepBuckets (coldFile);
            const existing: Buckets = coldSteps.get (space) ?? new Map<string, Map<string, Map<string, number[]>>> ();
            for (const [w, byType] of ms) for (const [type, byLabel] of byType) for (const [label, values] of byLabel) bucket (existing, w, type, label).push (...values);
            coldSteps.set (space, existing);
        }
        for (const record of (fetch ?? []).filter (r => r.space === space && r.mode === 'cold')) {
            const f = str ((record.formats as unknown[] | undefined)?.[0]);
            const workflows = Object.entries (obj (obj (record.summary).workflows));
            const max = (list: [string, unknown][]) => Math.max (0, ...list.map (([, w]) => num (obj (obj (w).eventLoop).max) ?? 0));
            eld.set (space + ':' + f, max (workflows.filter (([w]) => w !== 'W6')));
        }
    }
    if (warmSteps.size || coldSteps.size) {
        out.push ('## Fetching (stage 3)\n');
        out.push ('select-sim in-process: warm = one pass with every format answering every step in a fixed order (bot first), cold = one pass per format, page cache of the index file dropped and the reader reopened before each workflow run. Cells: p50 / p95 / p99 / max in ms. `ff` files-first listing, `page` one backup-first page, `decorate` the files-first listing the page loads after the last page of a directory, `exact` W6 exact count at the chosen archive.\n');
        for (const space of spaces) {
            for (const [mode, buckets] of [['warm', warmSteps.get (space)?.ms], ['cold', coldSteps.get (space)]] as const) {
                if (!buckets) continue;
                const rows: string[][] = [];
                for (const w of [...buckets.keys ()].sort ()) {
                    for (const type of IO_TYPES) {
                        const byLabel = buckets.get (w)?.get (type);
                        if (!byLabel) continue;
                        rows.push ([w, type, ...formats.map (f => {
                            const d = distribution (byLabel.get (f) ?? []);
                            if (d.n) fetchCsv.push ([space, mode, f, w, type, d.n, d.p50, d.p95, d.p99, d.max]);
                            return fmtDist (d);
                        })]);
                    }
                }
                out.push (`${space}, ${mode}:\n`);
                out.push (table (['Workflow', 'Step', ...formats], rows));
            }
        }
        // Event-loop blocking.
        const blockRows: string[][] = [];
        for (const space of spaces) {
            const sync = warmSteps.get (space)?.sync;
            if (!sync && !formats.some (f => eld.has (space + ':' + f))) continue;
            blockRows.push ([space, ...formats.map (f => {
                const d = distribution (sync ? allOf (sync, f, IO_TYPES) : []);
                // 0: no timer fired during the pass (select-sim before it yielded between steps).
                return `${fmtMs (d.p99)} / ${fmtMs (d.max)} · ${fmtMs (eld.get (space + ':' + f) || null)}`;
            })]);
        }
        out.push ('Event-loop blocking (ms): synchronous part of a warm call p99 / max (the SQLite reader is synchronous, so this is its whole call; bOt reads asynchronously) · maximum event-loop delay of the cold pass over W1–W5 (`monitorEventLoopDelay`; select-sim yields after every request, as a server does between requests) . W6 is left out: its exact-count walk reads up to 20 000 entries without yielding, so the `exact` latency above is its blocking time. `–`: not measured (a pass run before select-sim yielded between steps).\n');
        out.push (table (['Space', ...formats], blockRows));
        const rssRows = (fetch ?? []).filter (r => r.mode === 'cold').map (r => {
            const p = obj (obj (r.summary).process);
            return [str (r.space), str ((r.formats as unknown[] | undefined)?.[0]), fmtBytes ((num (p.maxRssKiB) ?? NaN) * 1024), fmtBytes (num (p.readBytes)), fmtBytes (num (p.readChars))];
        });
        if (rssRows.length) {
            out.push ('Reader process of the cold passes (select-sim with one reader):\n');
            out.push (table (['Space', 'Format', 'Max RSS', 'Read from storage', 'Read incl. cache'], rssRows));
        }
        csvFiles['fetch.csv'] = csv (['space', 'mode', 'format', 'workflow', 'type', 'n', 'p50', 'p95', 'p99', 'max'], fetchCsv);
    }

    // Server
    if ((server ?? []).length) {
        out.push ('## Server (stage 6)\n');
        const rows: string[][] = [];
        for (const r of server ?? []) {
            if (r.skipped === true) { rows.push ([str (r.space), str (r.format), '', 'skipped: ' + str (r.reason), '', '', '']); continue; }
            if (r.error !== undefined) { rows.push ([str (r.space), str (r.format), '', 'error: ' + str (r.error), '', '', '']); continue; }
            const workflows = obj (obj (r.summary).workflows);
            const latency = (type: string) => {
                const values: Distribution[] = [];
                for (const w of Object.values (workflows)) { const d = obj (obj (obj (w).latency)['http-' + str (r.format)])[type]; if (d) values.push (d as Distribution); }
                return values.map (d => `${String (Object.keys (workflows).length > 1 ? '' : '')}${fmtMs (d.p50)} / ${fmtMs (d.p95)} / ${fmtMs (d.p99)}`).join (' · ');
            };
            rows.push ([str (r.space), str (r.format), str (r.clients), r.ok === true ? `${Math.round (num (r.stepsPerSecond) ?? 0)} steps/s` : 'failed', latency ('ff'), latency ('page'), fmtBytes ((num (r.serverRssKiB) ?? NaN) * 1024)]);
        }
        out.push ('`dist/server.js` with a generated configuration; select-sim `--http` signs in like the web UI and runs W1 + W4. Latency p50 / p95 / p99 (ms), W1 · W4.\n');
        out.push (table (['Space', 'Format', 'Clients', 'Throughput', 'ff (W1 · W4 decorate)', 'page (W4)', 'Server peak RSS'], rows));
    }

    // Memory limits
    if ((memory ?? []).length) {
        out.push ('## Memory limits (stage 5)\n');
        const skipped = (memory ?? []).filter (r => r.skipped === true);
        if (skipped.length) out.push (`Skipped: ${str (skipped[0]?.reason)}.\n`);
        const rows = (memory ?? []).filter (r => r.skipped !== true).map (r => [str (r.space), str (r.limit), str (r.format), str (r.op), r.ok === true ? 'ok' : 'FAILED (' + str (r.code ?? r.signal) + ')', fmtMs (num (r.ms))]);
        if (rows.length) out.push (table (['Space', 'MemoryMax', 'Format', 'Step', 'Result', 'ms'], rows));
    }

    // Crash safety
    if ((crash ?? []).length) {
        out.push ('## Crash safety (stage 7)\n');
        out.push ('`kill -9` of the builder\'s process group at a random point of an add (uniform in 10–90 % of a clean add\'s time), then: a fresh read-only open (as a reader process would), `compare` with the copy from before the add, a W1 run with parity against that copy, and the same add again (compared with a clean add).\n');
        out.push (table (['Space', 'Format', 'Killed after', 'Journal left', 'Read-only open', 'State after recovery', 'W1 parity', 'Add again'], (crash ?? []).map (r => r.error !== undefined ? [str (r.space), str (r.format), 'error: ' + str (r.error), '', '', '', '', ''] : [
            str (r.space), str (r.format), r.killed === true ? `${str (r.killAfterMs)} of ${str (r.cleanMs)} ms` : 'add finished first',
            Object.entries (obj (r.journalAfterKill)).map (([k, v]) => k + ' ' + fmtBytes (num (v))).join (', ') + (num (r.leftoverNewBytes) ? '.new ' + fmtBytes (num (r.leftoverNewBytes)) : ''),
            r.readOnlyOpen === 'ok' ? 'ok' : 'failed' + (r.recoveredBy ? ', recovered by a ' + str (r.recoveredBy) : ''), str (r.state) + (r.integrity ? ', quick_check ' + str (r.integrity) : ''),
            str (obj (r.w1).parityDifferences) === '0' ? 'ok' : str (obj (r.w1).parityDifferences) + ' differences', obj (r.recovered).equalToCleanAdd === true ? 'equal to a clean add' : r.recovered ? 'DIFFERENT' : '–'
        ])));
    }

    // Criteria
    if (sqlite.length && spaces.length && (adds.length || appendOps.length || warmSteps.size)) {
        out.push ('## Criteria (§11)\n');
        if (name !== 'full') out.push (`Evaluated on the ${name} profile: **indicative only, not a decision.**\n`);
        for (const v of sqlite) {
            const rows: [string, ...Verdict[]][] = [];
            const per = (fn: (space: string) => Verdict) => spaces.map (fn);
            rows.push (['Correctness: 100 % parity with bOt, 100 % truth agreement', ...per (space => {
                const compares = [...smoke ?? [], ...append ?? []].filter (r => r.check === 'compare' && r.space === space && r.format === v);
                const sims = [...simChecks, ...(fetch ?? []).filter (r => r.mode === 'warm')].filter (r => r.space === space);
                const diffs = sims.flatMap (r => (obj (r.summary).differences as Rec[] | undefined) ?? []).filter (d => (d.labels as string[] | undefined)?.includes (v));
                const diffCount = sims.reduce ((total, r) => total + (num (obj (obj (r.summary).parity).differences) ?? 0), 0);
                const truthBad = sims.flatMap (r => (obj (r.summary).truthIssues as Rec[] | undefined) ?? []).filter (i => i.reader === v || i.reader === 'patterns').length;
                const crashes = (crash ?? []).filter (r => r.space === space && r.format === v && num (obj (r.w1).parityDifferences) !== 0 && r.error === undefined);
                if (!compares.length && !sims.length) return verdict (null, '');
                const ok = compares.every (r => r.equal === true) && diffs.length === 0 && (diffCount === 0 || diffs.length === 0) && truthBad === 0 && crashes.length === 0;
                return verdict (ok, `${String (compares.length)} compares, ${String (diffs.length)} differences, ${String (truthBad)} truth`);
            })]);
            rows.push (['Space at the last stage-2 archive ≤ 1.25 × bOt1', ...per (space => {
                const bot = final.get (space + ':bot') ?? null, size = final.get (space + ':' + v) ?? null;
                return bot && size ? verdict (size / bot <= 1.25, fmtRatio (size / bot)) : verdict (null, '');
            })]);
            rows.push (['Append (add + prune per day) ≤ 50 % of bOt1 time and ≤ 25 % of bytes', ...per (space => {
                const bot = dayCost.get (space + ':bot'), own = dayCost.get (space + ':' + v);
                if (!bot || !own || !bot.ms) return verdict (null, '');
                const time = own.ms / bot.ms, bytes = bot.bytes ? own.bytes / bot.bytes : NaN;
                return verdict (time <= 0.5 && bytes <= 0.25, `${fmtRatio (time)} time, ${fmtRatio (bytes)} bytes`);
            })]);
            const fetchVerdict = (buckets: Buckets | undefined, factor: number, limit: number, workflows?: string[], types: readonly string[] = ['ff', 'page', 'decorate']): Verdict => {
                if (!buckets) return verdict (null, '');
                let worstRatio = 0, worstMs = 0, n = 0;
                for (const [w, byType] of buckets) {
                    if (workflows && !workflows.includes (w)) continue;
                    if (!workflows && w === 'W5') continue;
                    for (const [type, byLabel] of byType) {
                        if (!types.includes (type)) continue;
                        const own = distribution (byLabel.get (v) ?? []), bot = distribution (byLabel.get ('bot') ?? []);
                        if (!own.n || !bot.n) continue;
                        n++;
                        worstRatio = Math.max (worstRatio, own.p95 / bot.p95);
                        worstMs = Math.max (worstMs, own.p95);
                    }
                }
                if (!n) return verdict (null, '');
                return verdict (worstRatio <= factor && worstMs <= limit, `worst p95 ${fmtRatio (worstRatio)}, ${fmtMs (worstMs)} ms`);
            };
            rows.push (['Fetch warm: p95 ≤ 1.5 × bOt1 and ≤ 100 ms per UI step', ...per (space => fetchVerdict (warmSteps.get (space)?.ms, 1.5, 100))]);
            rows.push (['Fetch cold: p95 ≤ 2 × bOt1 and ≤ 1 s per UI step', ...per (space => fetchVerdict (coldSteps.get (space), 2, 1000))]);
            rows.push (['Wide directories (W5): ≤ 2 × bOt1 per page (warm p95)', ...per (space => fetchVerdict (warmSteps.get (space)?.ms, 2, Infinity, ['W5'], ['page']))]);
            rows.push (['Memory: add and queries succeed under MemoryMax=2G (S4)', ...per (space => {
                const records = (memory ?? []).filter (r => r.space === space && (r.skipped === true || (r.format === v && r.limit === '2G')));
                if (!records.length || records.some (r => r.skipped === true)) return verdict (null, records.length ? 'not available here' : '');
                return verdict (records.every (r => r.ok === true), space === 'S4' ? '' : 'informative');
            })]);
            rows.push (['Crash safety: usable and unchanged after kill -9 during add', ...per (space => {
                const records = (crash ?? []).filter (r => r.space === space && r.format === v);
                if (!records.length) return verdict (null, '');
                const ok = records.every (r => r.error === undefined && (r.state === 'unchanged' || r.state === 'completed') && num (obj (r.w1).parityDifferences) === 0 && (r.killed !== true || obj (r.recovered).equalToCleanAdd === true));
                const readOnly = records.every (r => r.readOnlyOpen === 'ok');
                return verdict (ok, records.map (r => str (r.state)).join (', ') + (readOnly ? '' : '; read-only open failed before recovery'));
            })]);
            out.push (`**${v}** vs bot:\n`);
            out.push (table (['Criterion', ...spaces], rows.map (([label, ...verdicts]) => [label, ...verdicts.map (showVerdict)])));
        }
        out.push ('Decision rule (§11): adopt SQLite if correctness, memory and crash safety pass and at least two of space/append/fetch are better than bOt with none outside its threshold.\n');
    }

    // Commands
    const invocations = (Array.isArray (run.invocations) ? run.invocations : []) as Rec[];
    if (invocations.length) {
        out.push ('## Commands\n');
        out.push ('```sh\nnpm ci && npm run build\n' + invocations.map (i => ((i.argv as string[] | undefined) ?? []).map (arg => /^[\w./:=,@-]+$/.test (arg) ? arg : `'${arg.replace (/'/g, "'\\''")}'`).join (' ')).join ('\n') + `\nnode dist/bench/report.js results/${str (run.id)}\n\`\`\`\n`);
    }
    for (const [file, text] of Object.entries (csvFiles)) fs.writeFileSync (path.join (dir, file), text);
    return out.join ('\n');
}

async function main (argv: string[]): Promise<void> {
    const dir = argv[0];
    if (dir === undefined || dir.startsWith ('--')) throw Error ('Usage: node dist/bench/report.js results/RUN-ID [--out FILE] [--title TEXT]');
    let outFile = path.join (dir, 'report.md'), title: string | undefined;
    for (let i = 1; i < argv.length; i += 2) {
        if (argv[i] === '--out') outFile = argv[i + 1] ?? outFile;
        else if (argv[i] === '--title') title = argv[i + 1];
        else throw Error ('unknown option ' + String (argv[i]));
    }
    const markdown = await buildReport (dir, { title });
    fs.writeFileSync (outFile, markdown);
    process.stderr.write (outFile + '\n');
}

if (require.main === module) {
    main (process.argv.slice (2)).catch ((error: unknown) => {
        console.error ('* ' + (error instanceof Error ? error.message : String (error)));
        process.exitCode = 2;
    });
}
