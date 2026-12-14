// Repository maintenance: scheduled checks and compaction, sizes, free space, key export and attention items.
process.env.TZ = 'UTC';
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { randomUUID } = require ('node:crypto');
const express = require ('express');
const argon2 = require ('argon2');
const { ManagementStore } = require ('../dist/config/management-store');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { StateStore } = require ('../dist/state/state-store');
const { Maintenance, checkDue } = require ('../dist/backup/maintenance');
const { createBackupExecutor } = require ('../dist/backup/backup-engine');
const { AccessControl, protectMutation } = require ('../dist/auth/access-control');
const { RepositoryLocks } = require ('../dist/backup/repository-lock');
const { RestoreQueue } = require ('../dist/restore/restore');
const { RestoreTrees } = require ('../dist/restore/trees');
const { destinationPlans } = require ('../dist/config/destinations');
const { managementRouter } = require ('../dist/http/management-api');
const { overviewRoutes } = require ('../dist/http/overview');
const { jobRoutes } = require ('../dist/http/jobs');

const password = 'maintenance-test-password';
const settings = { max_status_entries: 30, max_cache_entries: 100, stale_hours: 36, maintenance_time: '05:00', low_disk_percent: 10, lock_wait_seconds: 600, client_config: {} };

/** A store with three repositories, a state database and a service whose executor records the plans and returns `codes[kind]`. */
async function sandbox (t, { codes = {}, gate } = {}) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-maintenance-'));
    const cwd = process.cwd ();
    process.chdir (dir);
    const cleanups = [];
    t.after (async () => {
        for (const cleanup of cleanups.reverse ()) await cleanup ();
        process.chdir (cwd); await fs.rm (dir, { recursive: true, force: true });
    });
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    const hash = await argon2.hash (password);
    await store.update ((draft, secrets) => {
        draft.credentials.push ({ id: 'key', name: 'Key' });
        secrets.set ('key', 'maintenance-secret');
        draft.repositories.push (
            { id: 'weekly', name: 'Weekly', location: '/repo/weekly', credential: 'key', maintenance: { checkEveryDays: 7, verifyData: true, compact: 'weekly' } },
            { id: 'plain', name: 'Plain', location: '/repo/plain' },
            { id: 'remote', name: 'Remote', location: 'ssh://backup@host/./remote', maintenance: { checkEveryDays: 1 } });
        draft.sources.push ({ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'], destinations: [{ id: 'web-local', name: 'Local', repository: 'plain' }] });
        draft.users.push ({ id: 'admin', admin: true, passwordHash: hash }, { id: 'operator', passwordHash: hash, access: { '*': 'operate' } });
    });
    const state = await StateStore.open (path.join (dir, 'var'));
    const plans = [];
    let now = new Date ('2026-12-06T03:59:00Z');
    const clock = () => now;
    const service = new BackupService (store, state, async (plan, _run, signal) => {
        plans.push (plan);
        if (gate && plan.kind === 'backup') await Promise.race ([gate, new Promise (resolve => { signal.addEventListener ('abort', resolve); })]);
        return codes[plan.kind] ?? 0;
    }, { clock });
    const spaces = { '/repo/weekly': { bavail: 5, blocks: 100, bsize: 4096 }, '/repo/plain': { bavail: 50, blocks: 100, bsize: 4096 } };
    const statfs = async location => {
        if (!spaces[location]) throw Object.assign (Error ('missing'), { code: 'ENOENT' });
        return spaces[location];
    };
    const maintenance = new Maintenance (store, state, service, { config: () => settings, clock, timezone: 'Europe/Berlin', statfs });
    cleanups.push (async () => { await maintenance.stop (); await service.stop (); state.close (); });
    return { dir, store, state, service, maintenance, plans, spaces, setNow: value => { now = new Date (value); } };
}
/** An HTTP app with the admin, jobs and overview routes of a sandbox. */
async function serve (t, { store, state, service, maintenance }) {
    const access = new AccessControl (store, state);
    const locks = new RepositoryLocks ();
    const trees = new RestoreTrees (() => destinationPlans (store.snapshot ()));
    const restores = new RestoreQueue (state, locks);
    const app = express ();
    app.use (express.json ());
    app.use ('/api', access.authenticate);
    app.use ('/api', protectMutation);
    app.use ('/api/admin', managementRouter ({ store, service, access, state, onChanged: async () => {} }));
    app.use ('/api', overviewRoutes ({ access, config: () => settings, locks, maintenance, service, state, store, trees, clock: () => new Date ('2026-12-20T12:00:00Z') }));
    app.use ('/api', jobRoutes ({ access, restores, service, state }));
    app.use ((error, _req, res, _next) => { res.status (error.name === 'ZodError' ? 400 : error.status ?? 500).json ({ error: error.message }); });
    const server = app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    t.after (async () => { await restores.stop (); server.closeAllConnections (); await new Promise (resolve => { server.close (resolve); }); });
    const url = 'http://127.0.0.1:' + server.address ().port;
    return (user, route, method = 'GET', body) => fetch (url + route, { method, headers: {
        Authorization: 'Basic ' + Buffer.from (user + ':' + password).toString ('base64'), 'Content-Type': 'application/json', 'X-Requested-With': 'borg-webgui'
    }, body: body === undefined ? undefined : JSON.stringify (body) });
}
const kinds = plans => plans.map (plan => plan.kind + ':' + (plan.repository ?? plan.destination).id);

test ('checks run at the maintenance time when due, by calendar day; weekly compaction only on Sundays', async t => {
    const { state, service, maintenance, plans, setNow } = await sandbox (t);
    // Sunday, December 6th, 04:59 in Berlin: not yet.
    maintenance.tick (new Date ('2026-12-06T03:59:00Z'));
    await service.idle ();
    assert.deepEqual (plans, []);
    // 05:00 Berlin: both checked repositories are due (never checked); the weekly one is compacted, too.
    setNow ('2026-12-06T04:00:05Z');
    maintenance.tick ();
    maintenance.tick (new Date ('2026-12-06T04:00:15Z'));
    await service.idle ();
    assert.deepEqual (kinds (plans).sort (), ['check:remote', 'check:weekly', 'compact:weekly']);
    assert.equal (plans.find (plan => plan.kind === 'check' && plan.repository.id === 'weekly').verifyData, true);
    assert.equal (plans.find (plan => plan.kind === 'check' && plan.repository.id === 'remote').verifyData, false);
    // The passphrase reaches the executor, not the job.
    assert.equal (plans.find (plan => plan.repository.id === 'weekly').repository.credential.passphrase, 'maintenance-secret');
    const checks = state.jobs ({ kinds: ['check', 'compact'], limit: 10 });
    assert.ok (checks.every (job => job.origin === 'scheduled' && job.state === 'done'));
    assert.deepEqual (checks.filter (job => job.kind === 'check').map (job => job.details).sort ((a, b) => Number (a.verifyData) - Number (b.verifyData)), [{ verifyData: false }, { verifyData: true }]);
    const status = state.repositoryStatus ('weekly', '/repo/weekly');
    assert.equal (status.lastCheckResult, 'ok');
    assert.equal (status.lastCheckQueuedAt, '2026-12-06T04:00:05.000Z');
    // Monday: only the daily one; no compaction.
    plans.length = 0;
    setNow ('2026-12-07T04:00:05Z');
    maintenance.tick ();
    await service.idle ();
    assert.deepEqual (kinds (plans), ['check:remote']);
    // A slot missed while the server was stopped is not caught up later that day.
    plans.length = 0;
    maintenance.tick (new Date ('2026-12-08T09:00:00Z'));
    await service.idle ();
    assert.deepEqual (plans, []);
    // Seven calendar days after the last check, at the maintenance time.
    for (const day of ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12']) maintenance.tick (new Date (day + 'T04:00:05Z'));
    await service.idle ();
    assert.equal (kinds (plans).includes ('check:weekly'), false);
    plans.length = 0;
    maintenance.tick (new Date ('2026-12-13T04:00:05Z'));
    await service.idle ();
    assert.deepEqual (kinds (plans).sort (), ['check:remote', 'check:weekly', 'compact:weekly']);
});

test ('a check that found problems or failed is recorded as failed; checks run beside backups', async t => {
    let release;
    const gate = new Promise (resolve => { release = resolve; });
    const { state, service, plans } = await sandbox (t, { codes: { check: 1 }, gate });
    // A backup of the same server holds the backup lane: the check does not wait for it.
    const backup = service.enqueue ('web-local');
    const check = service.enqueue ('plain', 'check', { requestedBy: 'admin', verifyData: true });
    assert.equal (check.repositoryId, 'plain');
    assert.deepEqual (check.details, { verifyData: true });
    assert.throws (() => service.enqueue ('plain', 'check'), /already being checked/);
    assert.equal (service.repositoryBusy ('plain'), true);
    // A second backup queues behind the first; the queued message names it.
    for (let i = 0; i < 50 && state.job (check.id).state !== 'error'; i++) await new Promise (resolve => { setTimeout (resolve, 10); });
    const finished = state.job (check.id);
    assert.deepEqual ([finished.state, finished.message, finished.exitCode], ['error', 'Repository check found problems; see log', 1]);
    assert.equal (state.job (backup.id).state, 'running');
    assert.deepEqual (state.repositoryStatus ('plain', '/repo/plain'), { lastCheckAt: finished.finishedAt, lastCheckQueuedAt: finished.queuedAt, lastCheckStartedAt: finished.startedAt,
        lastCheckResult: 'failed', lastCheckJob: check.id });
    // Status belongs to the location: another repository at a new location starts without it.
    assert.deepEqual (state.repositoryStatus ('plain', '/repo/elsewhere'), {});
    release ();
    await service.idle ();
    assert.deepEqual (kinds (plans), ['backup:web-local', 'check:plain']);
    assert.equal (service.repositoryBusy ('plain'), false);
});

test ('free space of local repositories, overdue and failed checks, and unexported keys need attention', async t => {
    const { store, state, maintenance, setNow } = await sandbox (t);
    setNow ('2026-12-01T12:00:00Z');
    maintenance.tick ();
    await maintenance.refreshSpace ();
    assert.deepEqual (maintenance.space ('/repo/weekly'), { freeBytes: 5 * 4096, totalBytes: 100 * 4096, at: '2026-12-01T12:00:00.000Z' });
    assert.equal (maintenance.space ('ssh://backup@host/./remote'), undefined);
    const repository = id => store.snapshot ().repositories.find (item => item.id === id);
    // Checks were enabled on December 1st and never ran: overdue after 7 + 1 days (weekly), 1 + 1 days (remote).
    const health = (id, at) => maintenance.health (repository (id), new Date (at));
    assert.deepEqual (Object.entries (health ('weekly', '2026-12-09T11:00:00Z')).filter (([, value]) => value === true).map (([key]) => key), ['lowDisk', 'keyNotExported']);
    assert.equal (health ('weekly', '2026-12-09T12:00:01Z').checkOverdue, true);
    assert.equal (health ('remote', '2026-12-03T12:00:01Z').checkOverdue, true);
    assert.equal (health ('plain', '2027-12-01T12:00:00Z').checkOverdue, false);
    // A running check is not overdue; a failed one needs attention until a check passes.
    state.putJob ({ id: randomUUID (), kind: 'check', target: 'remote', origin: 'manual', state: 'running', queuedAt: '2026-12-03T12:00:00.000Z', message: 'Running',
        stages: [{ name: 'check', startedAt: '2026-12-03T12:00:00.000Z' }] });
    assert.equal (health ('remote', '2026-12-03T12:00:01Z').checkOverdue, false);
    state.updateRepositoryStatus ('weekly', '/repo/weekly', status => { Object.assign (status, { lastCheckAt: '2026-12-08T06:00:00.000Z', lastCheckResult: 'failed' }); });
    assert.deepEqual ([health ('weekly', '2026-12-09T12:00:01Z').checkFailed, health ('weekly', '2026-12-09T12:00:01Z').checkOverdue], [true, false]);
    // Disabling checks forgets since when they were enabled.
    await store.update (draft => { draft.repositories.find (item => item.id === 'remote').maintenance.checkEveryDays = 0; });
    maintenance.tick ();
    assert.equal (state.repositoryStatus ('remote', 'ssh://backup@host/./remote').checkingSince, undefined);
    // Calendar days in the maintenance timezone decide whether a check is due.
    assert.equal (checkDue (repository ('weekly'), { lastCheckQueuedAt: '2026-12-06T04:00:00Z' }, new Date ('2026-12-13T04:00:00Z'), 'Europe/Berlin'), true);
    assert.equal (checkDue (repository ('weekly'), { lastCheckQueuedAt: '2026-12-06T23:30:00Z' }, new Date ('2026-12-13T04:00:00Z'), 'Europe/Berlin'), false);
});

test ('administrators run checks, export keys and see repository health in the overview', { timeout: 30000 }, async t => {
    const context = await sandbox (t);
    const { dir, state, service, maintenance, store, setNow } = context;
    const call = await serve (t, context);
    await fs.mkdir (path.join (dir, 'bin'));
    const previousPath = process.env.PATH;
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + previousPath;
    t.after (() => { process.env.PATH = previousPath; });
    await fs.writeFile (path.join (dir, 'bin/borg'), `#!/bin/sh
if [ "$3" = "--" ] && [ "$4" = "/repo/weekly" ]; then printf 'BORG_KEY 1234\\nsecret-key-material\\n'; exit 0; fi
echo "Keymanagement not available for unencrypted repositories ($BORG_PASSPHRASE)." >&2; exit 2
`, { mode: 0o755 });
    // Running a check is for administrators; its job is theirs, too.
    assert.equal ((await call ('operator', '/api/admin/repositories/weekly/check', 'POST', {})).status, 403);
    const started = await call ('admin', '/api/admin/repositories/weekly/check', 'POST', { verifyData: false });
    assert.equal (started.status, 202);
    const job = await started.json ();
    assert.deepEqual ([job.kind, job.repositoryId, job.details, job.canOperate], ['check', 'weekly', { verifyData: false }, true]);
    await service.idle ();
    assert.equal ((await call ('operator', '/api/jobs/' + job.id)).status, 404);
    assert.deepEqual ((await (await call ('admin', '/api/jobs?kind=check&repository=weekly')).json ()).map (item => item.id), [job.id]);
    assert.equal ((await call ('admin', '/api/admin/repositories/missing/check', 'POST', {})).status, 404);
    assert.equal ((await call ('admin', '/api/admin/repositories/weekly/check', 'POST', { verifyData: 'yes' })).status, 400);
    // While a check is active, the repository's location and credential stay.
    state.putJob ({ id: randomUUID (), kind: 'check', target: 'plain', origin: 'manual', state: 'running', queuedAt: '2026-12-20T11:00:00.000Z', message: 'Running' });
    const plain = (await (await call ('admin', '/api/admin/config')).json ()).repositories.find (item => item.id === 'plain');
    assert.equal ((await call ('admin', '/api/admin/repositories/plain', 'PUT', { revision: plain.revision, repository: { ...plain, location: '/repo/moved' } })).status, 409);
    // The key export is a download and records when it happened.
    assert.equal ((await call ('operator', '/api/admin/repositories/weekly/key-export', 'POST', {})).status, 403);
    const exported = await call ('admin', '/api/admin/repositories/weekly/key-export', 'POST', {});
    assert.equal (exported.status, 200);
    assert.equal (exported.headers.get ('content-disposition'), 'attachment; filename="weekly.key"');
    assert.equal (await exported.text (), 'BORG_KEY 1234\nsecret-key-material\n');
    const keyExportedAt = store.snapshot ().repositories.find (item => item.id === 'weekly').keyExportedAt;
    assert.ok (Date.now () - Date.parse (keyExportedAt) < 60000);
    const failed = await call ('admin', '/api/admin/repositories/plain/key-export', 'POST', {});
    assert.equal (failed.status, 409);
    assert.equal ((await failed.json ()).error, 'Borg cannot export the key: Keymanagement not available for unencrypted repositories ().');
    const audit = (await (await call ('admin', '/api/admin/audit')).json ()).filter (entry => entry.action !== 'session.failed');
    assert.deepEqual (audit.map (entry => [entry.action, entry.target, entry.detail.exported ?? entry.detail.verifyData]),
        [['check.run', 'weekly', false], ['repository.key-export', 'weekly', true], ['repository.key-export', 'plain', false]]);
    // A new location is another repository: its key was not exported.
    const weekly = (await (await call ('admin', '/api/admin/config')).json ()).repositories.find (item => item.id === 'weekly');
    const moved = await (await call ('admin', '/api/admin/repositories/weekly', 'PUT', { revision: weekly.revision, repository: { ...weekly, location: '/repo/weekly2' } })).json ();
    assert.equal (moved.repository.keyExportedAt, null);
    await store.update (draft => { const item = draft.repositories.find (entry => entry.id === 'weekly'); item.location = '/repo/weekly'; item.keyExportedAt = null; });

    // The overview: health per repository and attention items for administrators only.
    state.updateRepositoryStatus ('weekly', '/repo/weekly', status => { Object.assign (status, { sizeBytes: 123456, sizeAt: '2026-12-19T03:10:00.000Z' }); });
    setNow ('2026-12-20T12:00:00Z');
    await maintenance.refreshSpace ();
    const overview = await (await call ('admin', '/api/overview')).json ();
    const repository = overview.repositories.find (item => item.id === 'weekly');
    assert.deepEqual ([repository.sizeBytes, repository.freeBytes, repository.totalBytes, repository.lastCheckResult, repository.lastCheckJob],
        [123456, 5 * 4096, 100 * 4096, 'ok', job.id]);
    assert.equal (overview.repositories.find (item => item.id === 'remote').freeBytes, null);
    // Checked on December 6th, every 7 days: overdue on the 20th.
    assert.deepEqual (overview.attention.map (item => [item.kind, item.target.repositoryId, item.actions]), [
        ['check-overdue', 'weekly', ['check']], ['low-disk', 'weekly', []], ['key-not-exported', 'weekly', ['key-export']]]);
    assert.equal (overview.attention[0].detail, 'Checked every 7 days; last check ' + repository.lastCheckAt);
    assert.equal (overview.attention[1].message, 'Repository Weekly: 5% disk space free');
    assert.equal (overview.attention[1].detail, '20.5 kB of 409.6 kB free');
    assert.deepEqual ((await (await call ('operator', '/api/overview')).json ()).attention, []);
    // A failed check comes first, with its log.
    state.updateRepositoryStatus ('weekly', '/repo/weekly', status => { Object.assign (status, { lastCheckResult: 'failed' }); });
    const failing = (await (await call ('admin', '/api/overview')).json ()).attention[0];
    assert.deepEqual ([failing.level, failing.kind, failing.target, failing.actions], ['error', 'check-failed', { repositoryId: 'weekly', jobId: job.id }, ['check', 'log']]);
});

test ('the engine runs borg check and compact under an exclusive lock and records the repository size of a create', async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-maintenance-engine-'));
    const cwd = process.cwd (), previousPath = process.env.PATH;
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); process.env.PATH = previousPath; await fs.rm (dir, { recursive: true, force: true }); });
    await fs.mkdir ('bin');
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + previousPath;
    await fs.writeFile ('bin/borg', `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync('commands.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'create') console.log(JSON.stringify({repository:{id:'c'.repeat(64)},archive:{stats:{nfiles:1}},cache:{stats:{unique_csize:4242}}}));
process.exitCode = Number(process.env['TEST_' + process.argv[2].toUpperCase() + '_EXIT'] || 0);
`, { mode: 0o755 });
    const { planOf } = require ('./v2');
    const locks = new RepositoryLocks ();
    const execute = createBackupExecutor (undefined, { locks, lockWaitSeconds: () => 7 });
    const repository = { id: 'repo', name: 'Repository', location: path.join (dir, 'repo'), compact: false };
    const stages = [];
    // A restore holds the repository: the check waits for it.
    const release = await locks.acquire (repository.location, 'shared', 'restore');
    const reports = [];
    const checking = execute ({ kind: 'check', repository, verifyData: true }, { id: randomUUID () }, new AbortController ().signal,
        { stage: report => { stages.push (report); }, report: update => { reports.push (update); } });
    for (let i = 0; i < 100 && !reports.length; i++) await new Promise (resolve => { setTimeout (resolve, 10); });
    assert.equal (reports[0]?.state, 'waiting');
    assert.equal (reports[0].message, 'Waiting for the repository; in use by restore');
    release ();
    assert.equal (await checking, 0);
    process.env.TEST_COMPACT_EXIT = '2';
    assert.equal (await execute ({ kind: 'compact', repository }, { id: randomUUID () }, new AbortController ().signal, { stage: report => { stages.push (report); } }), 2);
    delete process.env.TEST_COMPACT_EXIT;
    const sizes = [];
    const plan = planOf ({ id: 'web', name: 'Web', mode: 'local', repository: repository.location, sources: ['/srv'], index: false });
    assert.equal (await execute ({ kind: 'backup', destination: plan }, { id: randomUUID (), archive: 'web-2026-12-01-030000' }, new AbortController ().signal,
        { recordSize: bytes => { sizes.push (bytes); } }), 0);
    assert.deepEqual (sizes, [4242]);
    const commands = (await fs.readFile ('commands.jsonl', 'utf8')).trim ().split ('\n').map (line => JSON.parse (line));
    assert.deepEqual (commands.slice (0, 2), [['check', '--info', '--show-rc', '--lock-wait', '7', '--verify-data', '--', repository.location], ['compact', '--lock-wait', '7', '--', repository.location]]);
    assert.deepEqual (stages.filter (report => report.finished).map (report => [report.name, report.exitCode]), [['check', 0], ['compact', 2]]);
});
