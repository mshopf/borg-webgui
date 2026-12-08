// Regressions from the security review of the backend.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const express = require ('express');
const { errorHandler } = require ('../dist/http/errors');
const { extract } = require ('../dist/restore/restore');

/** A temporary working directory with a fake `borg` (a Node script) first in PATH. */
async function sandbox (t, borg) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-security-'));
    const cwd = process.cwd (), previous = { ...process.env };
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); process.env = previous; await fs.rm (dir, { recursive: true, force: true }); });
    await fs.mkdir ('bin');
    if (borg !== undefined) await fs.writeFile ('bin/borg', '#!/usr/bin/env node\n' + borg, { mode: 0o755 });
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + process.env.PATH;
    return dir;
}
async function listen (t, app) {
    const server = app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    t.after (async () => { server.closeAllConnections (); await new Promise (resolve => { server.close (resolve); }); });
    return 'http://127.0.0.1:' + server.address ().port;
}

test ('a body that is not JSON gets a fixed message; the parser message, which quotes the body, is neither returned nor logged', async t => {
    const app = express ();
    app.use (express.json ());
    app.post ('/', (_req, res) => { res.json (true); });
    app.use (errorHandler);
    const url = await listen (t, app);
    const logged = [];
    t.mock.method (console, 'error', (...args) => { logged.push (args.join (' ')); });
    const response = await fetch (url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password": "hunter2-secret' });
    assert.equal (response.status, 400);
    assert.deepEqual (await response.json (), { error: 'Invalid JSON' });
    assert.deepEqual (logged, ['Invalid JSON']);
});

test ('restore logs and failure messages pass the passphrase redaction', async t => {
    const dir = await sandbox (t, `console.log('extracting with ' + process.env.BORG_PASSPHRASE);
console.error('failed: ' + process.env.BORG_PASSPHRASE.slice(0, 5));
setTimeout(() => { process.stderr.write(process.env.BORG_PASSPHRASE.slice(5) + '\\n'); process.exit(2); }, 50);
`);
    const job = { id: 'j', kind: 'restore', target: 'b', origin: 'manual', state: 'running', queuedAt: new Date ().toISOString (), message: '',
        handle: 'secret01', requestedBy: 'alice', params: { archive: '2026-12-01-030000', list: ['srv/'], short: 'srv/', directory: path.join (dir, 'restore/b/2026-12-01-030000/alice-secret01') } };
    const result = await extract (job, { repository: '/repo/b', root: path.join (dir, 'restore'), args: [], env: { ...process.env, BORG_PASSPHRASE: 'restore-passphrase' } }, 1);
    assert.match (result.error, /^Exit code 2/);
    const log = await fs.readFile ('log/secret01.log', 'utf8');
    assert.match (log, /extracting with \[redacted\]/);
    assert.equal (log.includes ('restore-passphrase'), false);
});

test ('a secret that cannot be written leaves the document and its revisions unchanged; secrets of interrupted saves are removed on open', async t => {
    const { ManagementStore } = require ('../dist/config/management-store');
    const dir = await sandbox (t);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update ((draft, secrets) => { draft.credentials.push ({ id: 'key', name: 'Key' }); secrets.set ('key', 'first-secret'); });
    const before = await fs.readFile ('etc/management.json', 'utf8');
    // The document cannot be written: the new passphrases must not stay either.
    await fs.rename ('etc/management.json', 'saved.json');
    await fs.mkdir ('etc/management.json');
    await assert.rejects (store.update ((draft, secrets) => {
        draft.credentials[0].name = 'Renamed'; secrets.set ('key', 'second-secret');
        draft.credentials.push ({ id: 'other', name: 'Other' }); secrets.set ('other', 'other-secret');
    }));
    assert.deepEqual ([store.passphrase ('key'), store.hasPassphrase ('other'), store.snapshot ().credentials.map (item => item.name)], ['first-secret', false, ['Key']]);
    await fs.rmdir ('etc/management.json');
    await fs.rename ('saved.json', 'etc/management.json');
    // A secret file whose write fails: nothing changes.
    await fs.mkdir ('etc/secrets/credential-blocked');
    await assert.rejects (store.update ((draft, secrets) => { draft.credentials.push ({ id: 'blocked', name: 'Blocked' }); secrets.set ('blocked', 'secret'); }));
    assert.equal (await fs.readFile ('etc/management.json', 'utf8'), before);
    assert.deepEqual (store.snapshot ().credentials.map (item => [item.id, item.revision]), [['key', 1]]);
    await fs.rmdir ('etc/secrets/credential-blocked');
    // A save that stopped after its secret was in place, and one that stopped before removing a secret.
    await fs.writeFile ('etc/secrets/credential-orphan', 'secret', { mode: 0o600 });
    await fs.writeFile ('etc/secrets/credential-key.0b5a1c8e-6c39-4c1d-9a51-6f1a0e7d2b11.tmp', 'partial', { mode: 0o600 });
    await fs.writeFile ('etc/secrets/metrics-token', 'token-of-the-settings', { mode: 0o600 });
    const reopened = await ManagementStore.open (path.join (dir, 'etc'));
    assert.deepEqual ((await fs.readdir ('etc/secrets')).sort (), ['credential-key', 'metrics-token']);
    assert.equal (reopened.passphrase ('key'), 'first-secret');
});

test ('revisions stay monotonic across deleting and recreating an object', async t => {
    const { ManagementStore, expectRevision } = require ('../dist/config/management-store');
    const dir = await sandbox (t);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update (draft => { draft.credentials.push ({ id: 'key', name: 'Key' }); });
    await store.update (draft => { draft.credentials[0].name = 'Key 2'; });
    // A tab still holds revision 1 of the deleted credential.
    await store.update (draft => { draft.credentials = []; });
    const { changes } = await store.update (draft => { draft.credentials.push ({ id: 'key', name: 'New key' }); });
    assert.deepEqual (changes, [{ collection: 'credentials', id: 'key', revision: 3 }]);
    await assert.rejects (store.update (draft => { expectRevision (draft.credentials, 'key', 1, 'Credential'); }), /was changed meanwhile/);
    await assert.rejects (store.update (draft => { expectRevision (draft.credentials, 'key', 2, 'Credential'); }), /was changed meanwhile/);
    // The floor survives a restart.
    await store.update (draft => { draft.credentials = []; });
    const reopened = await ManagementStore.open (path.join (dir, 'etc'));
    assert.deepEqual ((await reopened.update (draft => { draft.credentials.push ({ id: 'key', name: 'Again' }); })).changes, [{ collection: 'credentials', id: 'key', revision: 4 }]);
});

const restoreJob = (dir, handle, archive = '2026-12-01-030000') => ({ id: 'job-' + handle, kind: 'restore', target: 'b', origin: 'manual', state: 'running',
    queuedAt: new Date ().toISOString (), message: '', handle, requestedBy: 'alice',
    params: { archive, list: ['srv/'], short: 'srv/', directory: path.join (dir, 'restore/b', archive, 'alice-' + handle) } });

test ('a restore does not extract through a symbolic link on the way to its folder', async t => {
    const dir = await sandbox (t, `require('node:fs').writeFileSync('extracted', 'x');\n`);
    const outside = path.join (dir, 'outside');
    await fs.mkdir (outside);
    await fs.mkdir ('restore/b', { recursive: true });
    await fs.symlink (outside, 'restore/b/2026-12-01-030000');
    const job = restoreJob (dir, 'link0001');
    await assert.rejects (extract (job, { repository: '/repo/b', root: path.join (dir, 'restore/b'), args: [], env: process.env }, 1), /not a plain directory below/);
    assert.deepEqual (await fs.readdir (outside), []);
    // A folder outside the restore root is refused as well.
    const escaping = { ...job, params: { ...job.params, directory: path.join (dir, 'elsewhere/alice-link0001') } };
    await assert.rejects (extract (escaping, { repository: '/repo/b', root: path.join (dir, 'restore/b'), args: [], env: process.env }, 1), /not a plain directory below/);
});

test ('restored files lose setuid and setgid bits; device nodes, FIFOs and sockets are removed; the folder stays closed meanwhile', async t => {
    const probe = path.join (os.tmpdir (), 'borg-mknod-' + process.pid);
    // Device nodes need CAP_MKNOD, which containers often lack.
    const devices = require ('node:child_process').spawnSync ('mknod', [probe, 'c', '1', '3']).status === 0;
    await fs.rm (probe, { force: true });
    const dir = await sandbox (t, `const fs = require('node:fs'), net = require('node:net'), { spawnSync } = require('node:child_process');
fs.writeFileSync('mode', (fs.statSync('.').mode & 0o777).toString(8));
fs.mkdirSync('srv/bin', { recursive: true });
fs.writeFileSync('srv/bin/setuid', ''); fs.chmodSync('srv/bin/setuid', 0o4755);
fs.writeFileSync('srv/bin/setgid', ''); fs.chmodSync('srv/bin/setgid', 0o2711);
fs.writeFileSync('srv/bin/plain', ''); fs.chmodSync('srv/bin/plain', 0o755);
fs.symlinkSync(process.env.OUTSIDE_FILE, 'srv/bin/link');
spawnSync('mkfifo', ['srv/fifo']);
${devices ? "spawnSync('mknod', ['srv/null', 'c', '1', '3']);" : ''}
net.createServer().listen('srv/socket', () => { console.log('srv/'); process.exit(0); });
`);
    const outsideFile = path.join (dir, 'outside-setuid');
    await fs.writeFile (outsideFile, '');
    await fs.chmod (outsideFile, 0o4755);
    process.env.OUTSIDE_FILE = outsideFile;
    const job = restoreJob (dir, 'priv0001');
    const result = await extract (job, { repository: '/repo/b', root: path.join (dir, 'restore/b'), args: [], env: process.env }, 1);
    assert.equal (result.error, undefined);
    const folder = job.params.directory;
    assert.equal (await fs.readFile (path.join (folder, 'mode'), 'utf8'), '700');
    assert.equal ((await fs.stat (folder)).mode & 0o777, 0o777 & ~process.umask ());
    const mode = async file => ((await fs.lstat (path.join (folder, file))).mode & 0o7777).toString (8);
    assert.deepEqual ([await mode ('srv/bin/setuid'), await mode ('srv/bin/setgid'), await mode ('srv/bin/plain')], ['755', '711', '755']);
    assert.deepEqual ((await fs.readdir (path.join (folder, 'srv'))).sort (), ['bin']);
    // The symbolic link was not followed.
    assert.equal ((await fs.stat (outsideFile)).mode & 0o7777, 0o4755);
    const log = await fs.readFile ('log/priv0001.log', 'utf8');
    assert.match (log, /Removed setuid\/setgid bits: srv\/bin\/setuid \(4755 -> 755\)\n/);
    assert.match (log, /Removed setuid\/setgid bits: srv\/bin\/setgid \(2711 -> 711\)\n/);
    assert.match (log, /Removed FIFO: srv\/fifo\n/);
    assert.match (log, /Removed socket: srv\/socket\n/);
    if (devices) assert.match (log, /Removed device node: srv\/null\n/);
});

test ('a reused restore handle never sees an old log; pruning removes the logs of pruned restores but keeps restores awaiting cleanup', async t => {
    const crypto = require ('node:crypto');
    const { StateStore } = require ('../dist/state/state-store');
    const { RestoreQueue } = require ('../dist/restore/restore');
    const { RepositoryLocks } = require ('../dist/backup/repository-lock');
    const { ManagementStore } = require ('../dist/config/management-store');
    const { BackupService } = require ('../dist/backup/backup-runtime');
    const { seed } = require ('./v2');
    const dir = await sandbox (t);
    const state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => state.close ());
    // A log left by a pruned restore whose handle comes up again.
    await fs.mkdir ('log');
    await fs.writeFile ('log/aaaaaaaa.log', 'old restore of someone else\n');
    const handles = [Buffer.from ('aaaaaaaa', 'hex'), Buffer.from ('bbbbbbbb', 'hex')];
    const randomBytes = crypto.randomBytes;
    t.mock.method (crypto, 'randomBytes', size => handles.shift () ?? randomBytes (size));
    const queue = new RestoreQueue (state, new RepositoryLocks (), { runner: async job => ({ lines: 1, target: job.params.directory }) });
    const job = queue.enqueue ({ backup: 'b', sourceId: 'web', archive: 'a', list: ['x'], user: 'alice', directory: path.join (dir, 'restore') }, { repository: '/repo', root: path.join (dir, 'restore'), args: [], env: {} });
    await queue.idle ();
    t.mock.restoreAll ();
    assert.equal (job.handle, 'bbbbbbbb');
    assert.equal (await fs.readFile ('log/bbbbbbbb.log', 'utf8'), '');

    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await seed (store, { backups: [{ id: 'b', name: 'B', mode: 'local', repository: '/repo/b', sources: ['/srv'], sourceId: 'web' }] });
    await store.update (draft => { draft.sources[0].restore.keepDays = 3; });
    const old = (handle, details) => {
        state.putJob ({ id: 'old-' + handle, kind: 'restore', target: 'b', sourceId: 'web', origin: 'manual', requestedBy: 'alice', state: 'done', handle,
            queuedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z', message: 'done', details,
            params: { archive: 'a', list: ['x'], short: 'x', directory: path.join (dir, 'restore/a/alice-' + handle) } });
        return fs.writeFile ('log/' + handle + '.log', 'log of ' + handle);
    };
    await old ('cccccccc', { cleanedAt: '2026-01-05T00:00:00.000Z' });
    await old ('dddddddd');
    const service = new BackupService (store, state, async () => 0, { historyDays: () => 30, clock: () => new Date ('2026-06-01T00:00:00Z') });
    service.tick (new Date ('2026-06-01T00:00:00Z'));
    await service.stop ();
    // The cleaned restore and its log are gone; the one whose folder was not removed yet stays.
    assert.deepEqual ([state.job ('old-cccccccc'), state.job ('old-dddddddd')?.handle], [undefined, 'dddddddd']);
    for (let i = 0; i < 100 && await fs.access ('log/cccccccc.log').then (() => true, () => false); i++) await new Promise (resolve => { setTimeout (resolve, 10); });
    await assert.rejects (fs.access ('log/cccccccc.log'));
    await fs.access ('log/dddddddd.log');
    // Without keepDays nothing removes the folder, so the restore is pruned like other jobs.
    await store.update (draft => { draft.sources[0].restore.keepDays = 0; });
    const later = new BackupService (store, state, async () => 0, { historyDays: () => 30 });
    later.tick (new Date ('2026-06-02T00:00:00Z'));
    await later.stop ();
    assert.equal (state.job ('old-dddddddd'), undefined);
});

test ('/api/status lists only the jobs a "* = browse" user may see', async t => {
    const argon2 = require ('argon2');
    const { ManagementStore } = require ('../dist/config/management-store');
    const { StateStore } = require ('../dist/state/state-store');
    const { BackupService } = require ('../dist/backup/backup-runtime');
    const { AccessControl } = require ('../dist/auth/access-control');
    const { statusRoutes } = require ('../dist/http/status');
    const { seed } = require ('./v2');
    const dir = await sandbox (t);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    const passwordHash = await argon2.hash ('status-test-password');
    await seed (store, { backups: [{ id: 'web', name: 'Web', mode: 'local', repository: '/repo/web', sources: ['/srv'] }],
        users: [{ id: 'viewer', passwordHash, access: { '*': 'browse' } }, { id: 'admin', passwordHash, admin: true }] });
    const state = await StateStore.open (path.join (dir, 'var'));
    const service = new BackupService (store, state, async () => 0);
    t.after (async () => { await service.stop (); state.close (); });
    const job = (id, kind, target) => state.putJob ({ id, kind, target, sourceId: kind === 'cleanup' ? 'web' : undefined, origin: 'manual', state: 'done',
        queuedAt: '2026-12-01T03:00:0' + id.length + '.000Z', message: 'done' });
    job ('b', 'backup', 'web');
    job ('in', 'initialize', 'web');
    job ('chk', 'check', 'web');
    job ('comp', 'compact', 'web');
    job ('clean', 'cleanup', 'web');
    const access = new AccessControl (store, state);
    const app = express ();
    app.use ('/api', access.authenticate);
    app.use ('/api', statusRoutes ({ access, config: () => ({ max_status_entries: 30, client_config: {} }), service, state, store, trees: { entries: () => [] } }));
    const url = await listen (t, app);
    const runs = async user => (await (await fetch (url + '/api/status', { headers: { Authorization: 'Basic ' + Buffer.from (user + ':status-test-password').toString ('base64') } })).json ())
        .backupRuns.map (run => run.kind);
    assert.deepEqual (await runs ('viewer'), ['backup']);
    assert.deepEqual ((await runs ('admin')).sort (), ['backup', 'check', 'cleanup', 'compact', 'initialize']);
});
