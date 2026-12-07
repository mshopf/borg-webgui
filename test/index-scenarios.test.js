// bOt semantics the SQLite builders must reproduce (plan §3, §13), each as a small fixed sequence
// against tree.js -i; plus crash safety and convert.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs');
const path = require ('node:path');
const { Fleet, file, tempDir, treeJs } = require ('./index-helpers');
const { SqliteBuilder, ChangeListIncompleteError } = require ('../dist/index/sqlite-builder');
const { SqliteReader } = require ('../dist/index/sqlite-reader');
const { BotReader } = require ('../dist/index/bot-reader');
const { convertFromBot } = require ('../dist/index/convert');
const { dumpIndex, diffDumps } = require ('../dist/index/compare');

async function fleet (t) {
    const result = new Fleet (tempDir (t, 'index-scenario-'));
    t.after (() => result.close ());
    return result;
}
const root = dump => JSON.parse (dump.get ('files:'));

test ('the root keeps positive signs and takes over starts a removal moved, at the next add', async t => {
    const f = await fleet (t);
    await f.add ('2024-01-01-120000', [file ('f')]);
    await f.add ('2024-01-02-120000', [file ('g')]);
    // f reappears with the same metadata, g is unchanged: no top-level version starts here.
    await f.add ('2024-01-03-120000', [file ('f'), file ('g')]);
    assert.deepEqual (root (await f.check ('added')).a, [-1, -2, 3]);
    await f.remove ('2024-01-01-120000');
    const removed = await f.check ('removed');
    assert.deepEqual (root (removed).a, [-1, 2]);
    assert.deepEqual (root (removed).c.f.a, [-2]);
    await f.add ('2024-01-04-120000', [file ('f'), file ('g')]);
    assert.deepEqual (root (await f.check ('next add')).a, [-1, -2, 3]);
});

test ('removing the latest archive reopens entries that vanished in it', async t => {
    const f = await fleet (t);
    await f.add ('2024-01-01-120000', [file ('x'), file ('dir/y')]);
    await f.add ('2024-01-02-120000', [file ('x')]);
    await f.remove ('2024-01-02-120000');
    await f.check ('removed');
    // The change list against 2024-01-01 is empty: x and dir/y must simply continue.
    const { incomplete } = await f.add ('2024-01-03-120000', [file ('x'), file ('dir/y')]);
    assert.equal (incomplete, false);
    assert.deepEqual (root (await f.check ('next add')).c['/dir'].a, [-1, -2]);
});

test ('removing the archive with the only occurrence of the latest version clears s/t/l', async t => {
    const f = await fleet (t);
    await f.add ('2024-01-01-120000', [file ('x', 1)]);
    await f.add ('2024-01-02-120000', [file ('x', 2)]);
    await f.remove ('2024-01-02-120000');
    const cleared = root (await f.check ('removed')).c.x;
    assert.deepEqual (cleared, { a: [-1] });
    // tree.js starts a new version at the next occurrence; a change list does not know the metadata.
    const { incomplete } = await f.add ('2024-01-03-120000', [file ('x', 1)]);
    assert.equal (incomplete, true);
    assert.deepEqual (root (await f.check ('next add')).c.x, { a: [-1, -2], s: 1, t: Date.parse ('2024-01-01T12:00:00Z') });
    // Versions split by a removal are never merged again.
    await f.add ('2024-01-04-120000', [file ('x', 2)]);
    await f.add ('2024-01-05-120000', [file ('x', 2)]);
    await f.remove ('2024-01-04-120000');
    assert.deepEqual (root (await f.check ('split')).c.x.a, [-1, -2, -3]);
});

test ('empty archives, implicit directories, other types and duplicates behave as in tree.js', async t => {
    const f = await fleet (t);
    await f.add ('2024-01-01-120000', [file ('top'), { type: 'p', path: 'a/b/fifo' }, file ('c/f'), { type: 'd', path: 'empty' }]);
    await f.add ('2024-01-02-120000', [{ type: 'd', path: '.' }]);
    // A repeated record keeps the history of the first and the metadata of the second.
    await f.add ('2024-01-03-120000', [file ('top'), file ('top', 5), file ('c/f'), { type: 's', path: 'sock' }]);
    // A change list cannot repeat a record: sq2d sees only the second one.
    const dump = await f.check ('added', { skip: ['sq2d'] });
    assert.deepEqual (root (dump).a, [-1, -3]);
    assert.deepEqual (Object.keys (root (dump).c).sort (), ['/a', '/c', '/empty', 'top']);
    assert.deepEqual (root (dump).c.top, { a: [-1, 3], s: 5, t: Date.parse ('2024-01-01T12:00:00Z') });
    await f.remove ('2024-01-01-120000');
    await f.check ('removed', { skip: ['sq2d'] });
});

test ('a failing add leaves the index as it was', async t => {
    const dir = tempDir (t, 'index-crash-');
    for (const schema of ['v1', 'v2']) {
        const file = path.join (dir, schema + '.sqlite');
        const builder = SqliteBuilder.open (file, { schema });
        const reader = SqliteReader.open (file);
        t.after (async () => { await builder.close (); await reader.close (); });
        await builder.addArchive ({ name: '2024-01-01-120000' }, { kind: 'entries', entries: [{ type: '-', path: 'a/x', size: 1, mtime: 1 }, { type: 'd', path: 'b' }] });
        const before = await dumpIndex (reader);
        async function* failing () {
            yield { type: '-', path: 'a/x', size: 2, mtime: 2 };
            yield { type: '-', path: 'new/y', size: 3, mtime: 3 };
            throw Error ('listing broke');
        }
        await assert.rejects (builder.addArchive ({ name: '2024-01-02-120000' }, { kind: 'entries', entries: failing () }), /listing broke/);
        await assert.rejects (builder.addArchiveFromChanges ({ name: '2024-01-02-120000' }, { kind: 'entries', entries: (async function* () {
            yield { op: 'delete', type: 'd', path: 'b' };
            throw Error ('changes broke');
        }) () }), /changes broke/);
        assert.deepEqual (diffDumps (before, await dumpIndex (reader)), []);
        assert.deepEqual (await builder.archives (), ['2024-01-01-120000']);
        // The index stays usable.
        await builder.addArchive ({ name: '2024-01-02-120000' }, { kind: 'entries', entries: [{ type: '-', path: 'a/x', size: 1, mtime: 1 }] });
        assert.deepEqual (reader.archives (), [null, '2024-01-01-120000', '2024-01-02-120000']);
    }
});

test ('convert from a bOt file equals a direct build, also after further adds and removals', async t => {
    const f = await fleet (t);
    const lines = [
        [file ('f'), file ('d/x', 3), { type: 'd', path: 'd/empty' }, { type: 'l', path: 'link', linktarget: '../t' }],
        [file ('g'), file ('d/x', 4)],
        [file ('f'), file ('g'), file ('d/x', 4)],
        [file ('f', 2), file ('g'), file ('d/x', 4), file ('d/z')]
    ];
    for (let i = 0; i < lines.length; i++) await f.add (`2024-01-0${i + 1}-120000`, lines[i]);
    await f.remove ('2024-01-01-120000');
    await f.check ('direct');
    const converted = {};
    for (const schema of ['v1', 'v2']) {
        const target = path.join (f.dir, 'converted-' + schema + '.sqlite');
        const stats = await convertFromBot (f.botFile, target, { schema });
        assert.equal (stats.archives, 3);
        converted[schema] = { builder: SqliteBuilder.open (target), reader: SqliteReader.open (target) };
        t.after (async () => { await converted[schema].builder.close (); await converted[schema].reader.close (); });
    }
    const compare = async label => {
        const expected = await f.check (label);
        for (const [schema, { reader }] of Object.entries (converted)) {
            assert.deepEqual (diffDumps (expected, await dumpIndex (reader, 3)), [], `${label}: converted ${schema}`);
        }
    };
    await compare ('converted');
    // Pending root starts, current sums and change hints must carry over: continue both ways.
    const steps = [['add', '2024-01-05-120000', [file ('f', 2), file ('d/x', 4)]], ['remove', '2024-01-02-120000'],
        ['add', '2024-01-06-120000', [file ('f', 2), file ('g'), file ('d/x', 5)]], ['remove', '2024-01-06-120000']];
    for (const [action, name, listing] of steps) {
        if (action === 'add') {
            await f.add (name, listing);
            for (const { builder } of Object.values (converted)) await builder.addArchive ({ name }, { kind: 'file', path: path.join (f.dir, name + '.json') });
        } else {
            await f.remove (name);
            for (const { builder } of Object.values (converted)) await builder.removeArchive (name);
        }
        await compare (action + ' ' + name);
    }
});

test ('change lists must start at the latest archive', async t => {
    const dir = tempDir (t, 'index-base-');
    const builder = SqliteBuilder.open (path.join (dir, 'i.sqlite'));
    t.after (() => builder.close ());
    await builder.addArchive ({ name: '2024-01-01-120000' }, { kind: 'entries', entries: [{ type: '-', path: 'x', size: 1, mtime: 1 }] });
    await assert.rejects (builder.addArchiveFromChanges ({ name: '2024-01-02-120000' }, { kind: 'entries', entries: [] }, { base: '2023-12-31-120000' }), /latest archive is 2024-01-01-120000/);
    await assert.rejects (builder.addArchive ({ name: '2024-01-01-120000' }, { kind: 'entries', entries: [] }), /already in the index/);
    await assert.rejects (builder.removeArchive ('2023-01-01-120000'), /not part of archives/);
    assert.ok (ChangeListIncompleteError);
});

test ('bOt readers serve old and new files through the interface', async t => {
    const dir = tempDir (t, 'index-bot-');
    fs.writeFileSync (path.join (dir, '2024-01-01-120000.json'), JSON.stringify (file ('x')) + '\n');
    treeJs (dir, '-c', '-i', 'b-data-tree.bin', '+2024-01-01-120000.json');
    const reader = await BotReader.open (path.join (dir, 'b-data-tree.bin'));
    t.after (() => reader.close ());
    assert.deepEqual (await reader.history ('x'), { a: [-1], s: 1, t: Date.parse ('2024-01-01T12:00:00Z'), l: undefined, C: undefined, S: undefined, c: undefined });
    assert.equal (await reader.history ('missing'), null);
    await assert.rejects (reader.snapshotPage ('', 1, 'not-a-number'), /invalid cursor/);
    await assert.rejects (reader.filesFirst ('', { revision: 'other' }), /changed/);
});
