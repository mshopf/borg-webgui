const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs');
const { parseConfig } = require ('../dist/config');

const base = { data: [{ file: 'test-data-tree.bin', restore: '/restore', enable: true }], auth: { admin: { pwd: 'hash' } } };
const parse = value => parseConfig (JSON.stringify (value));

test ('configuration validates legacy expressions, defaults, hooks and the example', () => {
    const result = parse (base);
    assert.equal (result.data[0].enable, true);
    assert.equal (result.max_cache_entries, 5000);
    assert.equal (result.max_status_entries, 30);
    assert.equal (result.client_config.max_restore_entries_trivial, 1000);
    assert.equal (parse ({ ...base, httpPort: 0 }).httpPort, 0);
    assert.equal (parse ({ ...base, data: [{ file: 'x', restore: 'y' }] }).data[0].enable, false);
    const hooks = parseConfig ('({... ' + JSON.stringify (base) + ', hook_preroutes(app) { app.called = true; }})');
    const app = {};
    hooks.hook_preroutes (app);
    assert.equal (app.called, true);
    const example = parseConfig (fs.readFileSync (require.resolve ('../config_example.js'), 'utf8'));
    assert.equal (example.data[0].enable, true);
});

test ('invalid configuration is rejected at its untyped boundary', () => {
    for (const value of [null, [], {}, { ...base, data: false }, { ...base, auth: [] },
        { ...base, httpPort: '8080' }, { ...base, httpsPort: 65536 },
        { ...base, max_cache_entries: -1 }, { ...base, max_status_entries: 1.5 },
        { ...base, data: [{ file: 'x', restore: 'y', enable: 'true' }] },
        { ...base, data: [{ file: 'x', restore: 'y', borg_args: [12] }] },
        { ...base, auth: { admin: { pwd: false } } }, { ...base, hook_postroutes: true }]) {
        assert.throws (() => parse (value));
    }
});

test ('setup migration rejects malformed legacy settings instead of writing defaults', async t => {
    const fsPromises = require ('node:fs/promises');
    const os = require ('node:os'); const path = require ('node:path');
    const { initializeJsonSettings } = require ('../dist/config');
    const dir = await fsPromises.mkdtemp (path.join (os.tmpdir (), 'borg-setup-'));
    const previous = process.cwd (); process.chdir (dir);
    t.after (async () => { process.chdir (previous); await fsPromises.rm (dir, { recursive: true, force: true }); });
    const configDir = path.join (dir, 'etc'); await fsPromises.mkdir (configDir);
    await fsPromises.writeFile ('config.js', 'invalid javascript (');
    await assert.rejects (initializeJsonSettings (configDir));
    await assert.rejects (fsPromises.access (path.join (configDir, 'server.json')));
    await fsPromises.rm ('config.js');
    await initializeJsonSettings (configDir);
    assert.equal (JSON.parse (await fsPromises.readFile (path.join (configDir, 'server.json'), 'utf8')).httpPort, 8080);
});

test ('setup migration keeps password hashes out of server.json but returns them for the user import', async t => {
    const fsPromises = require ('node:fs/promises');
    const os = require ('node:os'); const path = require ('node:path');
    const { initializeJsonSettings } = require ('../dist/config');
    const { ManagementStore } = require ('../dist/management-store');
    const dir = await fsPromises.mkdtemp (path.join (os.tmpdir (), 'borg-setup-'));
    const previous = process.cwd (); process.chdir (dir);
    t.after (async () => { process.chdir (previous); await fsPromises.rm (dir, { recursive: true, force: true }); });
    const configDir = path.join (dir, 'etc'); await fsPromises.mkdir (configDir);
    const hash = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g';
    await fsPromises.writeFile ('config.js', `({ httpPort: 9000, data: [], auth: { admin: { pwd: '${hash}' } }, hook_poststartup () {} })`);
    const legacy = await initializeJsonSettings (configDir);
    const settings = JSON.parse (await fsPromises.readFile (path.join (configDir, 'server.json'), 'utf8'));
    assert.equal (settings.httpPort, 9000);
    assert.equal (settings.auth, undefined);
    assert.equal (JSON.stringify (settings).includes ('argon2'), false);
    const store = await ManagementStore.open (configDir, legacy);
    assert.deepEqual (store.snapshot ().users.map (user => [user.id, user.admin]), [['admin', true]]);
    assert.equal (await initializeJsonSettings (configDir), undefined);
});
