// Listing input (plan §4.4): tree.js and the index readers accept NAME.json, NAME.json.gz and NAME.json.zst
// with identical results; parsing follows tree.js.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs');
const path = require ('node:path');
const zlib = require ('node:zlib');
const { FuzzFs, TREE_JS, tempDir, treeJs } = require ('./index-helpers');
const listing = require ('../dist/index/listing');
const { SqliteBuilder } = require ('../dist/index/sqlite-builder');
const { SqliteReader } = require ('../dist/index/sqlite-reader');
const { dumpIndex, diffDumps } = require ('../dist/index/compare');

function compressed (dir, name, lines) {
    const text = lines.map (line => JSON.stringify (line)).join ('\n') + '\n';
    fs.writeFileSync (path.join (dir, name + '.json'), text);
    fs.writeFileSync (path.join (dir, name + '.json.gz'), zlib.gzipSync (text));
    fs.writeFileSync (path.join (dir, name + '.json.zst'), zlib.zstdCompressSync (text));
}

test ('tree.js writes byte-identical trees from .json, .json.gz and .json.zst listings', async t => {
    const dir = tempDir (t, 'index-zst-');
    const fsim = new FuzzFs (21);
    const names = ['2024-01-01-120000', '2024-01-02-120000', '2024-01-03-120000'];
    for (const name of names) { compressed (dir, 'host-' + name, fsim.listing ()); fsim.step (); }
    for (const suffix of ['.json', '.json.gz', '.json.zst']) {
        for (const name of names) treeJs (dir, '-c', '-i', `i${suffix.replaceAll ('.', '_')}-data-tree.bin`, '+host-' + name + suffix);
        treeJs (dir, '-c', '-m', `m${suffix.replaceAll ('.', '_')}-data-tree.bin`, ...names.map (name => '+host-' + name + suffix));
        treeJs (dir, '-i', `i${suffix.replaceAll ('.', '_')}-data-tree.bin`, '-host-' + names[1] + suffix);
    }
    for (const mode of ['i', 'm']) {
        const reference = fs.readFileSync (path.join (dir, mode + '_json-data-tree.bin'));
        assert.ok (reference.length > 100);
        for (const suffix of ['_json_gz', '_json_zst']) assert.ok (reference.equals (fs.readFileSync (path.join (dir, mode + suffix + '-data-tree.bin'))), mode + suffix);
    }
    // A broken compressed listing fails instead of producing a partial tree.
    fs.writeFileSync (path.join (dir, '2024-01-04-120000.json.gz'), 'not gzip');
    const { spawnSync } = require ('node:child_process');
    const result = spawnSync (process.execPath, [TREE_JS, '-c', '-i', 'i_json-data-tree.bin', '+2024-01-04-120000.json.gz'], { cwd: dir, encoding: 'utf8' });
    assert.notEqual (result.status, 0);
});

test ('listing files of every encoding give the same entries, parsed like tree.js', async t => {
    const dir = tempDir (t, 'index-parse-');
    const lines = [{ type: 'd', path: '.' }, { type: 'd', path: 'etc', size: 0, isomtime: '2022-01-24T16:33:10.461280' },
        { type: '-', path: 'etc/f', size: 12, isomtime: '2021-11-15T19:29:28.000000' },
        { type: 'l', path: 'etc/grub', size: 15, isomtime: '2022-01-12T16:23:39.000000', linktarget: '../default/grub' },
        { type: 'c', path: 'etc/null' }];
    compressed (dir, 'S1-2026-01-01-030000', lines);
    const results = [];
    for (const suffix of ['.json', '.json.gz', '.json.zst']) {
        const counters = { read: 0, skipped: 0 };
        const entries = [];
        for await (const entry of listing.readListingFile (path.join (dir, 'S1-2026-01-01-030000' + suffix), counters)) entries.push (entry);
        results.push (entries);
        assert.deepEqual (counters, { read: 3, skipped: 1 });
    }
    assert.deepEqual (results[1], results[0]);
    assert.deepEqual (results[2], results[0]);
    assert.deepEqual (results[0], [{ type: 'd', path: 'etc' }, { type: '-', path: 'etc/f', size: 12, mtime: Date.parse ('2021-11-15T19:29:28.000000Z') },
        { type: 'l', path: 'etc/grub', link: '../default/grub' }, { type: 'other', path: 'etc/null' }]);
    assert.equal (listing.archiveNameFromListing ('/x/S3-2026-01-01-030000.json.zst'), '2026-01-01-030000');
    assert.equal (listing.archiveNameFromListing ('host-2026-01-01-030000'), '2026-01-01-030000');
    assert.equal (listing.archiveNameFromListing ('2026-01-01-030000.json.bz2'), null);
    assert.equal (listing.archiveNameFromChanges ('out/S3-2026-01-02-030000.changes.json.gz'), '2026-01-02-030000');
    assert.equal (listing.archiveNameFromChanges ('S3-2026-01-02-030000.json'), null);
    fs.writeFileSync (path.join (dir, 'c.changes.json'), [{ op: 'add', type: '-', path: 'a', size: 1, isomtime: '2024-01-01T00:00:00' }, { op: 'delete', type: 'd', path: 'b' }]
        .map (line => JSON.stringify (line)).join ('\n'));
    const changes = [];
    for await (const change of listing.readChangeFile (path.join (dir, 'c.changes.json'))) changes.push (change);
    assert.deepEqual (changes, [{ op: 'add', type: '-', path: 'a', size: 1, mtime: Date.parse ('2024-01-01T00:00:00Z') }, { op: 'delete', type: 'd', path: 'b' }]);
    fs.writeFileSync (path.join (dir, 'bad.changes.json'), JSON.stringify ({ op: 'rename', type: '-', path: 'a' }));
    await assert.rejects (async () => { for await (const _ of listing.readChangeFile (path.join (dir, 'bad.changes.json'))); }, /unknown change op/);
    fs.writeFileSync (path.join (dir, 'broken.json.zst'), 'not zstd');
    await assert.rejects (async () => { for await (const _ of listing.readListingFile (path.join (dir, 'broken.json.zst'))); });
});

test ('SQLite builds from compressed listings equal builds from plain ones', async t => {
    const dir = tempDir (t, 'index-sqzst-');
    const fsim = new FuzzFs (22);
    const names = ['2024-01-01-120000', '2024-01-02-120000'];
    for (const name of names) { compressed (dir, name, fsim.listing ()); fsim.step (); }
    const dumps = [];
    for (const suffix of ['.json', '.json.zst']) {
        const target = path.join (dir, 'i' + suffix + '.sqlite');
        const builder = SqliteBuilder.open (target, { schema: 'v2', bulk: true });
        for (const name of names) await builder.addArchive ({ name }, { kind: 'file', path: path.join (dir, name + suffix) });
        await builder.close ();
        const reader = SqliteReader.open (target);
        dumps.push (await dumpIndex (reader));
        await reader.close ();
    }
    assert.deepEqual (diffDumps (dumps[0], dumps[1]), []);
});
