// The benchmark harness's helpers: Borg 1.2 retention for the append stage, measured processes, and
// the report generator on a small fixture of results (plan §8, §11).
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs');
const path = require ('node:path');
const { tempDir } = require ('./index-helpers');
const { retained, pruneList, isoWeek, archiveTime } = require ('../dist/bench/run-retention');
const { measure, parseTimeVerbose, directorySize } = require ('../dist/bench/run-process');
const { buildReport, table, fmtBytes, fmtMs } = require ('../dist/bench/report');
const { perSpace, PROFILES } = require ('../dist/bench/run');

const day = k => new Date (Date.UTC (2026, 0, 1) + (k - 1) * 86400000).toISOString ().slice (0, 10) + '-030000';

test ('retention: Borg 1.2 prune --keep-daily 14 --keep-weekly 8 --keep-monthly 24 on a daily series', () => {
    assert.equal (isoWeek (Date.UTC (2026, 0, 1)), '2026-01');
    assert.equal (isoWeek (Date.UTC (2027, 0, 1)), '2026-53');
    assert.equal (isoWeek (Date.UTC (2024, 11, 30)), '2025-01');
    assert.equal (archiveTime ('S2-2026-02-10-030000'), Date.UTC (2026, 1, 10, 3));
    // 41 daily archives, 2026-01-01 (Thursday) … 2026-02-10.
    const names = Array.from ({ length: 41 }, (_, i) => day (i + 1));
    const kept = retained (names);
    const expected = [...Array.from ({ length: 14 }, (_, i) => day (28 + i)), day (25), day (18), day (11), day (4), day (1)];
    assert.deepEqual ([...kept.keys ()].sort (), expected.sort ());
    assert.equal (kept.get (day (25)), 'weekly');
    assert.equal (kept.get (day (1)), 'weekly[oldest]');
    const removed = pruneList (names);
    assert.equal (removed.length, 22);
    assert.equal (removed[0], day (2));
    // The next day only the oldest daily archive leaves; names without a timestamp are never removed.
    const next = [...names.filter (name => !removed.includes (name)), day (42), 'manual'];
    assert.deepEqual (pruneList (next), [day (28)]);
    // Monthly archives survive a long series.
    const year = Array.from ({ length: 400 }, (_, i) => day (i + 1));
    const months = [...retained (year)].filter (([, rule]) => rule === 'monthly').map (([name]) => name.slice (0, 7));
    assert.ok (months.length >= 10 && new Set (months).size === months.length);
});

test ('measured processes: wall time, last JSON line, disk peak, kill of the process group; time -v parsing', async t => {
    const dir = tempDir (t, 'bench-measure-');
    const script = `const fs = require ('node:fs'); fs.writeFileSync (${JSON.stringify (path.join (dir, 'big'))}, Buffer.alloc (300000)); setTimeout (() => { fs.rmSync (${JSON.stringify (path.join (dir, 'big'))}); console.log ('x'); console.log (JSON.stringify ({ done: true })); }, 400);`;
    const m = await measure ([process.execPath, '-e', script], { diskDirectory: dir, intervalMs: 50, timeVerbose: false });
    assert.equal (m.code, 0);
    assert.deepEqual (m.json, { done: true });
    assert.ok (m.ms >= 350 && m.disk.peak >= 300000 && m.disk.after === 0, JSON.stringify (m.disk));
    const killed = await measure ([process.execPath, '-e', 'require ("node:child_process").spawn (process.execPath, ["-e", "setTimeout (() => {}, 60000)"], { stdio: "inherit" }); setTimeout (() => {}, 60000);'], { killAfterMs: 300, timeVerbose: false });
    assert.equal (killed.killed, true);
    assert.equal (killed.signal, 'SIGKILL');
    assert.ok (killed.ms < 5000);
    fs.writeFileSync (path.join (dir, 'f'), 'x');
    assert.ok (directorySize (dir) > 0);
    const time = parseTimeVerbose (['\tCommand being timed: "node x"', '\tUser time (seconds): 1.25', '\tSystem time (seconds): 0.10',
        '\tElapsed (wall clock) time (h:mm:ss or m:ss): 1:02.50', '\tMaximum resident set size (kbytes): 123456', '\tMajor (requiring I/O) page faults: 3',
        '\tFile system inputs: 80', '\tFile system outputs: 1600'].join ('\n'));
    assert.deepEqual (time, { userMs: 1250, systemMs: 100, maxRssKiB: 123456, fsInputs: 80, fsOutputs: 1600, majorFaults: 3, wallMs: 62500 });
    assert.deepEqual ([...perSpace ('S1=0.1,S4=0.005', ['S1', 'S2', 'S4'])], [['S1', 0.1], ['S4', 0.005]]);
    assert.deepEqual ([...perSpace ('40', ['S1', 'S2'])], [['S1', 40], ['S2', 40]]);
    assert.ok (PROFILES.smoke.stages.includes (1) && PROFILES.reduced.spaces.length === 4 && PROFILES.full.spaces.every (s => s.scale === 1 && s.archives === 100));
});

/** A small, hand-written result directory: S1 with bot and sq2. */
function fixture (dir) {
    const write = (name, records) => fs.writeFileSync (path.join (dir, name), records.map (r => JSON.stringify (r)).join ('\n') + '\n');
    fs.writeFileSync (path.join (dir, 'run.json'), JSON.stringify ({ id: 'fixture', seed: 1, commit: 'abcdef1234567890', formats: ['bot', 'sq2'],
        profile: { name: 'reduced', spaces: [{ space: 'S1', scale: 0.1, archives: 2 }], stages: [2, 3, 4, 5, 7], appendDays: 1 },
        invocations: [{ argv: ['node', 'dist/bench/run.js', '--profile', 'reduced', '--spaces', 'S1'] }] }));
    const metrics = (ms, write) => ({ ms, cpuUserMs: ms, cpuSystemMs: 1, maxRssKiB: 50000, readBytes: 0, writeBytes: write });
    write ('generation.jsonl', [
        { stage: 2, space: 'S1', format: 'parse', op: 'parse', k: 1, ok: true, ms: 5 },
        ...[1, 2].flatMap (k => [
            { stage: 2, space: 'S1', format: 'bot', op: 'add', k, ok: true, ms: 100 * k, fileSize: 1000 * k, metrics: metrics (90, 2000), disk: { peak: 2000 * k } },
            { stage: 2, space: 'S1', format: 'sq2', op: 'add', k, ok: true, ms: 40, fileSize: 1100 * k, metrics: metrics (35, 3000), disk: { peak: 1200 * k }, fallback: false }])
    ]);
    write ('sizes.jsonl', [
        { stage: 2, space: 'S1', format: 'bot', k: 2, ok: true, stats: { fileSize: 2000 } },
        { stage: 2, space: 'S1', format: 'sq2', k: 2, ok: true, stats: { fileSize: 2200, entries: 10, pageCount: 3, walSize: 0, tables: [{ name: 'node', pages: 2, bytes: 1600, payload: 1000 }] } }
    ]);
    write ('append.jsonl', [
        { stage: 4, day: 1, space: 'S1', format: 'bot', op: 'add', k: 3, archive: day (3), ok: true, ms: 300, start: 1000, end: 1300, metrics: metrics (290, 4000), disk: { peak: 5000 } },
        { stage: 4, day: 1, k: 3, space: 'S1', format: 'bot', op: 'remove', archive: day (1), ok: true, ms: 200, start: 1400, end: 1600, metrics: metrics (190, 4000), disk: { peak: 5000 } },
        { stage: 4, day: 1, space: 'S1', format: 'sq2', op: 'add', k: 3, archive: day (3), ok: true, ms: 50, start: 2000, end: 2050, metrics: metrics (45, 1500), disk: { peak: 2500 } },
        { stage: 4, day: 1, k: 3, space: 'S1', format: 'sq2', op: 'remove', archive: day (1), ok: true, ms: 20, start: 2100, end: 2120, metrics: metrics (15, 500), disk: { peak: 2500 } },
        { stage: 4, day: 1, k: 3, space: 'S1', format: 'sq2', op: 'queries', windows: [[2000, 2050], [2100, 2120]], ok: true, summary: { errors: ['W4 run 3: revision changed'] } },
        { stage: 4, space: 'S1', check: 'compare', label: 'after-prune', format: 'sq2', mode: 'dirs', equal: true, directories: 5, pages: 9, histories: 7 },
        { stage: 4, space: 'S1', check: 'select-sim', label: 'after-prune', summary: { parity: { compared: 50, differences: 0 }, truth: { checked: 40, mismatches: 0, bound: true }, differences: [], truthIssues: [], errors: [] } }
    ]);
    write ('append-queries-S1-sq2.jsonl', [
        { w: 'W1', run: 0, step: 1, type: 'ff', ms: { sq2: 1 }, t: 1500 }, { w: 'W1', run: 0, step: 2, type: 'ff', ms: { sq2: 4 }, t: 2010 }, { w: 'W4', run: 1, step: 1, type: 'page', ms: { sq2: 2 }, t: 2500 }
    ]);
    const steps = [];
    for (let run = 0; run < 20; run++) {
        steps.push ({ w: 'W1', run, step: 1, type: 'ff', ms: { bot: 1, sq2: 1.2 }, sync: { bot: 0.01, sq2: 1.2 }, parity: true, t: 1 });
        steps.push ({ w: 'W1', run, step: 2, type: 'select', ms: { bot: 0.05, sq2: 0.05 }, parity: true, t: 1 });
        steps.push ({ w: 'W5', run, step: 3, type: 'page', ms: { bot: 2, sq2: 5 }, sync: { bot: 0.01, sq2: 5 }, parity: true, t: 1 });
    }
    steps.push ({ w: 'W1', run: 99, step: 1, type: 'ff', ms: {}, t: 1, error: 'boom' });
    write ('fetch-S1-warm.jsonl', steps);
    write ('fetch-S1-cold-bot.jsonl', Array.from ({ length: 20 }, (_, run) => ({ w: 'W1', run, step: 1, type: 'ff', ms: { bot: 1 }, t: 1 })));
    write ('fetch-S1-cold-sq2.jsonl', Array.from ({ length: 20 }, (_, run) => ({ w: 'W1', run, step: 1, type: 'ff', ms: { sq2: 3 }, t: 1 })));
    write ('fetch.jsonl', [
        { stage: 3, space: 'S1', mode: 'warm', formats: ['bot', 'sq2'], summary: { parity: { compared: 60, differences: 0 }, truth: { checked: 100, mismatches: 0, bound: true }, differences: [], truthIssues: [], errors: [] } },
        { stage: 3, space: 'S1', mode: 'cold', formats: ['sq2'], summary: { evict: 'fadvise', workflows: { W1: { eventLoop: { max: 7.5 } } }, process: { maxRssKiB: 60000, readBytes: 4096, readChars: 8192 } } }
    ]);
    write ('memory.jsonl', [{ stage: 5, space: 'S1', skipped: true, reason: 'systemd-run not found' }]);
    write ('crash.jsonl', [
        { stage: 7, space: 'S1', format: 'bot', k: 4, cleanMs: 300, killAfterMs: 100, attempts: 1, killed: true, leftoverNewBytes: 1234, journalAfterKill: {}, readOnlyOpen: 'ok', state: 'unchanged', w1: { parityDifferences: 0 }, recovered: { ok: true, equalToCleanAdd: true } },
        { stage: 7, space: 'S1', format: 'sq2', k: 4, cleanMs: 50, killAfterMs: 20, attempts: 1, killed: true, leftoverNewBytes: 0, journalAfterKill: { '-wal': 8192 }, readOnlyOpen: 'ok', integrity: 'ok', state: 'unchanged', w1: { parityDifferences: 0 }, recovered: { ok: true, equalToCleanAdd: true } }
    ]);
}

test ('report: tables, CSV and the §11 criteria from a fixture of results', async t => {
    const dir = tempDir (t, 'bench-report-');
    fixture (dir);
    const markdown = await buildReport (dir);
    assert.match (markdown, /Its results do not decide the question/);
    assert.match (markdown, /\| S1 \| bot \| 2 \| 300 \|/);
    assert.match (markdown, /\| S1 \| sq2 \| 1 × 50\.0 \| 1 × 20\.0 \|/);
    // 70 ms and 2 kB per day against 500 ms and 8 kB.
    assert.match (markdown, /0\.14× time, 0\.25× bytes/);
    // Query latency outside and during the writes, and the failed runs.
    assert.match (markdown, /\| S1 \| sq2 \| 1\.00 \/ 2\.00 \/ 2\.00 \/ 2\.00 \| 2 \| 4\.00 \/ 4\.00 \/ 4\.00 \/ 4\.00 \| 1 \| 1 \|/);
    const criteria = markdown.slice (markdown.indexOf ('## Criteria'));
    const row = label => criteria.split ('\n').find (line => line.startsWith ('| ' + label)) ?? '';
    assert.match (row ('Correctness'), /PASS/);
    assert.match (row ('Space'), /PASS \(1\.10×\)/);
    assert.match (row ('Append'), /PASS \(0\.14× time, 0\.25× bytes\)/);
    assert.match (row ('Fetch warm'), /PASS \(worst p95 1\.20×, 1\.20 ms\)/);
    assert.match (row ('Fetch cold'), /FAIL \(worst p95 3\.00×, 3\.00 ms\)/);
    assert.match (row ('Wide directories'), /FAIL \(worst p95 2\.50×/);
    assert.match (row ('Memory'), /n\.a\. \(not available here\)/);
    assert.match (row ('Crash safety'), /PASS \(unchanged\)/);
    assert.match (markdown, /node dist\/bench\/run\.js --profile reduced --spaces S1/);
    for (const file of ['generation.csv', 'sizes.csv', 'append.csv', 'fetch.csv']) assert.ok (fs.readFileSync (path.join (dir, file), 'utf8').split ('\n').length > 2, file);
    assert.match (fs.readFileSync (path.join (dir, 'fetch.csv'), 'utf8'), /^space,mode,format,workflow,type,n,p50,p95,p99,max\nS1,warm,bot,W1,ff,20,1,1,1,1\n/);
    // Formatting helpers.
    assert.equal (fmtBytes (1234567), '1.23 MB');
    assert.equal (fmtMs (0.1234), '0.123');
    assert.equal (table (['a', 'b'], [['1', 'x|y']]), '| a | b |\n| --- | --- |\n| 1 | x\\|y |\n');
});
