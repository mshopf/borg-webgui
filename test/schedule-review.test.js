// Regressions from the review of scheduling, maintenance, notifications and persistence.
process.env.TZ = 'UTC';
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { ManagementStore } = require ('../dist/management-store');
const { BackupService } = require ('../dist/backup-runtime');
const { StateStore } = require ('../dist/state-store');
const { scheduleSchema } = require ('../dist/management-schema');
const { destinationHealth } = require ('../dist/health');
const { destinationPlan } = require ('../dist/destinations');

const DAY = 86400000;
const destination = (id, extra) => ({ id, name: id, repository: 'repo', enabled: true, schedule: { timezone: 'UTC', times: ['03:00'] }, ...extra });
/** A store with sources (version 2 shape) and an open state database. */
async function sandbox (t, sources = [{ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'], destinations: [destination ('web')] }]) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-schedule-'));
    const cwd = process.cwd ();
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); await fs.rm (dir, { recursive: true, force: true }); });
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update (draft => {
        draft.repositories.push ({ id: 'repo', name: 'Repository', location: '/backup/repo' }, { id: 'other', name: 'Other', location: '/backup/other' });
        draft.sources.push (...sources);
    });
    const state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => state.close ());
    return { dir, store, state };
}
const jobsOf = (state, target) => state.jobs ({ kinds: ['backup', 'index'], targets: [target], limit: 500 });

test ('time zones the scheduler cannot use are rejected; a destination that fails anyway does not stop the others', async t => {
    // Intl accepts an offset with a minus sign (U+2212); Temporal does not.
    assert.equal (scheduleSchema.safeParse ({ timezone: '−01:00' }).success, false);
    assert.equal (scheduleSchema.safeParse ({ timezone: '-01:00' }).success, true);
    const { store, state } = await sandbox (t, [{ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'], destinations: [destination ('bad'), destination ('good', { repository: 'other' })] }]);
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
    t.after (() => service.stop ());
    service.tick (new Date ('2026-12-04T02:59:50Z'));
    service.tick (new Date ('2026-12-04T03:00:05Z'));
    service.tick (new Date ('2026-12-04T03:00:15Z'));
    assert.deepEqual (jobsOf (state, 'good').map (job => job.slot), ['2026-12-04T03:00:00.000Z']);
    assert.deepEqual (service.nextRuns (new Date ('2026-12-04T10:00:00Z')), { bad: null, good: '2026-12-05T03:00:00.000Z' });
    // Logged once, not every tick.
    assert.equal (logged.filter (line => line.startsWith ('Scheduler: destination bad:')).length, 1);
});

test ('after the clock went back, later downtime is detected again', async t => {
    const { store, state } = await sandbox (t);
    const service = new BackupService (store, state, async () => 0);
    t.after (() => service.stop ());
    t.mock.method (console, 'log', () => {});
    service.tick (new Date ('2026-12-10T10:00:00Z'));
    // The clock is set back six days, then the server is down for two days.
    service.tick (new Date ('2026-12-04T10:00:00Z'));
    assert.equal (state.meta ('scheduler_checked_until'), '2026-12-04T10:00:00.000Z');
    service.tick (new Date ('2026-12-06T10:00:00Z'));
    assert.deepEqual (jobsOf (state, 'web').map (job => [job.slot, job.state]), [['2026-12-05T03:00:00.000Z', 'skipped'], ['2026-12-06T03:00:00.000Z', 'skipped']]);
});

test ('slots of an earlier schedule are never reported as missed under a new one', async t => {
    const { store, state } = await sandbox (t);
    const service = new BackupService (store, state, async () => 0);
    t.after (() => service.stop ());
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
    const { store, state } = await sandbox (t, [{ id: 'legacy', name: 'Legacy', origin: { type: 'external' }, paths: [],
        destinations: [{ id: 'legacy', name: 'Legacy', repository: 'repo', enabled: true, index: false }] }]);
    const service = new BackupService (store, state, async () => 0);
    t.after (() => service.stop ());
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
    const { store, state } = await sandbox (t, [{ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'], destinations: [destination ('web'), destination ('mail', { repository: 'other' })] }]);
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
    const { store, state } = await sandbox (t);
    let release;
    const stalled = new Promise (resolve => { release = resolve; });
    const service = new BackupService (store, state, async (_plan, _run, _signal, context) => {
        context.progress ({ files: 3, originalBytes: 30, compressedBytes: 20, deduplicatedBytes: 10, path: '/srv/a', updatedAt: new Date ().toISOString () });
        await stalled;
        return 0;
    }, { progressSaveMs: 50 });
    t.after (async () => { release (); await service.stop (); });
    const job = service.enqueue ('web');
    await until (() => state.job (job.id).progress !== undefined, 'the saved progress');
    assert.equal (state.job (job.id).progress.files, 3);
});
