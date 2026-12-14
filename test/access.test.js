// Every route under the access levels none < browse < restore < operate, plus admin; and the overview.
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
const { StateStore } = require ('../dist/state/state-store');
const { AccessControl, protectMutation } = require ('../dist/auth/access-control');
const { RepositoryLocks } = require ('../dist/backup/repository-lock');
const { RestoreQueue } = require ('../dist/restore/restore');
const { RestoreTrees } = require ('../dist/restore/trees');
const { destinationPlans } = require ('../dist/config/destinations');
const { recordIndexRepository } = require ('../dist/backup/backup-index');
const { managementRouter } = require ('../dist/http/management-api');
const { statusRoutes } = require ('../dist/http/status');
const { overviewRoutes } = require ('../dist/http/overview');
const { Maintenance } = require ('../dist/backup/maintenance');
const { browseRoutes } = require ('../dist/http/browse');
const { restoreRoutes } = require ('../dist/http/restore');
const { jobRoutes } = require ('../dist/http/jobs');
const { logRoutes } = require ('../dist/http/logs');
const { eventRoutes } = require ('../dist/http/events');
const { EventBus } = require ('../dist/state/events');

const password = 'access-matrix-password';
const LEVELS = ['none', 'browse', 'restore', 'operate', 'admin'];
const NOW = new Date ('2026-12-04T10:00:00Z');

async function fixture (t) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-access-matrix-'));
    const cwd = process.cwd ();
    process.chdir (dir);
    // Closed in reverse order before the directory is removed.
    const cleanups = [];
    t.after (async () => {
        for (const cleanup of cleanups.reverse ()) await cleanup ();
        process.chdir (cwd); await fs.rm (dir, { recursive: true, force: true });
    });
    const hash = await argon2.hash (password);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    const schedule = { timezone: 'UTC', times: ['03:00'] };
    await store.update ((draft, secrets) => {
        draft.credentials.push ({ id: 'key', name: 'Key' });
        secrets.set ('key', 'matrix-repository-secret');
        draft.repositories.push ({ id: 'web-repo', name: 'Web array', location: '/repo/web', credential: 'key' },
            { id: 'mail-repo', name: 'Mail array', location: '/repo/mail' }, { id: 'legacy-repo', name: 'Legacy', location: '/repo/legacy' });
        draft.sources.push (
            { id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'], restore: { directory: './restore' },
                destinations: [{ id: 'web-local', name: 'Local', repository: 'web-repo', enabled: true, schedule }] },
            { id: 'mail', name: 'Mail', origin: { type: 'local' }, paths: ['/var/mail'], destinations: [{ id: 'mail-local', name: 'Local', repository: 'mail-repo', schedule }] },
            { id: 'legacy', name: 'Legacy', origin: { type: 'external' }, destinations: [{ id: 'legacy', name: 'Legacy', repository: 'legacy-repo', schedule }] });
        for (const level of LEVELS) draft.users.push ({ id: level, enabled: true, admin: level === 'admin', passwordHash: hash, access: ['none', 'admin'].includes (level) ? {} : { web: level } });
    });
    // A real restore index for web-local.
    await fs.writeFile ('2026-12-01-030000.json', JSON.stringify ({ type: '-', path: 'etc/hosts', size: 5, isomtime: '2026-12-01T03:00:00' }) + '\n');
    await fs.mkdir ('data/managed', { recursive: true });
    const built = spawnSync (process.execPath, [path.resolve (__dirname, '../src/bot/tree.js'), '-c', '-m', 'data/managed/web-local-data-tree.bin', '+2026-12-01-030000.json'], { encoding: 'utf8' });
    assert.equal (built.status, 0, built.stderr);
    const plans = () => destinationPlans (store.snapshot ());
    await recordIndexRepository (plans ().find (plan => plan.id === 'web-local'));
    const trees = new RestoreTrees (plans);
    await trees.open ();
    cleanups.push (() => trees.close ());
    const state = await StateStore.open (path.join (dir, 'var'));
    const events = new EventBus ();
    state.onJob (job => { events.emit ({ type: 'job', job }); });
    const access = new AccessControl (store, state, { events });
    const locks = new RepositoryLocks ();
    // Backups run until they are cancelled.
    const service = new BackupService (store, state, async (_plan, _run, signal) => {
        await new Promise (resolve => { signal.addEventListener ('abort', resolve, { once: true }); });
        return 2;
    }, { clock: () => NOW, events });
    const restores = new RestoreQueue (state, locks, { runner: async job => ({ lines: 1, target: job.params.directory }) });
    const config = () => ({ max_status_entries: 30, max_cache_entries: 100, stale_hours: 36, maintenance_time: '05:00', low_disk_percent: 10, client_config: {} });
    const app = express ();
    app.use (express.json ());
    app.use (logRoutes ({ access, state }));
    app.use ('/api', access.authenticate);
    app.use ('/api', protectMutation);
    app.use ('/api/admin', managementRouter ({ store, service, access, state, onChanged: () => trees.sync () }));
    app.use ('/api', statusRoutes ({ access, config, service, state, store, trees }));
    app.use ('/api', overviewRoutes ({ access, config, locks, maintenance: new Maintenance (store, state, service, { config }), service, state, store, trees, clock: () => NOW }));
    app.use ('/api', browseRoutes ({ access, config, trees }));
    app.use ('/api', restoreRoutes ({ access, config, restores, state, store, trees }));
    app.use ('/api', jobRoutes ({ access, restores, service, state }));
    app.use ('/api', eventRoutes ({ access, events, service, state, store, heartbeatMs: 1000, logPollMs: 10 }));
    app.use ((error, _req, res, _next) => { res.status (error.name === 'ZodError' ? 400 : error.status ?? 500).json ({ error: error.message }); });
    const server = app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    cleanups.push (async () => { await service.stop (); await restores.stop (); state.close (); server.closeAllConnections (); await new Promise (resolve => { server.close (resolve); }); });
    const url = 'http://127.0.0.1:' + server.address ().port;
    const call = (user, route, method = 'GET', body) => fetch (url + route, { method, headers: {
        Authorization: 'Basic ' + Buffer.from (user + ':' + password).toString ('base64'), 'Content-Type': 'application/json', 'X-Requested-With': 'borg-webgui'
    }, body: body === undefined ? undefined : JSON.stringify (body) });
    return { call, dir, restores, service, state, store, trees };
}
const job = fields => ({ id: randomUUID (), kind: 'backup', target: 'web-local', sourceId: 'web', sourceName: 'Web', destinationName: 'Local', origin: 'scheduled',
    state: 'done', queuedAt: '2026-12-03T03:00:00.000Z', startedAt: '2026-12-03T03:00:01.000Z', finishedAt: '2026-12-03T03:10:00.000Z', message: 'Backup operation finished', ...fields });
/** Status per level, in the order none, browse, restore, operate, admin. */
async function statuses (call, route, method, body) {
    const result = [];
    for (const level of LEVELS) result.push ((await call (level, typeof route === 'function' ? route (level) : route, method, body)).status);
    return result;
}

test ('every route checks the access level of the source', { timeout: 60000 }, async t => {
    const { call, restores, service, state } = await fixture (t);
    assert.deepEqual (await statuses (call, '/api/archives/web-local'), [403, 200, 200, 200, 200]);
    assert.deepEqual (await statuses (call, '/api/data/web-local/'), [403, 200, 200, 200, 200]);
    assert.deepEqual (await statuses (call, '/api/data/web-local/etc?archive=1'), [403, 200, 200, 200, 200]);
    // A source without access is indistinguishable from one without an index.
    assert.deepEqual (await statuses (call, '/api/archives/mail-local'), [403, 403, 403, 403, 404]);
    const restore = { archive: '2026-12-01-030000', list: ['etc/hosts'] };
    assert.deepEqual (await statuses (call, '/api/restore/web-local', 'POST', restore), [403, 403, 200, 200, 200]);
    await restores.idle ();
    assert.deepEqual (await statuses (call, '/api/restore/mail-local', 'POST', restore), [403, 403, 403, 403, 404]);
    // Downloads need restore, too: only then is a download link issued.
    assert.deepEqual (await statuses (call, '/api/restore/web-local/tar', 'POST', restore), [403, 403, 200, 200, 200]);
    for (const level of LEVELS.slice (2)) {
        const { url } = await (await call (level, '/api/restore/web-local/tar', 'POST', restore)).json ();
        // The repository does not exist, so Borg fails before sending anything.
        assert.equal ((await call (level, url)).status, 500);
    }
    // Running and cancelling backups needs operate.
    assert.deepEqual (await statuses (call, '/api/destinations/web-local/run', 'POST', {}), [403, 403, 403, 202, 409]);
    const running = state.activeJobs (['backup'])[0];
    assert.deepEqual (await statuses (call, '/api/jobs/' + running.id + '/cancel', 'POST', {}), [404, 403, 403, 200, 409]);
    await service.idle ();
    assert.deepEqual (await statuses (call, '/api/destinations/mail-local/run', 'POST', {}), [403, 403, 403, 403, 202]);
    await (await call ('admin', '/api/jobs/' + state.activeJobs (['backup'])[0].id + '/cancel', 'POST', {})).json ();
    await service.idle ();
    assert.deepEqual (await statuses (call, '/api/destinations/unknown/run', 'POST', {}), [403, 403, 403, 403, 404]);

    // A finished backup of web: its record from browse on, its log from operate on.
    const backup = job ({});
    state.putJob (backup);
    await fs.mkdir ('log/backups', { recursive: true });
    await fs.writeFile ('log/backups/' + backup.id + '.log', 'backup log\n');
    assert.deepEqual (await statuses (call, '/api/jobs/' + backup.id), [404, 200, 200, 200, 200]);
    assert.deepEqual (await statuses (call, '/api/jobs/' + backup.id + '/log'), [404, 403, 403, 200, 200]);
    assert.deepEqual (await statuses (call, '/api/jobs/' + backup.id + '/log/stream'), [404, 403, 403, 200, 200]);
    assert.deepEqual (await statuses (call, '/api/jobs/' + backup.id + '/cancel', 'POST', {}), [404, 403, 403, 409, 409]);
    const canOperate = [];
    for (const level of LEVELS) canOperate.push ((await (await call (level, '/api/jobs/' + backup.id)).json ()).canOperate);
    assert.deepEqual (canOperate, [undefined, false, false, true, true]);
    // Restores: the requester, restore and above; their logs as well.
    const [restored] = state.jobs ({ kinds: ['restore'], limit: 10, targets: null }).filter (item => item.requestedBy === 'restore');
    assert.deepEqual (await statuses (call, '/api/jobs/' + restored.id), [404, 404, 200, 200, 200]);
    await fs.writeFile ('log/' + restored.handle + '.log', 'restore log\n');
    assert.deepEqual (await statuses (call, '/log/' + restored.handle + '.log'), [403, 403, 200, 200, 200]);
    assert.deepEqual (await statuses (call, '/api/jobs/' + restored.id + '/log'), [404, 404, 200, 200, 200]);
    // Initializations belong to administrators.
    const initialization = job ({ kind: 'initialize', target: 'web-repo', sourceId: undefined, sourceName: undefined, destinationName: undefined });
    state.putJob (initialization);
    assert.deepEqual (await statuses (call, '/api/jobs/' + initialization.id), [404, 404, 404, 404, 200]);
    // Job lists only contain what the user may see.
    const listed = [];
    for (const level of LEVELS) listed.push ((await (await call (level, '/api/jobs')).json ()).map (item => item.kind).sort ().join (','));
    // Restore and above see every restore and download of web; nobody but administrators sees mail's backup or the initialization.
    assert.deepEqual (listed, ['', 'backup,backup', 'backup,backup,download,download,download,restore,restore,restore', 'backup,backup,download,download,download,restore,restore,restore',
        'backup,backup,backup,download,download,download,initialize,restore,restore,restore']);
    const filtered = await (await call ('admin', '/api/jobs?kind=restore&destination=web-local')).json ();
    assert.deepEqual (filtered.map (item => item.destinationId), ['web-local', 'web-local', 'web-local']);
    // The status and the overview.
    const status = [];
    for (const level of LEVELS) status.push (Object.keys ((await (await call (level, '/api/status')).json ()).backups).join (','));
    assert.deepEqual (status, ['', 'web-local', 'web-local', 'web-local', 'web-local']);
    const overview = [];
    for (const level of LEVELS) {
        const body = await (await call (level, '/api/overview')).json ();
        overview.push ([body.sources.map (source => source.id + ':' + source.access).join (','), 'repositories' in body]);
    }
    assert.deepEqual (overview, [['', false], ['web:browse', false], ['web:restore', false], ['web:operate', false], ['web:operate,mail:operate,legacy:operate', true]]);
    // Administration.
    assert.deepEqual (await statuses (call, '/api/admin/config'), [403, 403, 403, 403, 200]);
    assert.deepEqual (await statuses (call, '/api/admin/audit'), [403, 403, 403, 403, 200]);
    // The repository does not exist, so Borg cannot export its key.
    assert.deepEqual (await statuses (call, '/api/admin/repositories/web-repo/key-export', 'POST', {}), [403, 403, 403, 403, 409]);
    // No response contains the passphrase.
    for (const route of ['/api/admin/config', '/api/overview', '/api/jobs', '/api/status']) {
        assert.equal ((await (await call ('admin', route)).text ()).includes ('matrix-repository-secret'), false, route);
    }
    // Repository checks and their jobs belong to administrators.
    assert.deepEqual (await statuses (call, '/api/admin/repositories/web-repo/check', 'POST', {}), [403, 403, 403, 403, 202]);
    const check = state.activeJobs (['check'])[0];
    assert.deepEqual (await statuses (call, '/api/jobs/' + check.id), [404, 404, 404, 404, 200]);
    assert.deepEqual (await statuses (call, '/api/jobs/' + check.id + '/cancel', 'POST', {}), [404, 404, 404, 404, 200]);
});

test ('the overview shows each destination\'s state, 30 days, what needs attention and the latest restores', { timeout: 60000 }, async t => {
    const { call, state, store } = await fixture (t);
    state.observeDestination ('web-local', 'schedule', 'web-repo', new Date ('2026-11-01T00:00:00Z'));
    const success = job ({ queuedAt: '2026-12-02T03:00:00.000Z', finishedAt: '2026-12-02T03:10:00.000Z', statistics: { originalBytes: 1000, files: 3 } });
    const failure = job ({ queuedAt: '2026-12-03T03:00:00.000Z', state: 'error', message: 'Backup operation failed; see log', exitCode: 2 });
    const missed = job ({ queuedAt: '2026-12-04T03:00:00.000Z', state: 'skipped', message: 'Missed: the server was not running at 03:00 (UTC)', startedAt: undefined });
    for (const item of [success, failure, missed]) state.putJob (item);
    state.putJob ({ ...job ({ kind: 'restore', queuedAt: '2026-12-04T08:00:00.000Z', requestedBy: 'restore', handle: 'abcd0001', message: 'finished restoring 1 entries into /r' }),
        params: { archive: '2026-12-01-030000', list: ['etc/hosts', 'etc/passwd'], short: 'etc/hosts...', directory: '/r' } });
    const overview = await (await call ('admin', '/api/overview')).json ();
    assert.deepEqual (overview.user, { id: 'admin', admin: true });
    assert.equal (overview.serverTimezone, 'UTC');
    const web = overview.sources.find (source => source.id === 'web');
    assert.deepEqual (web.origin, { type: 'local' });
    const [destination] = web.destinations;
    assert.deepEqual ([destination.id, destination.kind, destination.enabled, destination.repository], ['web-local', 'backup', true, { id: 'web-repo', name: 'Web array', location: '/repo/web' }]);
    assert.equal (destination.schedule.summary, 'daily 03:00 (UTC)');
    assert.equal (destination.nextRun, '2026-12-05T03:00:00.000Z');
    assert.deepEqual ([destination.lastJob.id, destination.lastJob.state], [missed.id, 'skipped']);
    assert.equal (destination.lastSuccessAt, success.finishedAt);
    assert.equal (destination.lastArchiveBytes, 1000);
    assert.equal (destination.archives, 1);
    assert.equal (destination.canRun, true);
    assert.equal (destination.days.length, 30);
    assert.deepEqual (destination.days.slice (-4), [{ date: '2026-12-01', status: 'none' }, { date: '2026-12-02', status: 'ok' }, { date: '2026-12-03', status: 'failed' }, { date: '2026-12-04', status: 'missed' }]);
    assert.equal (destination.days[0].date, '2026-11-05');
    assert.equal (overview.sources.find (source => source.id === 'legacy').destinations[0].kind, 'index');
    assert.equal (overview.sources.find (source => source.id === 'mail').destinations[0].archives, null);
    // Failed last run, missed slot, and no success for more than stale_hours; disabled destinations are never stale.
    // Administrators also see that the encrypted repository's key was never exported.
    assert.deepEqual (overview.attention.map (item => [item.level, item.kind, item.target.destinationId ?? item.target.repositoryId, item.actions]), [
        ['error', 'failed', 'web-local', ['run', 'log']], ['warning', 'missed', 'web-local', ['run']], ['warning', 'stale', 'web-local', ['run']],
        ['warning', 'key-not-exported', 'web-repo', ['key-export']]]);
    assert.equal (overview.attention[0].message, 'Web → Local: the last run failed');
    assert.equal (overview.attention[0].detail, 'Backup operation failed; see log');
    assert.equal (overview.attention[0].target.jobId, failure.id);
    assert.equal (overview.attention[2].detail, 'Last success ' + success.finishedAt);
    assert.deepEqual (overview.restores.map (item => [item.restore.handle, item.restore.paths, item.canOperate]), [['abcd0001', 2, true]]);
    const repository = overview.repositories.find (item => item.id === 'web-repo');
    assert.deepEqual ([repository.credential, repository.hasPassphrase, repository.borgId, repository.destinations, repository.lock], ['key', true, null, [{ id: 'web-local', sourceId: 'web' }], { holders: [], waiting: [] }]);
    // Browse users see the same state, but may act on nothing.
    const browse = await (await call ('browse', '/api/overview')).json ();
    assert.deepEqual (browse.attention.map (item => item.actions), [[], [], []]);
    assert.equal (browse.sources[0].destinations[0].canRun, false);
    assert.deepEqual (browse.restores, []);
    // A success after the failure clears both.
    state.putJob (job ({ queuedAt: '2026-12-04T09:00:00.000Z', finishedAt: '2026-12-04T09:30:00.000Z' }));
    const later = await (await call ('operate', '/api/overview')).json ();
    assert.deepEqual (later.attention, []);
    assert.deepEqual ((await (await call ('admin', '/api/overview')).json ()).attention.map (item => item.kind), ['key-not-exported']);
    assert.equal (later.sources[0].destinations[0].days.at (-1).status, 'ok');
    // Disabling it ends the stale check.
    await store.update (draft => { draft.sources[0].destinations[0].enabled = false; });
    assert.equal ((await (await call ('admin', '/api/overview')).json ()).sources[0].destinations[0].nextRun, null);
});
