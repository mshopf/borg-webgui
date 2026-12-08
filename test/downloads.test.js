// Restores as tar downloads (borg export-tar) and the cleanup of old restore folders.
process.env.TZ = 'UTC';
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { randomUUID } = require ('node:crypto');
const { spawnSync } = require ('node:child_process');
const express = require ('express');
const argon2 = require ('argon2');
const { ManagementStore } = require ('../dist/config/management-store');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { createBackupExecutor } = require ('../dist/backup/backup-engine');
const { StateStore } = require ('../dist/state/state-store');
const { Maintenance } = require ('../dist/backup/maintenance');
const { AccessControl, protectMutation } = require ('../dist/auth/access-control');
const { RepositoryLocks } = require ('../dist/backup/repository-lock');
const { RestoreQueue } = require ('../dist/restore/restore');
const { RestoreTrees } = require ('../dist/restore/trees');
const { destinationPlans } = require ('../dist/config/destinations');
const { recordIndexRepository } = require ('../dist/backup/backup-index');
const { restoreRoutes } = require ('../dist/http/restore');
const { jobRoutes } = require ('../dist/http/jobs');
const { overviewRoutes } = require ('../dist/http/overview');
const { restorePatterns } = require ('../dist/restore/restore-patterns');

const password = 'download-test-password';
const ARCHIVE = '2026-12-01-030000';

async function fixture (t, settings = {}) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-downloads-'));
    const cwd = process.cwd (), previousPath = process.env.PATH;
    process.chdir (dir);
    const cleanups = [];
    t.after (async () => {
        for (const cleanup of cleanups.reverse ()) await cleanup ();
        process.chdir (cwd); process.env.PATH = previousPath; await fs.rm (dir, { recursive: true, force: true });
    });
    await fs.mkdir ('bin');
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + previousPath;
    // export-tar writes "TAR:" and the pattern file to stdout; TEST_MODE changes how it ends.
    await fs.writeFile ('bin/borg', `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync('${dir}/export.json', JSON.stringify({ args, patterns: fs.readFileSync(args[args.indexOf('--patterns-from') + 1], 'utf8'), secret: process.env.BORG_PASSPHRASE }));
const mode = fs.existsSync('${dir}/mode') ? fs.readFileSync('${dir}/mode', 'utf8') : 'ok';
if (mode === 'locked') { console.error('Failed to create/acquire the lock /repo/web/lock.exclusive (timeout).'); process.exit(2); }
if (mode === 'missing') { console.error('Archive web-local-x does not exist (' + process.env.BORG_PASSPHRASE + ')'); process.exit(2); }
if (mode === 'wait') setInterval(() => {}, 1000);
else if (mode === 'huge') process.stdout.write('x'.repeat(2000));
else process.stdout.write('TAR:' + fs.readFileSync(args[args.indexOf('--patterns-from') + 1], 'utf8'));
if (mode === 'broken') { console.error('Data integrity error'); process.exit(2); }
if (mode === 'slow') setInterval(() => process.stdout.write('more'), 50);
if (mode === 'big') setTimeout(() => process.stdout.write('y'.repeat(2000)), 200);
`, { mode: 0o755 });
    const hash = await argon2.hash (password);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update ((draft, secrets) => {
        draft.credentials.push ({ id: 'key', name: 'Key' });
        secrets.set ('key', 'download-secret');
        draft.repositories.push ({ id: 'web-repo', name: 'Web array', location: '/repo/web', credential: 'key' });
        draft.sources.push ({ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'],
            restore: { directory: './restore', keepDays: 7, extractArgs: ['--sparse', '--strip-components', '1'] },
            destinations: [{ id: 'web-local', name: 'Local', repository: 'web-repo' }] });
        for (const [id, level] of [['browse', 'browse'], ['restore', 'restore'], ['other', 'restore']]) draft.users.push ({ id, passwordHash: hash, access: { web: level } });
        draft.users.push ({ id: 'admin', passwordHash: hash, admin: true });
    });
    await fs.writeFile (ARCHIVE + '.json', JSON.stringify ({ type: '-', path: 'etc/hosts', size: 5, isomtime: '2026-12-01T03:00:00' }) + '\n');
    await fs.mkdir ('data/managed', { recursive: true });
    const built = spawnSync (process.execPath, [path.resolve (__dirname, '../src/bot/tree.js'), '-c', '-m', 'data/managed/web-local-data-tree.bin', '+' + ARCHIVE + '.json'], { encoding: 'utf8' });
    assert.equal (built.status, 0, built.stderr);
    const plans = () => destinationPlans (store.snapshot ());
    await recordIndexRepository (plans ().find (plan => plan.id === 'web-local'));
    const trees = new RestoreTrees (plans);
    await trees.open ();
    cleanups.push (() => trees.close ());
    const state = await StateStore.open (path.join (dir, 'var'));
    const access = new AccessControl (store, state);
    const locks = new RepositoryLocks ();
    const restores = new RestoreQueue (state, locks, { downloads: { busyMs: 300, killGraceMs: 1000 } });
    const service = new BackupService (store, state, async () => 0);
    const config = () => ({ max_status_entries: 30, max_cache_entries: 100, stale_hours: 36, maintenance_time: '05:00', low_disk_percent: 10, client_config: {}, ...settings });
    const app = express ();
    app.use (express.json ());
    app.use ('/api', access.authenticate);
    app.use ('/api', protectMutation);
    app.use ('/api', restoreRoutes ({ access, config, restores, state, store, trees }));
    app.use ('/api', jobRoutes ({ access, restores, service, state }));
    app.use ('/api', overviewRoutes ({ access, config, locks, maintenance: new Maintenance (store, state, service, { config }), service, state, store, trees }));
    app.use ((error, _req, res, _next) => { res.status (error.name === 'ZodError' ? 400 : error.status ?? 500).json ({ error: error.status < 500 ? error.message : 'Request failed' }); });
    const server = app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    cleanups.push (async () => { await restores.stop (); await service.stop (); state.close (); server.closeAllConnections (); await new Promise (resolve => { server.close (resolve); }); });
    const url = 'http://127.0.0.1:' + server.address ().port;
    const call = (user, route, method = 'GET', body, signal) => fetch (url + route, { method, signal, headers: {
        Authorization: 'Basic ' + Buffer.from (user + ':' + password).toString ('base64'), 'Content-Type': 'application/json', 'X-Requested-With': 'borg-webgui'
    }, body: body === undefined ? undefined : JSON.stringify (body) });
    const ticket = (user, body = { archive: ARCHIVE, list: ['etc/hosts', 'srv/www/'] }, signal) => call (user, '/api/restore/web-local/tar', 'POST', body, signal);
    // A download takes two steps: the checks and a one-time link (POST), then the file (GET).
    const download = async (user, body, signal) => {
        const answer = await ticket (user, body, signal);
        if (answer.status !== 200) return answer;
        return call (user, (await answer.json ()).url, 'GET', undefined, signal);
    };
    const mode = value => fs.writeFile (path.join (dir, 'mode'), value);
    return { dir, call, download, ticket, mode, locks, state, store, service, restores };
}
const downloads = state => state.jobs ({ kinds: ['download'], limit: 100 });
async function until (check, what) {
    for (let i = 0; i < 200; i++) { if (await check ()) return; await new Promise (resolve => { setTimeout (resolve, 10); }); }
    assert.fail ('Timed out waiting for ' + what);
}

test ('a selection downloads as a tar file from borg export-tar, as a download job of the requester', { timeout: 30000 }, async t => {
    const { dir, call, download, state } = await fixture (t);
    assert.equal ((await download ('browse')).status, 403);
    const response = await download ('restore');
    assert.equal (response.status, 200);
    assert.equal (response.headers.get ('content-type'), 'application/x-tar');
    assert.equal (response.headers.get ('content-disposition'), 'attachment; filename="web-local-' + ARCHIVE + '.tar"');
    const patterns = restorePatterns (['etc/hosts', 'srv/www/']).patterns;
    assert.equal (await response.text (), 'TAR:' + patterns);
    // The same pattern file as a restore; only --strip-components of the extract arguments applies.
    const invocation = JSON.parse (await fs.readFile (path.join (dir, 'export.json'), 'utf8'));
    assert.equal (invocation.patterns, patterns);
    assert.deepEqual ([invocation.args.slice (0, 5), invocation.args.slice (-3)], [['export-tar', '--lock-wait', '1', '--strip-components', '1'], ['--', '/repo/web::web-local-' + ARCHIVE, '-']]);
    assert.equal (invocation.args.includes ('--sparse'), false);
    assert.equal (invocation.secret, 'download-secret');
    // The job ends once the response has been sent.
    await until (() => downloads (state)[0]?.state === 'done', 'the finished download');
    const [job] = downloads (state);
    assert.deepEqual ([job.state, job.requestedBy, job.target, job.sourceId, job.message, job.details],
        ['done', 'restore', 'web-local', 'web', 'Sent ' + String (4 + patterns.length) + ' B', { archive: ARCHIVE, paths: 2, firstPath: 'etc/hosts', bytes: 4 + patterns.length }]);
    // Visible like a restore: the requester and restore level, not browse.
    const visible = [];
    for (const user of ['browse', 'restore', 'other', 'admin']) visible.push ((await call (user, '/api/jobs/' + job.id)).status);
    assert.deepEqual (visible, [404, 200, 200, 200]);
    assert.deepEqual ((await (await call ('other', '/api/jobs?kind=download')).json ()).map (item => [item.destinationId, item.details.bytes]), [['web-local', job.details.bytes]]);
    const log = await (await call ('restore', '/api/jobs/' + job.id + '/log')).text ();
    assert.match (log, /"action":"download"/);
    assert.equal (log.includes ('download-secret'), false);
    const [audit] = state.auditEntries (undefined, 10).filter (entry => entry.action === 'restore.download');
    assert.deepEqual ([audit.user, audit.target, audit.detail], ['restore', 'web-local', { job: job.id, archive: ARCHIVE, paths: 2, firstPath: 'etc/hosts' }]);
    // Unknown archives, bad input.
    assert.equal ((await download ('restore', { archive: '2026-01-01-000000', list: ['etc/hosts'] })).status, 404);
    assert.equal ((await download ('restore', { archive: ARCHIVE, list: ['etc/hosts\n+pp:other'] })).status, 400);
    assert.equal ((await download ('restore', { archive: ARCHIVE, list: ['etc/hosts'], estimatedBytes: -1 })).status, 400);
});

test ('a busy repository or a Borg failure is refused before any byte; a failure later breaks the connection', { timeout: 30000 }, async t => {
    const { download, locks, mode, state } = await fixture (t);
    // A backup holds the repository for longer than a download waits.
    const release = await locks.acquire ('/repo/web', 'exclusive', 'backup Web to Local (create archive)');
    const busy = await download ('restore');
    assert.equal (busy.status, 409);
    assert.equal ((await busy.json ()).error, 'The repository is in use by backup Web to Local (create archive); request a restore instead');
    release ();
    assert.equal (downloads (state).length, 0);
    await mode ('locked');
    // The browser opens the link itself: errors there are short texts.
    const locked = await download ('restore');
    assert.equal (locked.status, 409);
    assert.match (locked.headers.get ('content-type'), /^text\/plain/);
    assert.equal (await locked.text (), 'The repository is locked by a program outside this server; request a restore instead\n');
    // Borg's words go to the job log, redacted; clients see a fixed text.
    await mode ('missing');
    const missing = await download ('restore');
    assert.deepEqual ([missing.status, await missing.text ()], [500, 'The download failed; see the job log\n']);
    const failed = downloads (state).at (-1);
    assert.deepEqual ([failed.state, failed.message], ['error', 'Borg could not export the selection; see log']);
    const failure = await fs.readFile ('log/backups/' + failed.id + '.log', 'utf8');
    assert.match (failure, /Archive web-local-x does not exist \(\[redacted\]\)/);
    assert.equal (failure.includes ('download-secret'), false);
    // Once streaming, a failure cannot change the status: the tar must not look complete.
    await mode ('broken');
    const broken = await download ('restore');
    assert.equal (broken.status, 200);
    await assert.rejects (broken.text ());
    await until (() => downloads (state).at (-1).state === 'error', 'the failed download');
    assert.equal (downloads (state).at (-1).message, 'Borg failed after ' + String (4 + restorePatterns (['etc/hosts', 'srv/www/']).patterns.length) + ' B; see log');
});

test ('downloads can be cancelled or interrupted, and are limited by download_max_bytes', { timeout: 30000 }, async t => {
    const { call, download, mode, state } = await fixture (t, { download_max_bytes: 1000 });
    // Without an estimate (unknown sizes) the limit applies to the bytes sent; a larger estimate is refused at once.
    const unestimated = await download ('restore');
    assert.equal (unestimated.status, 200);
    await unestimated.text ();
    assert.equal ((await download ('restore', { archive: ARCHIVE, list: ['etc/hosts'], estimatedBytes: 1001 })).status, 413);
    await mode ('slow');
    const selection = { archive: ARCHIVE, list: ['etc/hosts'], estimatedBytes: 1000 };
    const running = await download ('restore', selection);
    assert.equal (running.status, 200);
    const reader = running.body.getReader ();
    await reader.read ();
    const job = downloads (state).at (-1);
    assert.equal (job.state, 'running');
    // Browse may not cancel it; another restore user may.
    assert.equal ((await call ('browse', '/api/jobs/' + job.id + '/cancel', 'POST', {})).status, 404);
    assert.equal ((await call ('other', '/api/jobs/' + job.id + '/cancel', 'POST', {})).status, 200);
    await assert.rejects (async () => { for (;;) { const { done } = await reader.read (); if (done) break; } });
    await until (() => state.job (job.id).state === 'cancelled', 'the cancelled download');
    assert.equal (state.job (job.id).message, 'Cancelled');
    // The browser goes away.
    const client = new AbortController ();
    const interrupted = await download ('restore', selection, client.signal);
    await interrupted.body.getReader ().read ();
    client.abort ();
    await until (() => downloads (state).at (-1).state === 'cancelled', 'the interrupted download');
    assert.equal (downloads (state).at (-1).message, 'The download was interrupted');
    assert.equal ((await call ('restore', '/api/jobs/' + job.id + '/cancel', 'POST', {})).status, 409);
});

test ('download_max_bytes limits the bytes sent, not only the estimate; a cancel before the first byte answers the request', { timeout: 30000 }, async t => {
    const { call, download, mode, state } = await fixture (t, { download_max_bytes: 1000 });
    const selection = { archive: ARCHIVE, list: ['etc/hosts'], estimatedBytes: 10 };
    // Larger than its estimate after the first bytes: Borg is stopped and the tar left incomplete.
    await mode ('big');
    const big = await download ('restore', selection);
    assert.equal (big.status, 200);
    await assert.rejects (big.text ());
    await until (() => downloads (state).at (-1)?.state === 'error', 'the download over the limit');
    const over = downloads (state).at (-1);
    assert.equal (over.message, 'Over the download limit; request a restore');
    assert.ok (over.details.bytes <= 1000);
    // Already the first bytes are too many: refused before the tar starts.
    await mode ('huge');
    const huge = await download ('restore', selection);
    assert.equal (huge.status, 413);
    assert.equal (await huge.text (), 'Over the download limit; request a restore\n');
    assert.equal (downloads (state).at (-1).state, 'error');
    // Cancelled while Borg has not sent anything yet: the request is answered, not left open.
    await mode ('wait');
    const pending = download ('restore', selection);
    await until (() => downloads (state).at (-1)?.state === 'running', 'the waiting download');
    assert.equal ((await call ('other', '/api/jobs/' + downloads (state).at (-1).id + '/cancel', 'POST', {})).status, 200);
    const cancelled = await pending;
    assert.equal (cancelled.status, 409);
    assert.equal (await cancelled.text (), 'Cancelled\n');
    assert.equal (downloads (state).at (-1).state, 'cancelled');
});

test ('a download link works once, for the user (and session) that asked for it, for 60 seconds', { timeout: 30000 }, async t => {
    const { DownloadTickets } = require ('../dist/restore/download');
    const { call, ticket, locks, state, store } = await fixture (t);
    const answer = await ticket ('restore');
    assert.equal (answer.status, 200);
    const { url } = await answer.json ();
    assert.match (url, /^\/api\/restore\/tar\/[A-Za-z0-9_-]{43}$/);
    // No job until the browser opens the link.
    assert.equal (downloads (state).length, 0);
    const other = await call ('other', url);
    assert.deepEqual ([other.status, await other.text ()], [404, 'This download link is unknown or has expired; start the download again\n']);
    // The other user's attempt used the link up.
    assert.equal ((await call ('restore', url)).status, 404);
    const second = await (await ticket ('restore')).json ();
    const response = await call ('restore', second.url);
    assert.equal (response.status, 200);
    assert.equal (response.headers.get ('content-disposition'), 'attachment; filename="web-local-' + ARCHIVE + '.tar"');
    await response.text ();
    assert.equal ((await call ('restore', second.url)).status, 404);
    // A repository that is busy when the link is opened: a short text.
    const third = await (await ticket ('restore')).json ();
    const release = await locks.acquire ('/repo/web', 'exclusive', 'backup Web to Local (create archive)');
    const busy = await call ('restore', third.url);
    release ();
    assert.deepEqual ([busy.status, await busy.text ()], [409, 'The repository is in use by backup Web to Local (create archive); request a restore instead\n']);
    // Access is checked again when the link is opened.
    const fourth = await (await ticket ('other')).json ();
    await store.update (draft => { draft.users.find (user => user.id === 'other').access = { web: 'browse' }; });
    const denied = await call ('other', fourth.url);
    assert.deepEqual ([denied.status, await denied.text ()], [403, 'Access denied\n']);
    // Expiry and session binding.
    let now = 0;
    const tickets = new DownloadTickets (() => now);
    const issued = () => tickets.issue ({ user: 'alice', session: 'hash', destination: 'web-local', archive: ARCHIVE, list: ['etc/hosts'] });
    let token = issued ();
    assert.equal (tickets.redeem (token, 'alice', undefined), undefined);
    token = issued ();
    now += 60000;
    assert.equal (tickets.redeem (token, 'alice', 'hash'), undefined);
    token = issued ();
    now += 59999;
    assert.equal (tickets.redeem (token, 'alice', 'hash').destination, 'web-local');
});

test ('downloads can be disabled; the overview says whether they are allowed', { timeout: 30000 }, async t => {
    const { call, download } = await fixture (t, { download_max_bytes: 0 });
    assert.equal ((await download ('restore', { archive: ARCHIVE, list: ['etc/hosts'], estimatedBytes: 1 })).status, 403);
    assert.deepEqual ((await (await call ('restore', '/api/overview')).json ()).downloads, { enabled: false, maxBytes: 0 });
});

test ('old restore folders of a source are removed at the maintenance time, and nothing else', { timeout: 30000 }, async t => {
    const { dir, call, state, store } = await fixture (t);
    const service = new BackupService (store, state, createBackupExecutor (), { clock: () => new Date ('2026-12-20T04:00:05Z') });
    const maintenance = new Maintenance (store, state, service, { config: () => ({ maintenance_time: '05:00', low_disk_percent: 10 }), timezone: 'Europe/Berlin', statfs: async () => { throw Error ('none'); } });
    t.after (() => service.stop ());
    const root = path.join (dir, 'restore/web-local');
    const restore = async (handle, fields = {}, folder = true) => {
        const directory = path.join (root, ARCHIVE, 'restore-' + handle);
        if (folder) { await fs.mkdir (directory, { recursive: true }); await fs.writeFile (path.join (directory, 'file'), 'restored'); }
        const job = { id: randomUUID (), kind: 'restore', target: 'web-local', sourceId: 'web', origin: 'manual', requestedBy: 'restore', state: 'done', handle,
            queuedAt: '2026-12-01T10:00:00.000Z', finishedAt: '2026-12-01T10:05:00.000Z', message: 'finished', params: { archive: ARCHIVE, list: ['etc/'], short: 'etc/...', directory }, ...fields };
        state.putJob (job);
        return job;
    };
    const old = await restore ('aaaa0001');
    const failed = await restore ('aaaa0002', { state: 'error' });
    const gone = await restore ('aaaa0003', {}, false);
    const recent = await restore ('aaaa0004', { finishedAt: '2026-12-15T10:00:00.000Z' });
    const active = await restore ('aaaa0005', { state: 'running', finishedAt: undefined });
    const otherSource = await restore ('aaaa0006', { sourceId: 'mail' });
    // A symlink where a restore folder was: never followed.
    const outside = path.join (dir, 'outside');
    await fs.mkdir (outside);
    await fs.writeFile (path.join (outside, 'keep'), 'keep');
    const linked = await restore ('aaaa0007', {}, false);
    await fs.symlink (outside, linked.params.directory);
    // Something else in the restore directory.
    await fs.writeFile (path.join (root, 'notes.txt'), 'keep');
    maintenance.tick (new Date ('2026-12-20T04:00:05Z'));
    await service.idle ();
    const [cleanup] = state.jobs ({ kinds: ['cleanup'], limit: 10 });
    assert.deepEqual ([cleanup.state, cleanup.target, cleanup.sourceId, cleanup.origin, cleanup.message], ['done', 'web', 'web', 'scheduled', 'Old restore folders removed']);
    assert.deepEqual (cleanup.details, { removed: [old.params.directory, failed.params.directory], missing: 1 });
    for (const job of [old, failed, gone]) await assert.rejects (fs.access (job.params.directory));
    for (const job of [recent, active, otherSource]) await fs.access (path.join (job.params.directory, 'file'));
    await fs.access (path.join (outside, 'keep'));
    await fs.access (path.join (root, 'notes.txt'));
    assert.deepEqual ([old, failed, gone, linked, recent, active].map (job => state.job (job.id).details?.cleanedAt !== undefined), [true, true, true, true, false, false]);
    const [audit] = state.auditEntries (undefined, 10).filter (entry => entry.action === 'restore.cleanup');
    assert.deepEqual ([audit.user, audit.target, audit.detail], ['system', 'web', { job: cleanup.id, removed: 2, folders: [old.params.directory, failed.params.directory], missing: 1 }]);
    const log = await fs.readFile ('log/backups/' + cleanup.id + '.log', 'utf8');
    assert.match (log, /Skipped, not a plain directory below .*: .*restore-aaaa0007\n/);
    // Restore users of the source see the cleanup; browse users do not.
    const seen = [];
    for (const user of ['browse', 'restore', 'admin']) seen.push ((await call (user, '/api/jobs/' + cleanup.id)).status);
    assert.deepEqual (seen, [404, 200, 200]);
    assert.deepEqual ((await (await call ('restore', '/api/jobs?kind=cleanup')).json ()).map (item => [item.id, item.sourceId, item.destinationId]), [[cleanup.id, 'web', undefined]]);
    // The next day there is nothing left to remove: no job.
    maintenance.tick (new Date ('2026-12-21T04:00:05Z'));
    await service.idle ();
    assert.equal (state.jobs ({ kinds: ['cleanup'], limit: 10 }).length, 1);
    // Without keepDays there is no cleanup.
    await store.update (draft => { draft.sources[0].restore.keepDays = 0; });
    assert.throws (() => service.enqueue ('web', 'cleanup'), /keeps restore folders/);
    // A failed cleanup needs an administrator's attention.
    state.putJob ({ ...cleanup, id: randomUUID (), state: 'error', message: 'Some restore folders could not be removed; see log', queuedAt: '2026-12-21T04:00:05.000Z' });
    const attention = (await (await call ('admin', '/api/overview')).json ()).attention.filter (item => item.target.sourceId === 'web' && !item.target.destinationId);
    assert.deepEqual (attention.map (item => [item.kind, item.message, item.actions]), [['failed', 'Source Web: the last cleanup of restore folders failed', ['log']]]);
});
