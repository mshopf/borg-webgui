const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { randomUUID } = require ('node:crypto');
const { seed } = require ('./v2');
const { ManagementStore } = require ('../dist/config/management-store');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { StateStore } = require ('../dist/state/state-store');

const definition = extra => ({ id: 'web', name: 'Local array', sourceId: 'web-files', sourceName: 'Web', mode: 'local',
    repository: '/backup/web', sources: ['/srv'], index: false, enabled: true, schedule: { timezone: 'UTC', times: ['03:00'] }, ...extra });
async function sandbox (t, backups = [definition ()]) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-jobs-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await seed (store, { backups });
    const states = [];
    const open = async () => { const state = await StateStore.open (path.join (dir, 'var')); states.push (state); return state; };
    t.after (() => { for (const state of states) state.close (); });
    return { dir, store, open };
}
const runs = state => state.jobs ({ kinds: ['backup', 'initialize'], limit: 500 });
const job = (fields) => ({ id: randomUUID (), kind: 'backup', target: 'web', origin: 'manual', state: 'done', queuedAt: '2026-12-01T03:00:00.000Z', message: 'Finished', ...fields });

test ('the run journal is imported once, its slots stay claimed and active runs become interrupted', async t => {
    const { dir, store, open } = await sandbox (t);
    await fs.mkdir (path.join (dir, 'var'));
    const done = { id: randomUUID (), backupId: 'web', archive: 'web-2026-12-01-030000', action: 'backup', origin: 'scheduled', state: 'done',
        queuedAt: '2026-12-01T03:00:00.000Z', startedAt: '2026-12-01T03:00:01.000Z', finishedAt: '2026-12-01T03:10:00.000Z', exitCode: 0,
        message: 'Backup operation finished', slot: '2026-12-01T03:00:00.000Z', statistics: { files: 4, originalBytes: 4096 } };
    const running = { id: randomUUID (), backupId: 'web', archive: 'web-2026-12-02-030000', action: 'backup', origin: 'scheduled', state: 'running',
        queuedAt: '2026-12-02T03:00:00.000Z', startedAt: '2026-12-02T03:00:01.000Z', message: 'Running', slot: '2026-12-02T03:00:00.000Z' };
    await fs.writeFile (path.join (dir, 'var/backup-state.json'), JSON.stringify ({ version: 1, slots: { web: running.slot }, runs: [done, running] }));
    const state = await open ();
    assert.equal ((await fs.stat (path.join (dir, 'var/state.db'))).mode & 0o777, 0o600);
    await assert.rejects (fs.access (path.join (dir, 'var/backup-state.json')));
    await fs.access (path.join (dir, 'var/backup-state.json.migrated'));
    const imported = runs (state);
    assert.deepEqual (imported.map (item => item.id), [done.id, running.id]);
    assert.deepEqual (imported[0].statistics, { files: 4, originalBytes: 4096 });
    assert.equal (imported[0].target, 'web');
    assert.equal (imported[1].state, 'interrupted');
    assert.match (imported[1].message, /Server stopped before this run finished/);
    // The claimed slot does not run again after the upgrade.
    let calls = 0;
    const service = new BackupService (store, state, async () => { calls++; return 0; });
    service.tick (new Date ('2026-12-02T03:00:20Z'));
    await service.idle ();
    assert.equal (calls, 0);
    state.close ();
    assert.equal (runs (await open ()).length, 2);
});

test ('runs persist across a restart, and active backups and restores become interrupted', async t => {
    const { store, open } = await sandbox (t);
    const state = await open ();
    const service = new BackupService (store, state, async (_plan, _run, _signal, { record }) => { record ({ files: 2, deduplicatedBytes: 10 }); return 0; });
    const finished = service.enqueue ('web');
    await service.idle ();
    state.putJob (job ({ state: 'running', kind: 'initialize', queuedAt: '2026-12-03T01:00:00.000Z' }));
    const download = job ({ state: 'running', kind: 'download', requestedBy: 'alice', queuedAt: '2026-12-03T01:30:00.000Z' });
    state.putJob (download);
    state.putJob (job ({ kind: 'restore', target: 'web', state: 'waiting', handle: 'abcd1234', requestedBy: 'alice', queuedAt: '2026-12-03T02:00:00.000Z',
        waitingSince: '2026-12-03T02:00:01.000Z', params: { archive: '2026-12-01-030000', list: ['etc/'], short: 'etc/...', directory: '/restore/x' } }));
    state.close ();
    const reopened = await open ();
    const restarted = new BackupService (store, reopened, async () => 0);
    const saved = restarted.runs ().find (run => run.id === finished.id);
    assert.equal (saved.state, 'done');
    assert.deepEqual (saved.statistics, { files: 2, deduplicatedBytes: 10 });
    assert.equal (saved.destinationId, 'web');
    const initialization = restarted.runs ().find (run => run.kind === 'initialize');
    assert.equal (initialization.state, 'interrupted');
    assert.ok (initialization.finishedAt);
    assert.deepEqual ([reopened.job (download.id).state, reopened.job (download.id).message], ['interrupted', 'Server stopped during this download']);
    const restore = reopened.jobByHandle ('abcd1234');
    assert.equal (restore.state, 'interrupted');
    assert.equal (restore.message, 'Server stopped before this restore finished');
    assert.equal (restore.waitingSince, undefined);
    assert.deepEqual (restore.params.list, ['etc/']);
});

test ('slots missed while the server was stopped are recorded once, at most seven days back and never on first start', async t => {
    const { store, open } = await sandbox (t, [definition (), definition ({ id: 'mail', name: 'Mail', sourceId: 'mail', sourceName: 'Mail', repository: '/backup/mail',
        schedule: { timezone: 'Europe/Berlin', times: ['03:00'] } })]);
    const state = await open ();
    let calls = 0;
    const service = new BackupService (store, state, async () => { calls++; return 0; });
    // First start with this feature: nothing is reported for the time before.
    service.tick (new Date ('2026-11-01T12:00:00Z'));
    assert.equal (runs (state).length, 0);
    // The server was down from November 1st until December 4th.
    service.tick (new Date ('2026-12-04T10:00:00Z'));
    service.tick (new Date ('2026-12-04T10:00:10Z'));
    const missed = runs (state).filter (run => run.target === 'web');
    assert.equal (missed.length, 7);
    assert.deepEqual ([missed[0].queuedAt, missed.at (-1).queuedAt], ['2026-11-28T03:00:00.000Z', '2026-12-04T03:00:00.000Z']);
    assert.ok (missed.every (run => run.state === 'skipped' && run.origin === 'scheduled' && run.slot === run.queuedAt && run.archive === undefined));
    assert.equal (missed[0].message, 'Missed: the server was not running at 03:00 (UTC)');
    assert.equal (runs (state).find (run => run.target === 'mail').message, 'Missed: the server was not running at 03:00 (Europe/Berlin)');
    assert.equal (state.slotOutcome ('web', '2026-12-04T03:00:00.000Z'), 'missed');
    assert.equal (calls, 0);
    // The next start only reports what was missed since.
    service.tick (new Date ('2026-12-06T10:00:00Z'));
    assert.equal (runs (state).filter (run => run.target === 'web').length, 9);
});

test ('a slot due while the previous run is active is recorded as skipped', async t => {
    const { store, open } = await sandbox (t);
    const state = await open ();
    let release;
    const gate = new Promise (resolve => { release = resolve; });
    const service = new BackupService (store, state, async () => { await gate; return 0; }, { clock: () => new Date ('2026-12-04T02:59:00Z') });
    t.after (() => { release (); return service.stop (); });
    service.tick (new Date ('2026-12-04T02:58:50Z'));
    const manual = service.enqueue ('web', 'backup', { requestedBy: 'alice' });
    service.tick (new Date ('2026-12-04T03:00:05Z'));
    service.tick (new Date ('2026-12-04T03:00:15Z'));
    const skipped = service.runs ().filter (run => run.state === 'skipped');
    assert.equal (skipped.length, 1);
    assert.equal (skipped[0].message, 'Skipped: the previous run was still active');
    assert.equal (skipped[0].slot, '2026-12-04T03:00:00.000Z');
    assert.equal (skipped[0].origin, 'scheduled');
    assert.equal (state.slotOutcome ('web', '2026-12-04T03:00:00.000Z'), 'skipped-busy');
    assert.equal (service.runs ().find (run => run.id === manual.id).requestedBy, 'alice');
    release ();
    await service.idle ();
    assert.equal (service.runs ().find (run => run.id === manual.id).state, 'done');
});

test ('a missed slot within catchUpHours runs once as a catch-up after a restart', async t => {
    const { store, open } = await sandbox (t, [definition ({ schedule: { timezone: 'UTC', times: ['03:00'], catchUpHours: 6 } }),
        definition ({ id: 'mail', name: 'Mail', sourceId: 'mail', sourceName: 'Mail', repository: '/backup/mail', schedule: { timezone: 'UTC', times: ['03:00'], catchUpHours: 1 } })]);
    const calls = [];
    let state;
    const execute = async (plan, run) => { calls.push ([plan.destination.id, state.job (run.id).origin]); return 0; };
    state = await open ();
    new BackupService (store, state, execute).tick (new Date ('2026-12-02T12:00:00Z'));
    state.close ();
    // Restart two hours after the 03:00 slot of December 4th.
    state = await open ();
    let service = new BackupService (store, state, execute, { clock: () => new Date ('2026-12-04T05:00:00Z') });
    service.tick ();
    await service.idle ();
    assert.deepEqual (calls, [['web', 'catch-up']]);
    const web = service.runs ({ targets: ['web'] });
    assert.deepEqual (web.map (run => [run.queuedAt.slice (0, 10), run.state, run.origin]),
        [['2026-12-03', 'skipped', 'scheduled'], ['2026-12-04', 'done', 'catch-up']]);
    assert.equal (web[1].slot, '2026-12-04T03:00:00.000Z');
    assert.equal (state.slotOutcome ('web', '2026-12-04T03:00:00.000Z'), 'caught-up');
    // Outside its one-hour window, mail only records the missed slots.
    assert.ok (service.runs ({ targets: ['mail'] }).every (run => run.state === 'skipped'));
    state.close ();
    state = await open ();
    service = new BackupService (store, state, execute, { clock: () => new Date ('2026-12-04T05:30:00Z') });
    service.tick ();
    await service.idle ();
    assert.equal (calls.length, 1);
});

test ('a queued catch-up says what it catches up', async t => {
    const { store, open } = await sandbox (t, [definition ({ schedule: { timezone: 'Europe/Berlin', times: ['03:00'], catchUpHours: 12 } })]);
    const state = await open ();
    const service = new BackupService (store, state, async () => 0);
    service.tick (new Date ('2026-12-03T12:00:00Z'));
    await service.stop ();
    const restarted = new BackupService (store, state, async () => 0);
    restarted.tick (new Date ('2026-12-04T08:00:00Z'));
    const catchUp = restarted.runs ().find (run => run.origin === 'catch-up');
    assert.equal (catchUp.message, 'Catch-up for 03:00');
    assert.equal (catchUp.slot, '2026-12-04T02:00:00.000Z');
    await restarted.idle ();
});

test ('history pages are contiguous even when entries share a timestamp', async t => {
    const { store, open } = await sandbox (t);
    const state = await open ();
    const ids = [];
    for (let minute = 0; minute < 230; minute++) {
        // Several destinations miss the same slot: give a block of jobs one timestamp across a page boundary.
        const at = new Date (Date.parse ('2026-12-01T00:00:00Z') + (minute >= 125 && minute < 135 ? 125 : minute) * 60000).toISOString ();
        const item = job ({ queuedAt: at });
        state.putJob (item); ids.push (item.id);
    }
    state.putJob (job ({ kind: 'restore', queuedAt: '2026-12-02T00:00:00.000Z', handle: '00000001', requestedBy: 'alice',
        params: { archive: 'a', list: ['x'], short: 'x', directory: '/r' } }));
    const service = new BackupService (store, state, async () => 0);
    const first = service.runs ({ limit: 100 });
    assert.equal (first.length, 100 + 5);
    assert.ok (first.every ((run, index) => index === 0 || first[index - 1].queuedAt <= run.queuedAt));
    const second = service.runs ({ limit: 100, before: first[0].queuedAt });
    const third = service.runs ({ limit: 100, before: second[0].queuedAt });
    assert.deepEqual ([...third, ...second, ...first].map (run => run.id).sort (), [...ids].sort ());
    assert.deepEqual (service.runs ({ limit: 100, before: third[0].queuedAt }), []);
    assert.deepEqual (service.runs ({ targets: [] }), []);
});

test ('history older than job_history_days is removed, active jobs and recent entries stay', async t => {
    const { store, open } = await sandbox (t);
    const state = await open ();
    const old = job ({ queuedAt: '2026-10-01T03:00:00.000Z' });
    const recent = job ({ queuedAt: '2026-11-20T03:00:00.000Z' });
    const stuck = job ({ queuedAt: '2026-10-01T04:00:00.000Z', state: 'queued' });
    for (const item of [old, recent, stuck]) state.putJob (item);
    state.claimSlot ('web', '2026-10-01T03:00:00.000Z', 'queued', old.id);
    state.audit ('admin', 'user.save', 'alice', {}, new Date ('2026-10-01T00:00:00Z'));
    state.audit ('admin', 'user.save', 'bob', {}, new Date ('2026-11-30T00:00:00Z'));
    const service = new BackupService (store, state, async () => 0, { historyDays: () => 30 });
    service.tick (new Date ('2026-12-04T10:00:00Z'));
    assert.deepEqual (runs (state).map (item => item.id).sort (), [recent.id, stuck.id].sort ());
    assert.equal (state.slotOutcome ('web', '2026-10-01T03:00:00.000Z'), undefined);
    assert.deepEqual (state.auditEntries (undefined, 100).map (entry => entry.target), ['bob']);
});

test ('an older state.db is migrated in place and a newer one is refused', async t => {
    const { DatabaseSync } = require ('node:sqlite');
    const { dir, open } = await sandbox (t);
    const first = await open ();
    first.putJob (job ({}));
    first.close ();
    // Version 1 had no sessions table, no job progress, stages or details, and no repository status.
    const db = new DatabaseSync (path.join (dir, 'var/state.db'));
    db.exec (`DROP TABLE sessions; ALTER TABLE jobs DROP COLUMN progress; ALTER TABLE jobs DROP COLUMN stages; ALTER TABLE jobs DROP COLUMN details;
        DROP TABLE repository_status; DROP TABLE notifications; ALTER TABLE schedule_destinations DROP COLUMN schedule_hash; ALTER TABLE schedule_destinations DROP COLUMN schedule_since;
        ALTER TABLE schedule_destinations DROP COLUMN repository; ALTER TABLE schedule_destinations DROP COLUMN repository_since; UPDATE meta SET value = '1' WHERE key = 'schema_version'`);
    db.close ();
    const migrated = await open ();
    assert.equal (runs (migrated).length, 1);
    migrated.createSession ({ idHash: 'h', user: 'alice', created: 'c', lastSeen: 'l', expires: 'e', address: 'a', userAgent: 'u', credential: 'tag' });
    assert.deepEqual ([migrated.session ('h').user, migrated.session ('h').credential], ['alice', 'tag']);
    migrated.updateJob (runs (migrated)[0].id, item => { item.stages = [{ name: 'create', startedAt: 's', finishedAt: 'f', exitCode: 0 }]; });
    assert.deepEqual (runs (migrated)[0].stages, [{ name: 'create', startedAt: 's', finishedAt: 'f', exitCode: 0 }]);
    migrated.updateRepositoryStatus ('repo', '/backup/repo', status => { status.sizeBytes = 5; });
    assert.equal (migrated.repositoryStatus ('repo', '/backup/repo').sizeBytes, 5);
    const version = Number (migrated.meta ('schema_version'));
    assert.equal (version, 7);
    migrated.setMeta ('schema_version', String (version + 1));
    migrated.close ();
    await assert.rejects (open (), /schema version \d+; this server supports up to version \d+/);
});

test ('external destinations refresh their index on schedule, as index jobs without an archive', async t => {
    const { store, open } = await sandbox (t, []);
    const { migrateDocument } = require ('../dist/config/management-migrate');
    const external = migrateDocument (undefined, { data: [{ file: 'data/legacy-data-tree.bin', restore: '/restore', enable: true }], borg_repo: '/backup/legacy' }).document;
    await store.update (draft => {
        draft.repositories = external.repositories;
        draft.sources = external.sources;
        draft.sources[0].destinations[0].enabled = true;
        draft.sources[0].destinations[0].schedule = { timezone: 'UTC', times: ['03:00'] };
    });
    const state = await open ();
    const plans = [];
    let release;
    const gate = new Promise (resolve => { release = resolve; });
    const service = new BackupService (store, state, async (plan) => { plans.push (plan); await gate; return 0; });
    service.tick (new Date ('2026-12-04T03:00:05Z'));
    assert.equal (service.busy ('legacy'), true);
    assert.throws (() => service.enqueue ('legacy'), /already queued or running/);
    release ();
    await service.idle ();
    assert.deepEqual (plans.map (plan => [plan.kind, plan.destination.id, plan.destination.origin.type, plan.destination.indexFile, plan.destination.repository.location]),
        [['index', 'legacy', 'external', 'data/legacy-data-tree.bin', '/backup/legacy']]);
    const [refresh] = service.runs ();
    assert.deepEqual ([refresh.kind, refresh.destinationId, refresh.archive, refresh.state, refresh.message, refresh.origin],
        ['index', 'legacy', undefined, 'done', 'Restore index refreshed', 'scheduled']);
    // Missed slots of an external destination are index jobs too.
    service.tick (new Date ('2026-12-06T10:00:00Z'));
    const skipped = service.runs ().filter (run => run.state === 'skipped');
    assert.ok (skipped.length > 0 && skipped.every (run => run.kind === 'index'));
    // Without an index there is nothing to refresh.
    await store.update (draft => { draft.sources[0].destinations[0].index = false; });
    assert.throws (() => service.enqueue ('legacy'), error => error.status === 409 && /keeps no restore index/.test (error.message));
    const before = service.runs ().length;
    service.tick (new Date ('2026-12-07T03:00:05Z'));
    assert.equal (service.runs ().length, before);
});

test ('the service records the Borg repository ID once and keeps a recorded one', async t => {
    const { store, open } = await sandbox (t);
    const state = await open ();
    const reported = ['a'.repeat (64), 'b'.repeat (64)];
    const service = new BackupService (store, state, async (_plan, _run, _signal, { recordBorgId }) => { recordBorgId (reported.shift ()); return 0; });
    service.enqueue ('web');
    await service.idle ();
    assert.equal (store.snapshot ().repositories[0].borgId, 'a'.repeat (64));
    assert.equal (store.snapshot ().repositories[0].revision, 2);
    // The engine only reports an ID when none was recorded; even if it did, the recorded one stays.
    service.enqueue ('web');
    await service.idle ();
    assert.equal (store.snapshot ().repositories[0].borgId, 'a'.repeat (64));
});
