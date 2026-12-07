// index-cli smoke test (plan §5): every command once, for bOt and SQLite, with --metrics.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs');
const path = require ('node:path');
const { FuzzFs, changeList, cli, tempDir, writeLines, archiveName } = require ('./index-helpers');

test ('index CLI: build, add, remove, archives, ls, history, stats, compare, convert', async t => {
    const dir = tempDir (t, 'index-cli-');
    const listings = path.join (dir, 'listings');
    fs.mkdirSync (listings);
    const fsim = new FuzzFs (31);
    let previous;
    for (let i = 0; i < 4; i++) {
        if (i) fsim.step ();
        const lines = fsim.listing ();
        const name = 'S2-' + archiveName (i);
        writeLines (path.join (listings, name + '.json'), lines);
        writeLines (path.join (listings, name + '.changes.json'), changeList (previous, lines, true));
        previous = lines;
    }
    const run = (...args) => {
        const result = cli (dir, ...args);
        assert.equal (result.status, 0, result.stderr);
        return result.json;
    };
    const bot = run ('build', '--listings', listings, '--index', 'one-data-tree.bin', '--metrics');
    assert.equal (bot.format, 'bot');
    assert.equal (bot.mode, 'one-shot');
    for (const key of ['ms', 'cpuUserMs', 'cpuSystemMs', 'maxRssKiB', 'readBytes', 'writeBytes']) assert.equal (typeof bot.metrics[key] === 'number' || bot.metrics[key] === null, true, key);
    assert.ok (bot.metrics.child.cpuUserMs >= 0);
    run ('build', '--listings', listings, '--index', 'inc-data-tree.bin', '--incremental');
    const sq1 = run ('build', '--listings', listings, '--index', 'i1.sqlite', '--schema', 'v1', '--bulk', '--metrics');
    assert.equal (sq1.steps.length, 4);
    assert.ok (sq1.metrics.maxRssKiB > 0);
    run ('build', '--listings', listings, '--index', 'i2.sqlite', '--schema', 'v2', '--page-size', '4096', '--cache-kib', '65536');
    const sq2d = run ('build', '--listings', listings, '--index', 'i2d.sqlite', '--from-changes');
    assert.deepEqual (sq2d.steps.map (step => step.changes === true), [false, true, true, true]);
    for (const other of ['i1.sqlite', 'i2.sqlite', 'i2d.sqlite']) {
        const result = run ('compare', '--index', 'inc-data-tree.bin', '--other-index', other, '--full', '--archives', '0', '--histories', '-1');
        assert.equal (result.equal, true, JSON.stringify (result.differences).slice (0, 2000));
        assert.ok (result.directories > 3);
    }
    const sampled = run ('compare', '--index', 'i2.sqlite', '--other-index', 'inc-data-tree.bin', '--sample', '3', '--seed', '7');
    assert.equal (sampled.equal, true);

    const archives = run ('archives', '--index', 'i2.sqlite');
    assert.deepEqual (archives.archives.map (a => a.number), [1, 2, 3, 4]);
    assert.deepEqual (run ('archives', '--index', 'inc-data-tree.bin').archives.map (a => a.name), archives.archives.map (a => a.name));
    const files = run ('ls', '--index', 'i2.sqlite', '--path', '');
    assert.ok (Object.keys (files.result.c).length > 0);
    const page = run ('ls', '--index', 'i2.sqlite', '--path', '', '--archive', '1', '--limit', '2');
    assert.equal (Object.keys (page.result.c).length, 2);
    const nextPage = run ('ls', '--index', 'i2.sqlite', '--path', '', '--archive', '1', '--limit', '2', '--cursor', page.result.next);
    assert.equal (Object.keys (nextPage.result.c).some (key => key in page.result.c), false);
    const key = Object.keys (files.result.c).find (k => !k.startsWith ('/'));
    assert.deepEqual (run ('history', '--index', 'i2.sqlite', '--path', key).result, run ('history', '--index', 'inc-data-tree.bin', '--path', key).result);

    const stats = run ('stats', '--index', 'i1.sqlite');
    assert.equal (stats.schema, 'v1');
    assert.equal (stats.archives, 4);
    assert.ok (stats.tables.some (table => table.name === 'version_start_by_ordinal'));
    assert.equal (stats.walSize, 0);
    assert.equal (run ('stats', '--index', 'i2.sqlite').pageSize, 4096);
    assert.equal (run ('stats', '--index', 'inc-data-tree.bin').archives, 4);

    const removed = archives.archives[1].name;
    run ('remove', '--index', 'inc-data-tree.bin', '--archive', removed);
    run ('remove', '--index', 'i2.sqlite', '--archive', removed);
    assert.equal (run ('compare', '--index', 'inc-data-tree.bin', '--other-index', 'i2.sqlite', '--full').equal, true);
    // A difference: exit code 1.
    const differs = cli (dir, 'compare', '--index', 'inc-data-tree.bin', '--other-index', 'i1.sqlite');
    assert.equal (differs.status, 1);
    assert.equal (differs.json.equal, false);
    assert.equal (differs.json.differences[0].what, 'archives');

    const name = 'S2-' + archiveName (4);
    fsim.step ();
    writeLines (path.join (listings, name + '.json'), fsim.listing ());
    run ('add', '--index', 'inc-data-tree.bin', '--listing', path.join (listings, name + '.json'));
    run ('add', '--index', 'i2.sqlite', '--listing', path.join (listings, name + '.json'), '--metrics');
    run ('convert', '--index', 'conv.sqlite', '--from-index', 'inc-data-tree.bin', '--schema', 'v1');
    assert.equal (run ('compare', '--index', 'conv.sqlite', '--other-index', 'i2.sqlite', '--full', '--archives', '0').equal, true);

    // Errors: exit code 2 and a message on stderr.
    const missing = cli (dir, 'ls', '--index', 'missing.sqlite');
    assert.equal (missing.status, 2);
    assert.match (missing.stderr, /missing\.sqlite/);
    assert.equal (cli (dir, 'nothing').status, 2);
    assert.equal (cli (dir, 'build', '--listings', listings, '--index', 'i2.sqlite').status, 2);
    assert.equal (cli (dir, 'add', '--index', 'one-data-tree.bin', '--changes', path.join (listings, name + '.json')).status, 2);
});

const borgVersion = require ('node:child_process').spawnSync ('borg', ['--version'], { encoding: 'utf8' });
const hasBorg1 = borgVersion.status === 0 && /^borg 1\./.test (borgVersion.stdout);

test ('index CLI: add and sync from a real Borg repository give the same index as tree.js', { skip: hasBorg1 ? false : 'Borg 1 is required' }, async t => {
    const { spawnSync } = require ('node:child_process');
    const dir = tempDir (t, 'index-borg-');
    const env = { ...process.env, BORG_BASE_DIR: dir, BORG_UNKNOWN_UNENCRYPTED_REPO_ACCESS_IS_OK: 'yes', LC_ALL: 'C.UTF-8' };
    delete env.BORG_WEBGUI_INDEX_REPO;
    const borg = (...args) => {
        const result = spawnSync ('borg', args, { cwd: dir, env, encoding: 'utf8' });
        assert.equal (result.status, 0, result.stderr);
    };
    const run = (...args) => {
        const result = spawnSync (process.execPath, [require ('./index-helpers').CLI, ...args], { cwd: dir, env, encoding: 'utf8' });
        assert.equal (result.status, 0, result.stderr);
        return JSON.parse (result.stdout);
    };
    fs.mkdirSync (path.join (dir, 'data/sub'), { recursive: true });
    fs.writeFileSync (path.join (dir, 'data/a'), 'a');
    fs.writeFileSync (path.join (dir, 'data/sub/b'), 'bb');
    fs.symlinkSync ('a', path.join (dir, 'data/link'));
    borg ('init', '--encryption=none', 'repo');
    borg ('create', '--noxattrs', 'repo::host-2024-01-01-120000', 'data');
    fs.writeFileSync (path.join (dir, 'data/a'), 'changed');
    fs.rmSync (path.join (dir, 'data/sub/b'));
    borg ('create', '--noxattrs', 'repo::host-2024-01-02-120000', 'data');
    borg ('create', '--noxattrs', 'repo::other-2024-01-03-120000', 'data');
    const repo = path.join (dir, 'repo');
    run ('sync', '--index', 'host-data-tree.bin', '--repo', repo, '--match', '^host-');
    const synced = run ('sync', '--index', 'host.sqlite', '--repo', repo, '--match', '^host-');
    assert.deepEqual (synced.added, ['2024-01-01-120000', '2024-01-02-120000']);
    run ('add', '--index', 'added.sqlite', '--schema', 'v1', '--repo', repo, '--archive', 'host-2024-01-01-120000');
    run ('add', '--index', 'added.sqlite', '--repo', repo, '--archive', 'host-2024-01-02-120000');
    for (const other of ['host.sqlite', 'added.sqlite']) assert.equal (run ('compare', '--index', 'host-data-tree.bin', '--other-index', other, '--full', '--archives', '0').equal, true);
    assert.deepEqual (Object.keys (run ('ls', '--index', 'host.sqlite', '--path', 'data').result.c).sort (), ['/sub', 'a', 'link']);
    borg ('delete', 'repo::host-2024-01-01-120000');
    run ('sync', '--index', 'host-data-tree.bin', '--repo', repo, '--match', '^host-');
    assert.deepEqual (run ('sync', '--index', 'host.sqlite', '--repo', repo, '--match', '^host-').removed, ['2024-01-01-120000']);
    assert.equal (run ('compare', '--index', 'host-data-tree.bin', '--other-index', 'host.sqlite', '--full', '--archives', '0').equal, true);
});
