const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { test } = require ('node:test');
const create_directory = require ('../restore-directory');

test ('restore destinations are private fresh directories and never existing links', async t => {
    const root = await fs.mkdtemp (path.join (os.tmpdir(), 'borg-destination-test-'));
    t.after (() => fs.rm (root, { recursive: true, force: true }));
    const directory = await create_directory (root, 'archive', 'one');
    assert.equal ((await fs.stat (directory)).mode & 0o777, 0o700);
    await assert.rejects (create_directory (root, 'archive', 'one'), { code: 'EEXIST' });
    await fs.symlink (directory, path.join (root, 'archive-two'));
    await assert.rejects (create_directory (root, 'archive', 'two'), { code: 'EEXIST' });
    await fs.symlink (directory, path.join (root, 'linked-root'));
    await assert.rejects (create_directory (path.join (root, 'linked-root'), 'archive', 'three'), /real directory/);
    assert.deepEqual (await fs.readdir (directory), []);
});
