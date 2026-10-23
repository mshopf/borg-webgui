const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const path = require ('node:path');
const { test } = require ('node:test');
const { archive, next_archive, sandbox, tree, dump } = require ('./helpers');

test ('Node 24 reads compressed listings and preserves full/incremental tree results', async t => {
    const dir = await sandbox (t);
    const first = `+backup-${archive}.json.bz2`;
    await tree (dir, '-c', '-m', 'full-data-tree.bin', first);
    await tree (dir, '-c', '-m', 'plain-data-tree.bin', `+backup-${archive}.json`);
    assert.deepEqual (await fs.readFile (path.join (dir, 'plain-data-tree.bin')),
                      await fs.readFile (path.join (dir, 'full-data-tree.bin')));
    const original = await dump (dir, 'full-data-tree.bin');
    assert.deepEqual (original.archives, [null, archive]);
    const docs = original.root.c['/docs'].c;
    assert.equal (docs['hello.txt'].s, 12);
    assert.equal (docs['link'].l, 'hello.txt');
    assert.equal (docs['/sub dir'].c['résumé.txt'].s, 7);

    // A second uncompressed listing also exercises Node's readline module.
    const entries = [
        { type: 'd', path: 'docs' },
        { type: '-', path: 'docs/hello.txt', size: 24, isomtime: '2026-10-23T12:00:00' },
        { type: 'l', path: 'docs/link', linktarget: 'hello.txt' },
        { type: 'd', path: 'docs/sub dir' },
        { type: '-', path: 'docs/sub dir/résumé.txt', size: 7, isomtime: '2026-10-22T12:00:00' },
    ];
    await fs.writeFile (path.join (dir, `backup-${next_archive}.json`),
                        entries.map (e => JSON.stringify (e)).join ('\n') + '\n');
    const second = `+backup-${next_archive}.json`;
    await tree (dir, '-m', 'full-data-tree.bin', second);
    await tree (dir, '-c', '-i', 'incremental-data-tree.bin', first);
    await tree (dir, '-i', 'incremental-data-tree.bin', second);
    // Rewriting puts incremental output in the same canonical order.
    await tree (dir, '-i', 'incremental-data-tree.bin');
    assert.deepEqual (await fs.readFile (path.join (dir, 'incremental-data-tree.bin')),
                      await fs.readFile (path.join (dir, 'full-data-tree.bin')));
    const updated = await dump (dir, 'full-data-tree.bin');
    assert.deepEqual (updated.archives, [null, archive, next_archive]);
    assert.equal (updated.root.c['/docs'].c['hello.txt'].s, 24);
    assert.deepEqual (updated.root.c['/docs'].c['hello.txt'].a, [-1, -2]);

    await tree (dir, '-m', 'full-data-tree.bin', `-${next_archive}`);
    await tree (dir, '-i', 'incremental-data-tree.bin', `-${next_archive}`);
    assert.deepEqual (await dump (dir, 'incremental-data-tree.bin'),
                      await dump (dir, 'full-data-tree.bin'));
    assert.deepEqual ((await dump (dir, 'full-data-tree.bin')).archives, [null, archive]);
});

test ('full and incremental indexes preserve filenames matching object properties', async t => {
    const dir = await sandbox (t);
    const names = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
    const entries = names.map ((name, i) => ({ type: '-', path: name, size: i+1, isomtime: '2026-10-22T12:00:00' }));
    await fs.writeFile (path.join (dir, 'special-'+archive+'.json'), entries.map (e => JSON.stringify (e)).join ('\n')+'\n');
    await tree (dir, '-c', '-m', 'full-data-tree.bin', '+special-'+archive+'.json');
    await tree (dir, '-c', '-i', 'incremental-data-tree.bin', '+special-'+archive+'.json');
    for (const mode of ['full', 'incremental']) {
        const data = await dump (dir, mode+'-data-tree.bin');
        assert.deepEqual (Object.keys (data.root.c).sort (), names.sort ());
        for (const entry of entries) assert.equal (data.root.c[entry.path].s, entry.size);
        await tree (dir, '-'+(mode === 'full' ? 'm' : 'i'), mode+'-data-tree.bin', '-'+archive);
    }
});
