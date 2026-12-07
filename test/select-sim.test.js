// select-sim (plan §7) on a tiny generated space: parity between bOt and SQLite, agreement with the
// generator's truth (also after removing archives), the select command of the index CLI, and the Borg
// pattern matcher W6 checks restore patterns with.
const { after, before, test } = require ('node:test');
const os = require ('node:os');
const assert = require ('node:assert/strict');
const fs = require ('node:fs');
const path = require ('node:path');
const { spawnSync } = require ('node:child_process');
const { DatabaseSync } = require ('node:sqlite');
const { CLI } = require ('./index-helpers');
const { runGenerator } = require ('../dist/bench/mockgen');
const { simulate } = require ('../dist/bench/select-sim');
const { ReaderTarget } = require ('../dist/bench/select-sim-target');
const { Truth, patternMatcher } = require ('../dist/bench/select-sim-truth');
const { restorePatterns } = require ('../dist/restore-patterns');

const SIM = path.resolve (__dirname, '../dist/bench/select-sim.js');

function cli (dir, ...args) {
    const result = spawnSync (process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal (result.status, 0, result.stderr);
    return JSON.parse (result.stdout);
}

/** S3 at scale 0.0005 (≈ 11 000 entries), 5 archives with change lists and truth; bOt, sq2 and sq2d built from it. */
async function space () {
    const dir = fs.mkdtempSync (path.join (os.tmpdir (), 'select-sim-'));
    const listings = path.join (dir, 'listings');
    await runGenerator ({ space: 'S3', seed: 2, scale: 0.0005, changeScale: 0.005, archives: 5, out: listings, changes: true, truth: path.join (dir, 'truth.jsonl') });
    cli (dir, 'build', '--listings', listings, '--index', 'S3-data-tree.bin', '--incremental');
    cli (dir, 'build', '--listings', listings, '--index', 'sq2.sqlite', '--schema', 'v2');
    cli (dir, 'build', '--listings', listings, '--index', 'sq2d.sqlite', '--schema', 'v2', '--from-changes');
    return { dir, file: name => path.join (dir, name), truth: await Truth.load (path.join (dir, 'truth.jsonl')) };
}

let s;
before (async () => { s = await space (); });
after (() => { if (s) fs.rmSync (s.dir, { recursive: true, force: true }); });

async function targets (s, names = ['S3-data-tree.bin', 'sq2.sqlite', 'sq2d.sqlite'], labels = ['bot', 'sq2', 'sq2d']) {
    const list = [];
    for (const [i, name] of names.entries ()) list.push (await ReaderTarget.open (labels[i], s.file (name)));
    return list;
}

test ('index CLI select: archives, options, estimates and patterns as the restore page computes them', { timeout: 60000 }, async () => {
    const ls = cli (s.dir, 'ls', '--index', 'sq2.sqlite', '--path', 'home').result;
    const directory = Object.keys (ls.c).find (key => key.startsWith ('/') && ls.c[key].C > 0).slice (1);
    const inner = cli (s.dir, 'ls', '--index', 'sq2.sqlite', '--path', 'home/' + directory).result;
    const file = Object.keys (inner.c).find (key => !key.startsWith ('/'));
    const list = path.join (s.dir, 'paths.txt');
    const filePath = file === undefined ? undefined : 'home/' + directory + '/' + file;
    fs.writeFileSync (list, ['home/' + directory + '/', ...filePath ? [filePath] : [], 'home/no such directory/x'].join ('\n') + '\n');
    const results = ['S3-data-tree.bin', 'sq2.sqlite', 'sq2d.sqlite'].map (index => cli (s.dir, 'select', '--index', index, '--paths-from', list, '--archive', '5'));
    const strip = ({ index, format, ...rest }) => { assert.ok (index && format); return rest; };
    assert.deepEqual (strip (results[1]), strip (results[0]));
    assert.deepEqual (strip (results[2]), strip (results[0]));
    const [bot] = results;
    assert.deepEqual (bot.missing, ['home/no such directory/x']);
    // The directory contains the file, so the selection is the directory alone, restorable where it exists.
    assert.deepEqual (bot.selected, ['home/' + directory + '/']);
    const history = cli (s.dir, 'history', '--index', 'sq2.sqlite', '--path', 'home/' + directory + '/').result.a;
    assert.deepEqual (bot.archives, history);
    assert.equal (bot.restorable, history.some (value => Math.abs (value) === 5));
    // The selected directory counts C + 1, its partly selected parent `home` one more.
    assert.equal (bot.count, inner.C + 2);
    assert.equal (bot.options.reduce ((total, option) => total + option.count, 0), history.length);
    assert.ok (bot.options.every (option => option.from && option.to));
    assert.equal (bot.patterns, restorePatterns (bot.selected).patterns);
    assert.equal (bot.patterns, '+pf:home\n+pf:home/' + directory + '\n+pp:home/' + directory + '/\n!*\n');
    // A file alone (JSON array input): its own history.
    if (filePath) {
        const json = path.join (s.dir, 'paths.json');
        fs.writeFileSync (json, JSON.stringify ([filePath]));
        const one = cli (s.dir, 'select', '--index', 'sq2.sqlite', '--paths-from', json);
        assert.deepEqual (one.archives, cli (s.dir, 'history', '--index', 'sq2.sqlite', '--path', filePath).result.a);
        // The file and its two partly selected parent directories.
        assert.equal (one.count, 3);
        assert.equal (one.restorable, undefined);
    }
});

test ('select-sim: bOt and SQLite agree with each other and with the truth on every workflow', { timeout: 60000 }, async () => {
    // CLI-built SQLite indexes use the default settings (WAL, 8 KiB pages).
    const db = new DatabaseSync (s.file ('sq2.sqlite'), { readOnly: true });
    assert.deepEqual ([db.prepare ('PRAGMA journal_mode').get ().journal_mode, db.prepare ('PRAGMA page_size').get ().page_size], ['wal', 8192]);
    db.close ();

    const readers = await targets (s);
    const steps = [];
    try {
        const summary = await simulate (readers, { workflows: ['W1', 'W2', 'W3', 'W4', 'W5', 'W6'], runs: 12, seed: 5, cold: false, concurrency: 1, truth: s.truth, record: step => steps.push (step) });
        assert.deepEqual (summary.differences, []);
        assert.deepEqual (summary.truthIssues, []);
        assert.deepEqual (summary.errors, []);
        assert.equal (summary.truth.bound, true);
        assert.ok (summary.parity.compared > 100, 'parity comparisons ' + summary.parity.compared);
        assert.ok (summary.truth.checked > 100, 'truth checks ' + summary.truth.checked);
        for (const w of ['W1', 'W2', 'W3', 'W4', 'W5', 'W6']) assert.ok (summary.workflows[w].steps > 0, w);
        // Every step type of the plan occurs, and every reader is timed on every listing.
        assert.deepEqual ([...new Set (steps.map (step => step.type))].sort (), ['decorate', 'exact', 'ff', 'page', 'partial', 'plan', 'select']);
        for (const step of steps.filter (step => step.type === 'ff' || step.type === 'page')) assert.deepEqual (Object.keys (step.ms), ['bot', 'sq2', 'sq2d']);
        const selection = steps.find (step => step.type === 'select' && step.sel?.archives);
        assert.ok (selection.sel.options.length > 0 && selection.sel.count > 0);
        // W2 found deleted files in the truth sample.
        assert.ok (steps.some (step => step.w === 'W2' && step.pick && step.pick !== 'walk'));
    } finally { for (const reader of readers) await reader.close (); }

    // After removing archives 2 and 4 the positional numbers move; the truth maps them by name.
    for (const name of ['S3-data-tree.bin', 'sq2.sqlite', 'sq2d.sqlite']) {
        cli (s.dir, 'remove', '--index', name, '--archive', '2026-01-02-030000');
        cli (s.dir, 'remove', '--index', name, '--archive', '2026-01-04-030000');
    }
    const after = await targets (s);
    try {
        const summary = await simulate (after, { workflows: ['W1', 'W2', 'W4', 'W6'], runs: 8, seed: 6, cold: true, concurrency: 1, truth: s.truth });
        assert.deepEqual (summary.differences, []);
        assert.deepEqual (summary.truthIssues, []);
        assert.ok (summary.truth.checked > 50);
        assert.ok (['drop_caches', 'fadvise', 'none'].includes (summary.evict));
    } finally { for (const reader of after) await reader.close (); }

    // The CLI: JSONL per step, summary on stdout, exit code 0.
    const out = path.join (s.dir, 'steps.jsonl');
    const result = spawnSync (process.execPath, [SIM, '--index', s.file ('S3-data-tree.bin'), '--other-index', s.file ('sq2.sqlite'), '--workflow', 'W1,W4', '--runs', '3', '--concurrency', '4', '--out', out], { encoding: 'utf8' });
    assert.equal (result.status, 0, result.stderr);
    const summary = JSON.parse (result.stdout);
    assert.deepEqual (summary.readers.map (reader => reader.label), ['bot', 'sq2']);
    assert.equal (summary.concurrency, 4);
    const lines = fs.readFileSync (out, 'utf8').trim ().split ('\n').map (line => JSON.parse (line));
    assert.ok (lines.length > 5 && lines.every (line => line.concurrency === 4 && typeof line.t === 'number'));
});

test ('W6 pattern matcher: Borg 1.2 semantics of restore patterns, also for names with line breaks and trailing spaces', () => {
    const selected = ['a/b/', 'a/c d ', 'a/e\nf', 'g/h/i', 'x y/'];
    const { patterns } = restorePatterns (selected);
    const included = patternMatcher (patterns);
    for (const path of ['a', 'a/b', 'a/b/c', 'a/b/c/d', 'a/c d ', 'a/e\nf', 'g', 'g/h', 'g/h/i', 'x y', 'x y/z']) assert.equal (included (path), true, JSON.stringify (path));
    for (const path of ['a/bb', 'a/c d', 'a/c d  ', 'a/e', 'a/e\nf/x', 'g/h/j', 'g/x', 'b', 'x', 'x y z']) assert.equal (included (path), false, JSON.stringify (path));
    assert.throws (() => patternMatcher ('+sh:*.txt\n'), /unsupported pattern/);
});
