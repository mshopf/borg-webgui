// The scenarios of archive-browse.test.js through the IndexReader interface, for the bOt reader and both
// SQLite schemas.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const path = require ('node:path');
const DBuffer = require ('../dbuffer');
const { file, tempDir, treeJs, writeLines } = require ('./index-helpers');
const { BotReader } = require ('../dist/index/bot-reader');
const { SqliteBuilder } = require ('../dist/index/sqlite-builder');
const { SqliteReader } = require ('../dist/index/sqlite-reader');
const { convertFromBot } = require ('../dist/index/convert');
const { allPages, dumpIndex, diffDumps } = require ('../dist/index/compare');

const generations = [
    [{ type: 'd', path: 'empty' }, file ('old'), file ('same'), file ('dir/first')],
    [file ('same'), file ('dir/second')],
    [{ type: 'd', path: 'empty' }, file ('old', 9), file ('same'), file ('dir/second')]
];
const names = generations.map ((_, i) => `2024-01-0${i + 1}-120000`);

/** Readers of the same three archives: bOt built with -i and -m, and both SQLite schemas. */
async function readers (t, dir) {
    for (let i = 0; i < generations.length; i++) writeLines (path.join (dir, names[i] + '.json'), generations[i]);
    treeJs (dir, '-c', '-m', 'm-data-tree.bin', ...names.map (n => '+' + n + '.json'));
    for (const name of names) treeJs (dir, '-c', '-i', 'i-data-tree.bin', '+' + name + '.json');
    const result = { 'bot -i': await BotReader.open (path.join (dir, 'i-data-tree.bin')), 'bot -m': await BotReader.open (path.join (dir, 'm-data-tree.bin')) };
    for (const schema of ['v1', 'v2']) {
        const target = path.join (dir, schema + '.sqlite');
        const builder = SqliteBuilder.open (target, { schema });
        for (const name of names) await builder.addArchive ({ name }, { kind: 'file', path: path.join (dir, name + '.json') });
        result[schema] = SqliteReader.open (target);
        result[schema].builder = builder;
    }
    t.after (async () => {
        for (const reader of Object.values (result)) { await reader.close (); await reader.builder?.close (); }
    });
    return result;
}

test ('archive filtering, empty directories, pagination and removal through every reader', async t => {
    const dir = tempDir (t, 'index-browse-');
    const all = await readers (t, dir);
    const expected = [['/dir', '/empty', 'old', 'same'], ['/dir', 'same'], ['/dir', '/empty', 'old', 'same']];
    for (const [name, reader] of Object.entries (all)) {
        assert.deepEqual (reader.archives (), [null, ...names], name);
        for (let archive = 1; archive <= 3; archive++) {
            const page = await reader.snapshotPage ('', archive);
            assert.deepEqual (Object.keys (page.c).sort (), expected[archive - 1], name);
            assert.equal (page.c.same.a, undefined);
            assert.equal (page.c.same.o, undefined);
            const paged = await allPages (reader, '', archive, 1);
            assert.deepEqual (Object.keys (paged.children).sort (), expected[archive - 1], name);
            assert.deepEqual (paged.duplicates, []);
            assert.equal (paged.pages, expected[archive - 1].length);
        }
        assert.deepEqual (Object.keys ((await reader.snapshotPage ('dir', 1)).c), ['first'], name);
        assert.deepEqual (Object.keys ((await reader.snapshotPage ('dir', 2)).c), ['second'], name);
        assert.deepEqual (Object.keys ((await reader.snapshotPage ('empty', 3)).c), [], name);
        assert.equal (await reader.snapshotPage ('missing', 1), null);
        assert.equal (await reader.filesFirst ('missing'), null);
        assert.deepEqual ((await reader.filesFirst ('')).c.old.a, [-1, -3], name);
        assert.deepEqual ((await reader.history ('old')).a, [-1, -3], name);
        assert.deepEqual ((await reader.history ('dir/')).a, [-1, -2, -3], name);
    }
    // -m and -i differ only in C/S (maximum after each add vs. once); parity is defined against -i.
    for (const name of ['v1', 'v2']) assert.deepEqual (diffDumps (await dumpIndex (all['bot -i']), await dumpIndex (all[name])), [], name);
    treeJs (dir, '-i', 'i-data-tree.bin', '-2024-01-02-120000');
    const removed = await BotReader.open (path.join (dir, 'i-data-tree.bin'));
    t.after (() => removed.close ());
    for (const name of ['v1', 'v2']) {
        await all[name].builder.removeArchive ('2024-01-02-120000');
        assert.deepEqual (Object.keys ((await all[name].snapshotPage ('', 2)).c).sort (), expected[2]);
        assert.deepEqual (diffDumps (await dumpIndex (removed), await dumpIndex (all[name])), [], name);
    }
});

test ('pages of a wide directory with few present children follow the cursor through every reader', async t => {
    const dir = tempDir (t, 'index-wide-');
    const first = [], second = [];
    for (let i = 0; i < 1500; i++) first.push (file ('wide/f' + String (i).padStart (5, '0')));
    for (let i = 0; i < 1500; i += 97) second.push (file ('wide/f' + String (i).padStart (5, '0')));
    writeLines (path.join (dir, names[0] + '.json'), first);
    writeLines (path.join (dir, names[1] + '.json'), second);
    for (const name of names.slice (0, 2)) treeJs (dir, '-c', '-i', 'w-data-tree.bin', '+' + name + '.json');
    const list = { bot: await BotReader.open (path.join (dir, 'w-data-tree.bin')) };
    for (const schema of ['v1', 'v2']) {
        const builder = SqliteBuilder.open (path.join (dir, schema + '.sqlite'), { schema });
        for (const name of names.slice (0, 2)) await builder.addArchive ({ name }, { kind: 'file', path: path.join (dir, name + '.json') });
        await builder.close ();
        list[schema] = SqliteReader.open (path.join (dir, schema + '.sqlite'));
    }
    t.after (async () => { for (const reader of Object.values (list)) await reader.close (); });
    for (const [name, reader] of Object.entries (list)) {
        const page = await reader.snapshotPage ('wide', 2, null, 5);
        assert.equal (Object.keys (page.c).length, 5, name);
        assert.ok (page.next !== null);
        const all = await allPages (reader, 'wide', 2, 4);
        assert.equal (Object.keys (all.children).length, second.length, name);
        assert.equal ((await allPages (reader, 'wide', 1)).pages, 8, name);
        assert.equal (Object.keys ((await reader.filesFirst ('wide')).c).length, 1500, name);
    }
    await assert.rejects (list.v2.snapshotPage ('wide', 2, 'not a cursor!'), /invalid cursor/);
});

test ('bOt0 files remain readable through the interface and convert', async t => {
    const dir = tempDir (t, 'index-bot0-');
    const filename = path.join (dir, 'legacy-data-tree.bin');
    const writer = new DBuffer (await fs.open (filename, 'w'));
    writer.write_pos = 0x20;
    await writer.write_archives ([null, '2024-01-01-120000']);
    const childOffset = writer.write_pos;
    writer.write_uvs (7); writer.write_uvs (undefined); writer.write_string (undefined);
    writer.write_uvs (1); writer.write_svs (-1); writer.write_uvs (0);
    const rootOffset = writer.write_pos;
    writer.write_uvs (undefined); writer.write_uvs (undefined); writer.write_string (undefined);
    writer.write_uvs (1); writer.write_svs (-1); writer.write_uvs (2);
    writer.write_uvs (1); writer.write_uvs (7);
    writer.write_string ('old'); writer.write_uvs (childOffset);
    await writer.write_flush ();
    await writer.close ();
    const header = new DBuffer (await fs.open (filename, 'r+'));
    header.write_buf (Buffer.from ('bOt0'));
    header.write_uvs (rootOffset);
    await header.write_flush ();
    await header.close ();
    const reader = await BotReader.open (filename);
    t.after (() => reader.close ());
    assert.equal (reader.entry.db.version, 0);
    assert.equal ((await reader.snapshotPage ('', 1)).c.old.s, 7);
    assert.deepEqual (JSON.parse (JSON.stringify ((await reader.filesFirst ('')).c.old)), { a: [-1], s: 7 });
    const target = path.join (dir, 'legacy.sqlite');
    await convertFromBot (filename, target, { schema: 'v2' });
    const converted = SqliteReader.open (target);
    t.after (() => converted.close ());
    assert.deepEqual (diffDumps (await dumpIndex (reader), await dumpIndex (converted)), []);
});

test ('symlink targets longer than the read window stay readable in every reader', async t => {
    const dir = tempDir (t, 'index-links-');
    const target = '/very/long/target/' + 'ü'.repeat (1500) + '/end';
    const name = '2024-02-01-120000';
    writeLines (path.join (dir, name + '.json'), [{ type: 'd', path: 'links' }, { type: 'l', path: 'links/long', linktarget: target, size: 0, isomtime: '2024-02-01T12:00:00' }, file ('links/after')]);
    treeJs (dir, '-c', '-i', 'l-data-tree.bin', '+' + name + '.json');
    const list = { bot: await BotReader.open (path.join (dir, 'l-data-tree.bin')) };
    for (const schema of ['v1', 'v2']) {
        const builder = SqliteBuilder.open (path.join (dir, schema + '.sqlite'), { schema });
        await builder.addArchive ({ name }, { kind: 'file', path: path.join (dir, name + '.json') });
        await builder.close ();
        list[schema] = SqliteReader.open (path.join (dir, schema + '.sqlite'));
    }
    t.after (async () => { for (const reader of Object.values (list)) await reader.close (); });
    for (const [key, reader] of Object.entries (list)) {
        assert.equal ((await reader.filesFirst ('links')).c.long.l, target, key);
        assert.equal ((await reader.history ('links/long')).l, target, key);
        assert.deepEqual (Object.keys ((await reader.snapshotPage ('links', 1)).c).sort (), ['after', 'long'], key);
    }
});

test ('a reader sees archives a builder adds and removes meanwhile', async t => {
    const dir = tempDir (t, 'index-live-');
    const target = path.join (dir, 'live.sqlite');
    const builder = SqliteBuilder.open (target);
    await builder.addArchive ({ name: names[0] }, { kind: 'entries', entries: [{ type: '-', path: 'x', size: 1, mtime: 1 }] });
    const reader = SqliteReader.open (target);
    t.after (async () => { await reader.close (); await builder.close (); });
    const revision = reader.revision ();
    await builder.addArchive ({ name: names[1] }, { kind: 'entries', entries: [{ type: '-', path: 'x', size: 1, mtime: 1 }] });
    assert.deepEqual (reader.archives (), [null, names[0], names[1]]);
    assert.notEqual (reader.revision (), revision);
    await assert.rejects (reader.snapshotPage ('', 1, null, 200, { revision }), /changed/);
    await builder.removeArchive (names[0]);
    assert.deepEqual ((await reader.filesFirst ('')).c.x.a, [-1]);
});
