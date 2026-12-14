const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const express = require ('express');
const argon2 = require ('argon2');
const { ManagementStore } = require ('../dist/config/management-store');
const { AccessControl, protectMutation } = require ('../dist/auth/access-control');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { StateStore } = require ('../dist/state/state-store');
const { RepositoryLocks } = require ('../dist/backup/repository-lock');
const { RestoreQueue, extract } = require ('../dist/restore/restore');
const { restoreRoutes } = require ('../dist/http/restore');
const { statusRoutes } = require ('../dist/http/status');
const { logRoutes } = require ('../dist/http/logs');
const { jobRoutes } = require ('../dist/http/jobs');
const { seed } = require ('./v2');

const delay = ms => new Promise (resolve => { setTimeout (resolve, ms); });
// Generous: the whole suite runs in parallel, and each fake Borg is a Node process.
async function until (predicate, what) {
    for (const deadline = Date.now () + 15000; Date.now () < deadline; await delay (10)) if (await predicate ()) return;
    throw Error ('Timed out waiting for ' + what);
}

test ('restore jobs are cancelled by permitted users, audited, and their logs stay readable after a restart', { timeout: 30000 }, async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-restore-jobs-'));
    const cwd = process.cwd (), previousPath = process.env.PATH;
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); process.env.PATH = previousPath; await fs.rm (dir, { recursive: true, force: true }); });
    await fs.mkdir ('bin');
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + previousPath;
    process.env.TEST_RESTORE_ROOT = dir;
    // Extracts until it is terminated, and records that it was.
    await fs.writeFile ('bin/borg', `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
const handle = path.basename(args[args.indexOf('--patterns-from') + 1]).slice('borg-restore-'.length, -'.patterns'.length);
process.on('SIGTERM', () => { fs.writeFileSync(path.join(process.env.TEST_RESTORE_ROOT, 'terminated-' + handle), ''); process.exit(143); });
fs.writeFileSync(path.join(process.env.TEST_RESTORE_ROOT, 'started-' + handle), '');
console.log('extracting');
setInterval(() => {}, 1000);
`, { mode: 0o755 });

    const password = 'restore-test-password';
    const hash = await argon2.hash (password);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    const user = (id, level) => ({ id, enabled: true, admin: id === 'admin', passwordHash: hash, access: level ? { b: level } : {} });
    await seed (store, { backups: [{ id: 'b', name: 'B', mode: 'local', repository: '/repo/b', sources: ['/srv'], restoreDirectory: path.join (dir, 'restore') }],
        users: [user ('admin'), user ('alice', 'restore'), user ('bob', 'restore'), user ('carol', 'browse')] });
    const locks = new RepositoryLocks ();
    const trees = {
        get: name => name === 'b' ? { archives: [null, '2026-12-01-030000'] } : undefined,
        entries: () => []
    };
    const config = () => ({ max_status_entries: 30, client_config: {} });
    const serve = async state => {
        const access = new AccessControl (store, state);
        const restores = new RestoreQueue (state, locks, { lockWaitSeconds: () => 1 });
        const service = new BackupService (store, state, async () => 0);
        const app = express ();
        app.use (express.json ());
        app.use (logRoutes ({ access, state }));
        app.use ('/api', (req, res, next) => access.authenticate (req, res, next));
        app.use ('/api', protectMutation);
        app.use ('/api', restoreRoutes ({ access, config, restores, state, store, trees }));
        app.use ('/api', statusRoutes ({ access, config, service, state, store, trees }));
        app.use ('/api', jobRoutes ({ access, restores, service, state }));
        app.use ((error, _req, res, _next) => { res.status (error.name === 'ZodError' ? 400 : error.status ?? 500).json ({ error: error.message }); });
        const server = app.listen (0);
        await new Promise (resolve => { server.once ('listening', resolve); });
        const url = 'http://127.0.0.1:' + server.address ().port;
        const close = async () => { await restores.stop (); server.closeAllConnections (); await new Promise (resolve => { server.close (resolve); }); };
        t.after (close);
        const call = (name, route, method = 'GET', body) => fetch (url + route, { method, headers: {
            Authorization: 'Basic ' + Buffer.from (name + ':' + password).toString ('base64'), 'Content-Type': 'application/json'
        }, body: body === undefined ? undefined : JSON.stringify (body) });
        return { restores, call, close };
    };
    let state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => state.close ());
    const { restores, call, close } = await serve (state);
    const request = async (list = ['etc/hosts']) => {
        const response = await call ('alice', '/api/restore/b', 'POST', { archive: '2026-12-01-030000', list });
        assert.equal (response.status, 200);
        return state.jobByHandle (await response.json ());
    };
    const cancel = (name, job) => call (name, '/api/jobs/' + job.id + '/cancel', 'POST', {});

    // A running restore and one queued behind it in the same repository.
    const running = await request (['etc/hosts', 'etc/passwd']);
    await until (() => fs.access ('started-' + running.handle).then (() => true, () => false), 'extract start');
    const queued = await request ();
    const status = async name => (await (await call (name, '/api/status')).json ()).state;
    const aliceView = await status ('alice');
    assert.deepEqual (aliceView.map (entry => [entry.handle, entry.state, entry.cancellable]), [[running.handle, 'run', true], [queued.handle, 'wait', true]]);
    assert.equal (aliceView[1].info, 'Queued until restore ' + running.handle + ' (alice) has finished');
    assert.deepEqual (await status ('carol'), []);

    // A restore carol may not see does not exist for her.
    assert.equal ((await cancel ('carol', queued)).status, 404);
    assert.equal ((await cancel ('bob', queued)).status, 200);
    assert.equal (state.job (queued.id).state, 'cancelled');
    assert.equal (state.job (queued.id).message, 'Cancelled before starting');

    assert.equal ((await cancel ('alice', running)).status, 200);
    await restores.idle ();
    assert.equal (state.job (running.id).state, 'cancelled');
    assert.ok (state.job (running.id).finishedAt);
    await fs.access ('terminated-' + running.handle);
    assert.match (await fs.readFile ('log/' + running.handle + '.log', 'utf8'), /Cancelled\n/);
    assert.equal ((await cancel ('alice', running)).status, 409);
    // An id that differs from the running job's in its first character (a random id may start with 0).
    const unknown = (running.id.startsWith ('0') ? '1' : '0') + running.id.slice (1);
    assert.equal ((await call ('alice', '/api/jobs/' + unknown + '/cancel', 'POST', {})).status, 404);
    assert.equal ((await (await call ('alice', '/api/status')).json ()).state[0].state, 'cancelled');

    // A restore waiting for its repository leaves the lock queue when cancelled.
    const release = await locks.acquire ('/repo/b', 'exclusive', 'backup Web to Local array (create archive)');
    const waiting = await request ();
    await until (() => state.job (waiting.id).state === 'waiting', 'repository wait');
    assert.match (state.job (waiting.id).message, /in use by backup Web to Local array/);
    assert.equal ((await cancel ('admin', waiting)).status, 200);
    await until (() => state.job (waiting.id).state === 'cancelled', 'cancellation');
    assert.deepEqual (locks.state ('/repo/b').waiting, []);
    release ();
    await assert.rejects (fs.access ('started-' + waiting.handle));

    const audit = state.auditEntries (undefined, 100);
    assert.deepEqual (audit.map (entry => [entry.user, entry.action]), [['alice', 'restore.request'], ['alice', 'restore.request'],
        ['bob', 'restore.cancel'], ['alice', 'restore.cancel'], ['alice', 'restore.request'], ['admin', 'restore.cancel']]);
    assert.deepEqual (audit[0].detail, { job: running.id, handle: running.handle, archive: '2026-12-01-030000', paths: 2, firstPath: 'etc/hosts' });
    assert.equal (audit[0].target, 'b');

    // After a restart the saved job authorizes log access: the requester even without a grant, restore users, admins.
    await close ();
    state.close ();
    state = await StateStore.open (path.join (dir, 'var'));
    await store.update (draft => { draft.users.find (item => item.id === 'alice').access = {}; });
    const restarted = await serve (state);
    const log = name => restarted.call (name, '/log/' + running.handle + '.log');
    for (const [name, expected] of [['alice', 200], ['bob', 200], ['admin', 200], ['carol', 403]]) assert.equal ((await log (name)).status, expected, name);
    assert.match ((await log ('alice')).headers.get ('content-type'), /^text\/plain/);
    assert.equal ((await restarted.call ('bob', '/log/0123abcd.log')).status, 403);
    assert.equal ((await restarted.call ('admin', '/log/0123abcd.log')).status, 404);
});

test ('a restore logs and counts every line of Borg output, whatever its line ending', async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-restore-lines-'));
    const cwd = process.cwd (), previousPath = process.env.PATH;
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); process.env.PATH = previousPath; await fs.rm (dir, { recursive: true, force: true }); });
    await fs.mkdir ('bin');
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + previousPath;
    // CRLF split across writes, a lone CR, an empty line, a multibyte character split across writes, no final newline.
    await fs.writeFile ('bin/borg', `#!/usr/bin/env node
const { setTimeout: delay } = require('node:timers/promises');
(async () => {
    process.stdout.write('srv/a\\r');
    await delay(20);
    process.stdout.write('\\nsrv/b\\rsrv/c\\n\\nsrv/');
    process.stdout.write(Buffer.from([0xc3]));
    await delay(20);
    process.stdout.write(Buffer.from([0xa4]));
    process.stdout.write('\\nsrv/last');
    process.stderr.write('warning: one\\r\\n');
})();
`, { mode: 0o755 });
    const job = { id: 'j', kind: 'restore', target: 'b', origin: 'manual', state: 'running', queuedAt: new Date ().toISOString (), message: '',
        handle: 'lines001', requestedBy: 'alice', params: { archive: '2026-12-01-030000', list: ['srv/'], short: 'srv/', directory: path.join (dir, 'restore/b/2026-12-01-030000/alice-lines001') } };
    const result = await extract (job, { repository: '/repo/b', root: path.join (dir, 'restore/b'), args: [], env: process.env }, 1);
    assert.deepEqual (result, { lines: 6, target: path.join (dir, 'restore/b/2026-12-01-030000/alice-lines001') });
    const log = await fs.readFile ('log/lines001.log', 'utf8');
    for (const line of ['srv/a', 'srv/b', 'srv/c', 'srv/ä', 'srv/last', 'warning: one']) assert.ok (log.includes ('\n' + line + '\n'), line);
    assert.ok (!log.includes ('\r'));
    assert.match (log, /Exit code 0, signal null, lines 6\n/);
});

test ('a restore fails instead of hanging when Borg cannot be started', { timeout: 10000 }, async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-restore-missing-'));
    const cwd = process.cwd ();
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); await fs.rm (dir, { recursive: true, force: true }); });
    // No borg on this PATH: the spawn fails with ENOENT.
    await fs.mkdir ('empty');
    const job = { id: 'j', kind: 'restore', target: 'b', origin: 'manual', state: 'running', queuedAt: new Date ().toISOString (), message: '',
        handle: 'missing01', requestedBy: 'alice', params: { archive: '2026-12-01-030000', list: ['srv/'], short: 'srv/', directory: path.join (dir, 'restore/b/2026-12-01-030000/alice-missing01') } };
    await assert.rejects (extract (job, { repository: '/repo/b', root: path.join (dir, 'restore/b'), args: [], env: { PATH: path.join (dir, 'empty') } }, 1), /ENOENT/);
    // The folder, closed while Borg runs, is open again after the failed attempt.
    assert.equal ((await fs.stat (job.params.directory)).mode & 0o777, 0o777 & ~process.umask ());
});

test ('restore capacity, queue expiry and extraction timeout release their slots', { timeout: 10000 }, async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-limits-'));
    const cwd = process.cwd ();
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); await fs.rm (dir, { recursive: true, force: true }); });
    const state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => state.close ());
    const locks = new RepositoryLocks ();
    const release = await locks.acquire ('/repo', 'exclusive', 'busy');
    const queue = new RestoreQueue (state, locks, {
        limits: () => ({ max_restore_jobs: 2, restore_queue_timeout_ms: 100, restore_timeout_ms: 100 }),
        runner: (_job, _context, _wait, signal) => new Promise (resolve => {
            signal.addEventListener ('abort', () => resolve ({ error: 'stopped', target: dir, lines: 0 }), { once: true });
        })
    });
    const submit = () => queue.enqueue ({ backup: 'b', sourceId: 's', archive: 'a', list: ['f'], user: 'alice', directory: dir },
        { repository: '/repo', root: dir, args: [], env: {} });
    const first = submit (), pending = submit ();
    assert.throws (submit, { status: 429 });
    await until (() => state.job (pending.id).finishedAt, 'queue expiry');
    release ();
    await queue.idle ();
    for (const job of [first, pending]) assert.match (state.job (job.id).message, /expired/);
    const running = submit ();
    await until (() => state.job (running.id).finishedAt, 'extraction timeout');
    assert.match (state.job (running.id).message, /timeout/);
    assert.equal (state.job (running.id).state, 'error');
});

test ('restore output is bounded for a long unterminated line and an existing folder is refused', async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-log-limit-'));
    const cwd = process.cwd ();
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); await fs.rm (dir, { recursive: true, force: true }); });
    await fs.writeFile ('borg', '#!/usr/bin/env node\nprocess.stdout.write(Buffer.alloc(8*1024*1024,120));', { mode: 0o755 });
    const job = { target: 'b', queuedAt: new Date ().toISOString (), handle: 'limit001', requestedBy: 'alice',
        params: { archive: 'a', list: ['f'], directory: path.join (dir, 'restore/a/alice-limit001') } };
    const run = () => extract (job, { repository: '/repo', root: path.join (dir, 'restore'), args: [],
        env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH } }, 1, undefined, { logBytes: 32 });
    assert.equal ((await run ()).lines, 1);
    const log = await fs.readFile ('log/limit001.log', 'utf8');
    assert.equal (log.match (/limit reached/g).length, 1);
    assert.ok (log.length < 2048);
    await assert.rejects (run (), { code: 'EEXIST' });
});
