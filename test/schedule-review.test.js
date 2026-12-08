// Regressions from the review of scheduling, maintenance, notifications and persistence.
process.env.TZ = 'UTC';
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { ManagementStore } = require ('../dist/config/management-store');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { StateStore } = require ('../dist/state/state-store');
const { scheduleSchema } = require ('../dist/config/management-schema');
const { destinationHealth } = require ('../dist/monitoring/health');
const { destinationPlan } = require ('../dist/config/destinations');

const DAY = 86400000;
const destination = (id, extra) => ({ id, name: id, repository: 'repo', enabled: true, schedule: { timezone: 'UTC', times: ['03:00'] }, ...extra });
/** A store with sources (version 2 shape) and an open state database. */
async function sandbox (t, sources = [{ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'], destinations: [destination ('web')] }]) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-schedule-'));
    const cwd = process.cwd ();
    process.chdir (dir);
    // Services stop before the database closes.
    const cleanups = [];
    t.after (async () => {
        for (const cleanup of cleanups.reverse ()) await cleanup ();
        process.chdir (cwd); await fs.rm (dir, { recursive: true, force: true });
    });
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update (draft => {
        draft.repositories.push ({ id: 'repo', name: 'Repository', location: '/backup/repo' }, { id: 'other', name: 'Other', location: '/backup/other' });
        draft.sources.push (...sources);
    });
    const state = await StateStore.open (path.join (dir, 'var'));
    cleanups.push (() => { state.close (); });
    return { dir, store, state, defer: cleanup => { cleanups.push (cleanup); } };
}
const jobsOf = (state, target) => state.jobs ({ kinds: ['backup', 'index'], targets: [target], limit: 500 });

test ('time zones the scheduler cannot use are rejected; a destination that fails anyway does not stop the others', async t => {
    // Intl accepts an offset with a minus sign (U+2212); Temporal does not.
    assert.equal (scheduleSchema.safeParse ({ timezone: '−01:00' }).success, false);
    assert.equal (scheduleSchema.safeParse ({ timezone: '-01:00' }).success, true);
    const { store, state, defer } = await sandbox (t, [{ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'], destinations: [destination ('bad'), destination ('good', { repository: 'other' })] }]);
    // A document written before the stricter check.
    const snapshot = store.snapshot.bind (store);
    t.mock.method (store, 'snapshot', () => {
        const document = snapshot ();
        document.sources[0].destinations[0].schedule.timezone = '−01:00';
        return document;
    });
    const logged = [];
    t.mock.method (console, 'error', (...args) => { logged.push (args.join (' ')); });
    const service = new BackupService (store, state, async () => 0);
    defer (() => service.stop ());
    service.tick (new Date ('2026-12-04T02:59:50Z'));
    service.tick (new Date ('2026-12-04T03:00:05Z'));
    service.tick (new Date ('2026-12-04T03:00:15Z'));
    assert.deepEqual (jobsOf (state, 'good').map (job => job.slot), ['2026-12-04T03:00:00.000Z']);
    assert.deepEqual (service.nextRuns (new Date ('2026-12-04T10:00:00Z')), { bad: null, good: '2026-12-05T03:00:00.000Z' });
    // Logged once, not every tick.
    assert.equal (logged.filter (line => line.startsWith ('Scheduler: destination bad:')).length, 1);
});

test ('after the clock went back, later downtime is detected again', async t => {
    const { store, state, defer } = await sandbox (t);
    const service = new BackupService (store, state, async () => 0);
    defer (() => service.stop ());
    t.mock.method (console, 'log', () => {});
    service.tick (new Date ('2026-12-10T10:00:00Z'));
    // The clock is set back six days, then the server is down for two days.
    service.tick (new Date ('2026-12-04T10:00:00Z'));
    assert.equal (state.meta ('scheduler_checked_until'), '2026-12-04T10:00:00.000Z');
    service.tick (new Date ('2026-12-06T10:00:00Z'));
    assert.deepEqual (jobsOf (state, 'web').map (job => [job.slot, job.state]), [['2026-12-05T03:00:00.000Z', 'skipped'], ['2026-12-06T03:00:00.000Z', 'skipped']]);
});

test ('slots of an earlier schedule are never reported as missed under a new one', async t => {
    const { store, state, defer } = await sandbox (t);
    const service = new BackupService (store, state, async () => 0);
    defer (() => service.stop ());
    service.tick (new Date ('2026-12-04T10:00:00Z'));
    service.tick (new Date ('2026-12-04T10:00:10Z'));
    // During a pause of the scheduler (a suspended machine), the schedule moves to 11:00.
    await store.update (draft => { draft.sources[0].destinations[0].schedule.times = ['11:00']; });
    service.tick (new Date ('2026-12-04T12:00:00Z'));
    assert.deepEqual (jobsOf (state, 'web'), []);
    // From then on, missed slots of the new schedule are reported.
    service.tick (new Date ('2026-12-06T12:00:00Z'));
    assert.deepEqual (jobsOf (state, 'web').map (job => job.slot), ['2026-12-05T11:00:00.000Z', '2026-12-06T11:00:00.000Z']);
});

test ('an external destination without a restore index has no next run and is never stale', async t => {
    const { store, state, defer } = await sandbox (t, [{ id: 'legacy', name: 'Legacy', origin: { type: 'external' }, paths: [],
        destinations: [{ id: 'legacy', name: 'Legacy', repository: 'repo', enabled: true, index: false }] }]);
    const service = new BackupService (store, state, async () => 0);
    defer (() => service.stop ());
    service.tick (new Date ('2026-11-01T00:00:00Z'));
    service.tick (new Date ('2026-12-04T10:00:00Z'));
    assert.deepEqual (service.nextRuns (new Date ('2026-12-04T10:00:00Z')), { legacy: null });
    assert.equal (destinationHealth (destinationPlan (store.snapshot (), 'legacy'), state, new Date ('2026-12-04T10:00:00Z'), 36).stale, false);
    assert.deepEqual (jobsOf (state, 'legacy'), []);
});

const delay = ms => new Promise (resolve => { setTimeout (resolve, ms); });
async function until (predicate, what) {
    for (const deadline = Date.now () + 10000; Date.now () < deadline; await delay (5)) if (await predicate ()) return;
    throw Error ('Timed out waiting for ' + what);
}

test ('jobs ended by a server shutdown are interrupted, not cancelled', async t => {
    const { store, state, defer } = await sandbox (t, [{ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'], destinations: [destination ('web'), destination ('mail', { repository: 'other' })] }]);
    const service = new BackupService (store, state, (_plan, _run, signal) => new Promise (resolve => { signal.addEventListener ('abort', () => { resolve (2); }); }));
    const running = service.enqueue ('web');
    const queued = service.enqueue ('mail');
    await until (() => state.job (running.id).state === 'running', 'the running backup');
    await service.stop ();
    const message = 'Server stopped before this run finished; inspect the repository before retrying';
    assert.deepEqual ([running, queued].map (job => [state.job (job.id).state, state.job (job.id).message]), [['interrupted', message], ['interrupted', message]]);
    assert.equal (destinationHealth (destinationPlan (store.snapshot (), 'web'), state, new Date (), 36).failed?.id, running.id);
});

test ('a single early progress sample reaches the job row even when Borg stalls afterwards', async t => {
    const { store, state, defer } = await sandbox (t);
    let release;
    const stalled = new Promise (resolve => { release = resolve; });
    const service = new BackupService (store, state, async (_plan, _run, _signal, context) => {
        context.progress ({ files: 3, originalBytes: 30, compressedBytes: 20, deduplicatedBytes: 10, path: '/srv/a', updatedAt: new Date ().toISOString () });
        await stalled;
        return 0;
    }, { progressSaveMs: 50 });
    defer (async () => { release (); await service.stop (); });
    const job = service.enqueue ('web');
    await until (() => state.job (job.id).progress !== undefined, 'the saved progress');
    assert.equal (state.job (job.id).progress.files, 3);
});

const { Maintenance, checkDue } = require ('../dist/backup/maintenance');
/** Maintenance for a sandbox, its repository `repo` checked every `days` days; the maintenance time is 05:00 UTC. */
function maintenanceOf (store, state, service, extra = {}) {
    return new Maintenance (store, state, service, { config: () => ({ maintenance_time: '05:00', low_disk_percent: 10 }), timezone: 'UTC', statfs: async () => { throw Error ('none'); }, ...extra });
}
const checked = async (store, days = 1) => { await store.update (draft => { draft.repositories[0].maintenance.checkEveryDays = days; }); };

test ('a check and its repository result are saved together, or neither', async t => {
    const { store, state, defer } = await sandbox (t);
    const { DatabaseSync } = require ('node:sqlite');
    const service = new BackupService (store, state, async () => 0);
    defer (() => service.stop ());
    // Writing the repository status fails.
    const db = new DatabaseSync (path.join (process.cwd (), 'var/state.db'));
    t.after (() => db.close ());
    db.exec (`CREATE TRIGGER fail_status BEFORE INSERT ON repository_status BEGIN SELECT RAISE (ABORT, 'disk full'); END`);
    t.mock.method (console, 'error', () => {});
    const job = service.enqueue ('repo', 'check');
    await service.idle ();
    assert.notEqual (state.job (job.id).state, 'done');
    assert.equal (state.repositoryStatus ('repo', '/backup/repo').lastCheckJob, undefined);
    db.exec ('DROP TRIGGER fail_status');
    const second = service.enqueue ('other', 'check');
    await service.idle ();
    assert.deepEqual ([state.job (second.id).state, state.repositoryStatus ('other', '/backup/other').lastCheckJob], ['done', second.id]);
});

test ('a check that timed out or was interrupted leaves the repository not ok until a check passes', async t => {
    const { store, state, defer } = await sandbox (t);
    let mode = 'hang';
    const service = new BackupService (store, state, async (_plan, _run, signal, context) => {
        context.started ();
        context.stage ({ name: 'check', at: new Date ().toISOString () });
        if (mode === 'pass') return 0;
        await new Promise (resolve => { signal.addEventListener ('abort', resolve); });
        return 2;
    // Checks have a fixed limit of 10080 minutes: 50 ms here.
    }, { minuteMs: 0.005 });
    const maintenance = maintenanceOf (store, state, service);
    const timedOut = service.enqueue ('repo', 'check');
    await service.idle ();
    assert.match (state.job (timedOut.id).message, /^Timed out/);
    let health = maintenance.health (store.snapshot ().repositories[0]);
    assert.deepEqual ([health.status.lastCheckResult, health.checkFailed], ['incomplete', true]);
    mode = 'pass';
    service.enqueue ('repo', 'check');
    await service.idle ();
    health = maintenance.health (store.snapshot ().repositories[0]);
    assert.deepEqual ([health.status.lastCheckResult, health.checkFailed], ['ok', false]);
    // A shutdown during a check.
    mode = 'hang';
    const stopped = service.enqueue ('repo', 'check');
    for (let i = 0; i < 200 && state.job (stopped.id).state !== 'running'; i++) await delay (5);
    await service.stop ();
    assert.equal (state.repositoryStatus ('repo', '/backup/repo').lastCheckResult, 'incomplete');
    // A crash during a check: the job becomes interrupted at the next start, and maintenance records it.
    await checked (store, 0);
    state.putJob ({ ...state.job (stopped.id), id: 'crashed', state: 'running', queuedAt: new Date (Date.now () + 1000).toISOString (), finishedAt: undefined });
    state.updateRepositoryStatus ('repo', '/backup/repo', status => { status.lastCheckResult = 'ok'; });
    state.close ();
    const reopened = await StateStore.open (path.join (process.cwd (), 'var'));
    defer (() => { reopened.close (); });
    maintenanceOf (store, reopened, new BackupService (store, reopened, async () => 0)).tick (new Date ('2026-12-04T10:00:00Z'));
    assert.deepEqual ([reopened.repositoryStatus ('repo', '/backup/repo').lastCheckResult, reopened.repositoryStatus ('repo', '/backup/repo').lastCheckJob], ['incomplete', 'crashed']);
});

test ('each maintenance action claims its slot with its job, so a failed insert is tried again in the same slot', async t => {
    const { store, state, defer } = await sandbox (t);
    await checked (store);
    const service = new BackupService (store, state, async () => 0);
    defer (() => service.stop ());
    const maintenance = maintenanceOf (store, state, service);
    const enqueue = service.enqueue.bind (service);
    let failures = 1;
    t.mock.method (service, 'enqueue', (...args) => {
        if (failures-- > 0) throw Error ('database is locked');
        return enqueue (...args);
    });
    t.mock.method (console, 'error', () => {});
    maintenance.tick (new Date ('2026-12-04T05:00:05Z'));
    assert.equal (state.jobs ({ kinds: ['check'], limit: 10 }).length, 0);
    maintenance.tick (new Date ('2026-12-04T05:00:15Z'));
    maintenance.tick (new Date ('2026-12-04T05:00:25Z'));
    await service.idle ();
    const checks = state.jobs ({ kinds: ['check'], limit: 10 });
    assert.deepEqual (checks.map (job => [job.target, job.slot]), [['repo', '2026-12-04T05:00:00.000Z']]);
    assert.equal (state.slotOutcome ('check:repo', '2026-12-04T05:00:00.000Z'), 'queued');
});

test ('a queued or waiting check keeps an overdue check overdue; its cadence counts from when Borg check started', async t => {
    const { store, state, defer } = await sandbox (t);
    await checked (store, 7);
    let release;
    const gate = new Promise (resolve => { release = resolve; });
    let started;
    const running = new Promise (resolve => { started = resolve; });
    const service = new BackupService (store, state, async (_plan, _run, _signal, context) => {
        await gate;
        context.stage ({ name: 'check', at: '2026-12-10T08:00:00.000Z' });
        started ();
        await new Promise (resolve => { setTimeout (resolve, 50); });
        return 0;
    });
    defer (async () => { release (); await service.stop (); });
    const maintenance = maintenanceOf (store, state, service);
    state.updateRepositoryStatus ('repo', '/backup/repo', status => { Object.assign (status, { lastCheckAt: '2026-11-01T06:00:00.000Z', lastCheckResult: 'ok' }); });
    const repository = () => store.snapshot ().repositories[0];
    const job = service.enqueue ('repo', 'check', { now: new Date ('2026-12-01T05:00:00Z') });
    assert.equal (maintenance.health (repository (), new Date ('2026-12-10T08:00:00Z')).checkOverdue, true);
    release ();
    await running;
    assert.equal (maintenance.health (repository (), new Date ('2026-12-10T08:00:00Z')).checkOverdue, false);
    await service.idle ();
    // Queued December 1st, but Borg check started December 10th: the next check is due December 17th.
    const status = state.repositoryStatus ('repo', '/backup/repo');
    assert.deepEqual ([status.lastCheckJob, status.lastCheckStartedAt], [job.id, '2026-12-10T08:00:00.000Z']);
    assert.equal (checkDue (repository (), status, new Date ('2026-12-16T05:00:00Z'), 'UTC'), false);
    assert.equal (checkDue (repository (), status, new Date ('2026-12-17T05:00:00Z'), 'UTC'), true);
});

test ('a failed free-space reading keeps the last one, so low disk space is not solved by an unknown value', async t => {
    const { store, state } = await sandbox (t);
    let answer = async () => ({ bavail: 5, blocks: 100, bsize: 4096 });
    const maintenance = maintenanceOf (store, state, new BackupService (store, state, async () => 0), { statfs: location => answer (location) });
    const repository = () => store.snapshot ().repositories[0];
    await maintenance.refreshSpace ();
    assert.equal (maintenance.health (repository ()).lowDisk, true);
    answer = async () => { throw Object.assign (Error ('not mounted'), { code: 'ENOENT' }); };
    await maintenance.refreshSpace ();
    const space = maintenance.space ('/backup/repo');
    assert.deepEqual ([space.freeBytes, space.outdated, maintenance.health (repository ()).lowDisk], [5 * 4096, true, true]);
    answer = async () => ({ bavail: 50, blocks: 100, bsize: 4096 });
    await maintenance.refreshSpace ();
    assert.deepEqual ([maintenance.space ('/backup/repo').outdated, maintenance.health (repository ()).lowDisk], [undefined, false]);
});

test ('a stalled free-space reading neither delays the other locations nor stop (), and is not asked again while it hangs', async t => {
    const { store, state } = await sandbox (t);
    const calls = [];
    const statfs = location => {
        calls.push (location);
        // The first repository's mount hangs.
        return location === '/backup/repo' ? new Promise (() => {}) : Promise.resolve ({ bavail: 50, blocks: 100, bsize: 4096 });
    };
    const maintenance = maintenanceOf (store, state, new BackupService (store, state, async () => 0), { statfs, statfsTimeoutMs: 50 });
    const started = Date.now ();
    await maintenance.refreshSpace ();
    assert.ok (Date.now () - started < 1000);
    assert.equal (maintenance.space ('/backup/other').freeBytes, 50 * 4096);
    assert.equal (maintenance.space ('/backup/repo'), undefined);
    await maintenance.refreshSpace ();
    assert.deepEqual (calls.sort (), ['/backup/other', '/backup/other', '/backup/repo']);
    void maintenance.refreshSpace ();
    const stopping = Date.now ();
    await maintenance.stop ();
    assert.ok (Date.now () - stopping < 40);
});

const { lastFailure } = require ('../dist/monitoring/health');
let sequence = 0;
/** A finished job of `target`, queued at `queuedAt`. */
const finished = (target, fields) => ({ id: 'job-' + String (++sequence), kind: 'backup', target, origin: 'manual', state: 'done', message: 'done',
    queuedAt: '2026-11-01T03:00:00.000Z', finishedAt: '2026-11-01T04:00:00.000Z', ...fields });

test ('a destination moved to another repository does not inherit the old repository\'s runs', async t => {
    const { store, state, defer } = await sandbox (t);
    const service = new BackupService (store, state, async () => 0);
    defer (() => service.stop ());
    service.tick (new Date ('2026-11-01T00:00:00Z'));
    state.putJob (finished ('web', { details: { repository: 'repo' }, statistics: { files: 500 } }));
    const plan = () => destinationPlan (store.snapshot (), 'web');
    const health = at => destinationHealth (plan (), state, new Date (at), 36);
    assert.equal (health ('2026-11-01T10:00:00Z').success.finishedAt, '2026-11-01T04:00:00.000Z');
    // Moved on December 4th: no success into the new repository yet, and stale counts from the move.
    await store.update (draft => { draft.sources[0].destinations[0].repository = 'other'; });
    service.tick (new Date ('2026-12-04T10:00:00Z'));
    let moved = health ('2026-12-04T12:00:00Z');
    assert.deepEqual ([moved.success, moved.latest?.kind === 'backup' ? moved.latest.state : undefined, moved.stale], [undefined, 'skipped', false]);
    assert.equal (health ('2026-12-06T12:00:00Z').stale, true);
    assert.equal (state.lastFileCount ('web', 'other'), undefined);
    assert.equal (state.lastFileCount ('web', 'repo'), 500);
    // Rows from before repositories were recorded still count.
    state.putJob (finished ('web', { queuedAt: '2026-12-05T03:00:00.000Z', finishedAt: '2026-12-05T04:00:00.000Z' }));
    moved = health ('2026-12-05T12:00:00Z');
    assert.equal (moved.success.finishedAt, '2026-12-05T04:00:00.000Z');
    // New runs record their repository.
    const run = service.enqueue ('web');
    await service.idle ();
    assert.equal (state.job (run.id).details.repository, 'other');
});

test ('cancellations by a user never end a failure, however many follow it', async t => {
    const { store, state } = await sandbox (t);
    state.putJob (finished ('web', { state: 'error', message: 'Backup operation failed; see log' }));
    for (let i = 0; i < 60; i++) state.putJob (finished ('web', { state: 'cancelled', message: 'Cancelled', queuedAt: '2026-11-02T03:' + String (i).padStart (2, '0') + ':00.000Z' }));
    assert.equal (destinationHealth (destinationPlan (store.snapshot (), 'web'), state, new Date ('2026-11-03T00:00:00Z'), 36).failed?.state, 'error');
    // A timeout is a failure, too.
    state.putJob (finished ('web', { state: 'cancelled', message: 'Timed out after 720 minutes', queuedAt: '2026-11-02T05:00:00.000Z' }));
    assert.equal (destinationHealth (destinationPlan (store.snapshot (), 'web'), state, new Date ('2026-11-03T00:00:00Z'), 36).failed?.message, 'Timed out after 720 minutes');
    // Compactions and cleanups alike.
    state.putJob (finished ('repo', { kind: 'compact', state: 'error', message: 'Compaction failed; see log' }));
    state.putJob (finished ('repo', { kind: 'compact', state: 'cancelled', message: 'Cancelled', queuedAt: '2026-11-02T03:00:00.000Z' }));
    assert.equal (lastFailure (state, 'repo', ['compact'])?.message, 'Compaction failed; see log');
    state.putJob (finished ('web', { kind: 'cleanup', state: 'error', message: 'Some restore folders could not be removed; see log' }));
    state.putJob (finished ('web', { kind: 'cleanup', state: 'cancelled', message: 'Cancelled', queuedAt: '2026-11-02T03:00:00.000Z' }));
    assert.equal (lastFailure (state, 'web', ['cleanup'])?.state, 'error');
});

test ('pruning goes by when jobs finished and keeps the outcomes health is computed from', async t => {
    const { store, state, defer } = await sandbox (t);
    const service = new BackupService (store, state, async () => 0, { historyDays: () => 30 });
    defer (() => service.stop ());
    const success = finished ('web', { queuedAt: '2026-09-01T03:00:00.000Z', finishedAt: '2026-09-01T04:00:00.000Z' });
    const failure = finished ('web', { state: 'error', queuedAt: '2026-09-02T03:00:00.000Z', finishedAt: '2026-09-02T04:00:00.000Z' });
    const cancelled = finished ('web', { state: 'cancelled', message: 'Cancelled', queuedAt: '2026-09-03T03:00:00.000Z', finishedAt: '2026-09-03T04:00:00.000Z' });
    const older = finished ('web', { queuedAt: '2026-08-01T03:00:00.000Z', finishedAt: '2026-08-01T04:00:00.000Z' });
    // Queued long ago, but finished within the history.
    const long = finished ('mail-check', { kind: 'check', target: 'other', queuedAt: '2026-10-01T03:00:00.000Z', finishedAt: '2026-11-20T03:00:00.000Z' });
    const check = finished ('repo', { kind: 'check', state: 'error', queuedAt: '2026-08-01T05:00:00.000Z', finishedAt: '2026-08-01T06:00:00.000Z' });
    const oldCheck = finished ('repo', { kind: 'check', queuedAt: '2026-07-01T05:00:00.000Z', finishedAt: '2026-07-01T06:00:00.000Z' });
    for (const job of [success, failure, cancelled, older, long, check, oldCheck]) state.putJob (job);
    // Slot records outlive the history: at least 60 days.
    state.claimSlot ('web', '2026-10-20T03:00:00.000Z', 'queued', success.id);
    state.claimSlot ('web', '2026-09-20T03:00:00.000Z', 'queued', success.id);
    service.tick (new Date ('2026-12-04T10:00:00Z'));
    const left = new Set (state.jobs ({ kinds: ['backup', 'check'], limit: 100 }).map (job => job.id));
    // Newest job (cancelled), newest decisive (failure), newest success; the older success and check go.
    assert.deepEqual ([success, failure, cancelled, older, long, check, oldCheck].map (job => left.has (job.id)), [true, true, true, false, true, true, true]);
    assert.deepEqual ([state.slotOutcome ('web', '2026-10-20T03:00:00.000Z'), state.slotOutcome ('web', '2026-09-20T03:00:00.000Z')], ['queued', undefined]);
});

test ('with job_history_days 1 and keepDays 3, a restore stays until the cleanup removed its folder', async t => {
    const { store, state, defer, dir } = await sandbox (t);
    await store.update (draft => { draft.sources[0].restore.keepDays = 3; });
    const { createBackupExecutor } = require ('../dist/backup/backup-engine');
    let now = new Date ('2026-12-01T10:00:00Z');
    const service = new BackupService (store, state, createBackupExecutor (), { historyDays: () => 1, clock: () => now });
    defer (() => service.stop ());
    const maintenance = maintenanceOf (store, state, service, { clock: () => now });
    const directory = path.join (dir, 'restore/web/2026-11-30-030000/alice-abcd0001');
    await fs.mkdir (directory, { recursive: true });
    state.putJob ({ id: 'restored', kind: 'restore', target: 'web', sourceId: 'web', origin: 'manual', requestedBy: 'alice', state: 'done', handle: 'abcd0001',
        queuedAt: '2026-12-01T09:00:00.000Z', finishedAt: '2026-12-01T09:05:00.000Z', message: 'done',
        params: { archive: '2026-11-30-030000', list: ['etc/'], short: 'etc/...', directory } });
    for (const day of ['2026-12-02', '2026-12-03', '2026-12-04']) {
        now = new Date (day + 'T05:00:05Z');
        service.tick (now);
        maintenance.tick (now);
        await service.idle ();
        assert.ok (state.job ('restored'), 'the restore is kept on ' + day);
    }
    await fs.access (directory);
    now = new Date ('2026-12-05T05:00:05Z');
    maintenance.tick (now);
    await service.idle ();
    await assert.rejects (fs.access (directory));
    assert.ok (state.job ('restored').details.cleanedAt);
    now = new Date ('2026-12-05T07:00:00Z');
    service.tick (now);
    assert.equal (state.job ('restored'), undefined);
});

test ('running downloads count in the running-jobs gauge', async t => {
    const express = require ('express');
    const argon2 = require ('argon2');
    const { AccessControl } = require ('../dist/auth/access-control');
    const { metricsRoutes } = require ('../dist/http/metrics');
    const { store, state } = await sandbox (t);
    const passwordHash = await argon2.hash ('metrics-test-password');
    await store.update (draft => { draft.settings.metrics.enabled = true; draft.users.push ({ id: 'admin', admin: true, passwordHash }); });
    state.putJob ({ id: 'download', kind: 'download', target: 'web', sourceId: 'web', origin: 'manual', requestedBy: 'admin', state: 'running', queuedAt: new Date ().toISOString (), message: 'Sending' });
    const maintenance = maintenanceOf (store, state, new BackupService (store, state, async () => 0));
    const app = express ();
    app.use (metricsRoutes ({ access: new AccessControl (store, state), config: () => ({ stale_hours: 36 }), maintenance, state, store }));
    const server = app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    t.after (() => new Promise (resolve => { server.closeAllConnections (); server.close (resolve); }));
    const text = await (await fetch ('http://127.0.0.1:' + server.address ().port + '/metrics', { headers: { Authorization: 'Basic ' + Buffer.from ('admin:metrics-test-password').toString ('base64') } })).text ();
    assert.match (text, /^borg_webgui_jobs_running 1$/m);
});
