const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const path = require ('node:path');
const os = require ('node:os');
const { randomUUID } = require ('node:crypto');
const exec = require ('node:util').promisify (require ('node:child_process').execFile);
const { Borg } = require ('../dist/bot/borg');
const { createBackupExecutor } = require ('../dist/backup/backup-engine');
const { exportKey } = require ('../dist/backup/maintenance');
const { extract } = require ('../dist/restore/restore');
const { RestoreTrees } = require ('../dist/restore/trees');
const { browseFiles } = require ('../dist/restore/archive-browse');
const { planOf } = require ('./v2');

test ('Borg 2 encrypted repository, managed backup, maintenance and exact restores of repeated names', {
    skip: !process.env.BORG2_BINARY && 'Set BORG2_BINARY to the absolute path of Borg 2', timeout: 360000
}, async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg2-'));
    const cwd = process.cwd (), env = process.env;
    process.chdir (dir);
    let trees;
    t.after (async () => { await trees?.close (); process.chdir (cwd); process.env = env; await fs.rm (dir, { recursive: true, force: true }); });
    await fs.symlink (env.BORG2_BINARY, 'borg');
    process.env = { ...env, BORG_BASE_DIR: dir, BORG_CACHE_DIR: path.join (dir, 'cache'), PATH: dir + path.delimiter + env.PATH };
    const borg = Borg.detect ();
    assert.equal (borg.major, 2);
    const location = path.join (dir, 'repo');
    const credential = { id: 'key', name: 'Key', passphrase: 'fixture-passphrase' };
    const destination = planOf ({ id: 'daily', name: 'Daily', mode: 'local', repository: location,
        sources: [path.join (dir, 'source')], templates: [], index: true }, credential);
    const repository = destination.repository;
    const execute = createBackupExecutor (undefined, { borg });
    const run = async (plan, archive) => {
        const id = randomUUID ();
        const code = await execute (plan, { id, archive }, new AbortController ().signal);
        assert.equal (code, 0, await fs.readFile ('log/backups/' + id + '.log', 'utf8'));
    };
    await run ({ kind: 'initialize', repository });
    await fs.mkdir ('source');
    await fs.writeFile ('source/file', 'managed');
    await run ({ kind: 'backup', destination }, 'daily-2026-10-29-123456');
    await run ({ kind: 'check', repository, verifyData: true });
    await run ({ kind: 'compact', repository });
    assert.match ((await exportKey (repository, 30000, borg)).key, /^BORG_KEY /);
    const options = { cwd: path.join (dir, 'source'), env: { ...process.env, BORG_PASSPHRASE: credential.passphrase } };
    const contents = new Map ();
    await fs.symlink ('file', 'source/link');
    await fs.writeFile ('source/other', 'unselected');
    for (const text of ['first', 'second snapshot']) {
        await fs.writeFile ('source/file', text);
        const { stdout } = await exec ('borg', ['--repo', location, 'create', '--json', '--timestamp', '2026-10-30T12:34:56+00:00', 'daily', '.'], options);
        contents.set (JSON.parse (stdout).archive.id, text);
    }
    destination.origin = { type: 'external' };
    await run ({ kind: 'index', destination });
    trees = new RestoreTrees (() => [destination]);
    await trees.open ();
    const entry = trees.get ('daily');
    assert.equal (entry.archives.length, 4);
    assert.match (entry.archives[1], /^2026-10-29-123456@[a-f0-9]{64}$/);
    const root = await browseFiles (entry, '', 100);
    assert.equal (root.c.link.l, 'file');
    assert.ok (root.c.file.t > 0);
    const keys = entry.archives.slice (2);
    assert.deepEqual (new Set (keys.map (key => key.split ('@')[1])), new Set (contents.keys ()));
    for (const archive of keys) {
        const id = archive.split ('@')[1];
        const directory = path.join (dir, 'out', archive, 'alice');
        const job = { target: 'daily', requestedBy: 'alice', handle: randomUUID (), queuedAt: new Date ().toISOString (),
            params: { archive, directory, list: ['file', 'link'] } };
        const result = await extract (job, { repository: location, root: path.join (dir, 'out'), args: ['--noxattrs'], env: options.env }, 5, undefined, { borg });
        assert.equal (result.error, undefined, await fs.readFile ('log/' + job.handle + '.log', 'utf8'));
        assert.equal (await fs.readFile (path.join (directory, 'file'), 'utf8'), contents.get (id));
        assert.equal (await fs.readlink (path.join (directory, 'link')), 'file');
        await assert.rejects (fs.access (path.join (directory, 'other')));
    }

    // Download the second snapshot through the same job, permission-independent streaming and lock code.
    const express = require ('express');
    const { StateStore } = require ('../dist/state/state-store');
    const { RepositoryLocks } = require ('../dist/backup/repository-lock');
    const { Downloads } = require ('../dist/restore/download');
    const state = await StateStore.open (path.join (dir, 'var'));
    const downloads = new Downloads (state, new RepositoryLocks (), { borg });
    const app = express ();
    app.get ('/tar', (_req, res) => downloads.serve (res, { plan: destination, archive: keys[1], list: ['file'], user: 'alice' }));
    const server = app.listen (0, '127.0.0.1');
    try {
        await require ('node:events').once (server, 'listening');
        const response = await fetch ('http://127.0.0.1:' + server.address ().port + '/tar');
        assert.equal (response.status, 200);
        await fs.writeFile ('archive.tar', Buffer.from (await response.arrayBuffer ()));
        assert.equal ((await exec ('tar', ['-xOf', 'archive.tar'])).stdout, contents.get (keys[1].split ('@')[1]));
    } finally {
        await new Promise (resolve => { server.close (resolve); });
        await downloads.stop ();
        state.close ();
    }
});
