const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { randomUUID } = require ('node:crypto');
const { RepositoryLocks, isLockTimeout, externalLockHolder } = require ('../dist/repository-lock');
const { RestoreQueue } = require ('../dist/restore');
const { BackupService } = require ('../dist/backup-runtime');
const { ManagementStore } = require ('../dist/management-store');
const { planOf, seed } = require ('./v2');
const { createBackupExecutor } = require ('../dist/backup-engine');
const { StateStore } = require ('../dist/state-store');

const tick = () => new Promise (resolve => { setImmediate (resolve); });
const delay = ms => new Promise (resolve => { setTimeout (resolve, ms); });
async function until (predicate, what = 'condition') {
    for (let i = 0; i < 400; i++) { if (predicate ()) return; await delay (5); }
    throw Error ('Timed out waiting for ' + what);
}

test ('repository locks are first come, first served readers/writer locks per repository', async () => {
    const locks = new RepositoryLocks ();
    const order = [];
    const reader = await locks.acquire ('/repo', 'shared', 'restore A');
    const second = await locks.acquire ('/repo/.', 'shared', 'restore B');        // same repository, normalized
    let waitedFor;
    const writer = locks.acquire ('/repo', 'exclusive', 'backup', { onWait: holders => { waitedFor = holders.map (holder => holder.owner); } })
        .then (release => { order.push ('writer'); return release; });
    // A reader arriving after a waiting writer must not overtake it.
    const late = locks.acquire ('/repo', 'shared', 'restore C').then (release => { order.push ('late reader'); return release; });
    const other = await locks.acquire ('/other', 'exclusive', 'other backup');    // other repositories are independent
    assert.deepEqual (waitedFor, ['restore A', 'restore B']);
    assert.deepEqual (locks.state ('/repo').waiting.map (party => party.owner), ['backup', 'restore C']);
    reader (); await tick ();
    assert.deepEqual (order, []);
    second (); await tick ();
    assert.deepEqual (order, ['writer']);
    (await writer) (); await tick ();
    assert.deepEqual (order, ['writer', 'late reader']);
    (await late) ();
    other ();
    assert.deepEqual (locks.states (), []);
});

test ('a cancelled waiter leaves the queue and lets later requests through', async () => {
    const locks = new RepositoryLocks ();
    const holder = await locks.acquire ('/repo', 'shared', 'restore');
    const controller = new AbortController ();
    const writer = locks.acquire ('/repo', 'exclusive', 'backup', { signal: controller.signal });
    const reader = locks.acquire ('/repo', 'shared', 'restore 2');
    controller.abort ();
    await assert.rejects (writer);
    (await reader) ();
    holder ();
    assert.deepEqual (locks.states (), []);
});

test ('Borg lock timeouts are recognized and the outside holder is named from lock.roster', async t => {
    assert.equal (isLockTimeout ('Failed to create/acquire the lock /backup/repo/lock.exclusive (timeout).'), true);
    assert.equal (isLockTimeout ('Archive already exists'), false);
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-roster-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    await fs.writeFile (path.join (dir, 'lock.roster'), JSON.stringify ({ exclusive: [['client.example.org@123', 4711, 0]], shared: [] }));
    assert.equal (await externalLockHolder (dir), 'exclusive lock held by client.example.org@123 process 4711');
    assert.equal (await externalLockHolder ('ssh://host/repo'), undefined);
    assert.equal (await externalLockHolder (path.join (dir, 'missing')), undefined);
});

async function engineSandbox (t) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-locks-'));
    const cwd = process.cwd (), previous = { ...process.env };
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); process.env = previous; await fs.rm (dir, { recursive: true, force: true }); });
    await fs.mkdir ('bin');
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + process.env.PATH;
    process.env.TEST_ROOT = dir;
    // Fails once with Borg's lock timeout while the marker exists, then succeeds.
    await fs.writeFile ('bin/borg', `#!/usr/bin/env node
const fs = require('node:fs');
const marker = process.env.TEST_ROOT + '/locked-once';
fs.appendFileSync(process.env.TEST_ROOT + '/commands.log', process.argv[2] + '\\n');
if (process.argv[2] === 'create' && fs.existsSync(marker)) {
  fs.unlinkSync(marker);
  console.error('Failed to create/acquire the lock /backup/repo/lock.exclusive (timeout).');
  process.exitCode = 2;
} else console.log('{}');
`, { mode: 0o755 });
    return dir;
}
const definition = extra => ({ id: 'web', name: 'Local array', sourceId: 'web', sourceName: 'Web', mode: 'local', repository: '/backup/repo', sources: ['/srv'], index: false, ...extra });
const runRecord = () => ({ id: randomUUID (), archive: 'web-2026-12-03-020000' });
const backupJob = () => ({ kind: 'backup', destination: planOf (definition ()) });

test ('a backup waits for a restore holding its repository and reports why', async t => {
    await engineSandbox (t);
    const locks = new RepositoryLocks ();
    const execute = createBackupExecutor (undefined, { locks });
    const restore = await locks.acquire ('/backup/repo', 'shared', 'restore for jmeyer (1a2b3c4d)');
    const reports = []; let started = 0;
    const result = execute (backupJob (), runRecord (), new AbortController ().signal, {
        report: update => { reports.push (update); }, started: () => { started++; } });
    await until (() => reports.length > 0, 'waiting report');
    assert.equal (reports[0].state, 'waiting');
    assert.equal (reports[0].message, 'Waiting for the repository; in use by restore for jmeyer (1a2b3c4d)');
    assert.ok (reports[0].waitingSince);
    assert.equal (started, 0);
    restore ();
    assert.equal (await result, 0);
    assert.equal (reports[1].state, 'running');
    assert.ok (started >= 1);
    const log = await fs.readFile (path.join ('log/backups', (await fs.readdir ('log/backups'))[0]), 'utf8');
    assert.match (log, /Waiting for the repository; in use by restore for jmeyer/);
});

test ('a lock held outside the server is retried after a delay', async t => {
    const dir = await engineSandbox (t);
    await fs.writeFile (path.join (dir, 'locked-once'), '');
    const reports = [];
    const execute = createBackupExecutor (undefined, { retryDelaysMs: [20] });
    assert.equal (await execute (backupJob (), runRecord (), new AbortController ().signal, { report: update => { reports.push (update); } }), 0);
    assert.deepEqual ((await fs.readFile ('commands.log', 'utf8')).trim ().split ('\n'), ['create', 'create', 'prune']);
    assert.ok (reports.some (update => update.state === 'waiting' && /locked by a program outside this server/.test (update.message)));
    assert.equal (reports.at (-1).state, 'running');
});

test ('a scheduled backup gives up waiting when its next slot is due', async t => {
    await engineSandbox (t);
    const locks = new RepositoryLocks ();
    const restore = await locks.acquire ('/backup/repo', 'shared', 'restore');
    t.after (restore);
    const execute = createBackupExecutor (undefined, { locks });
    await assert.rejects (execute (backupJob (), runRecord (), new AbortController ().signal, { waitUntil: Date.now () + 30 }),
        error => error.name === 'WaitExpired' && /next scheduled run was due/.test (error.message));
});

test ('service shows waiting runs, explains queued ones, starts the timeout with the repository and records skips', async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-service-locks-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await seed (store, { backups: [definition ({ timeoutMinutes: 1 }), definition ({ id: 'mail', name: 'Mail array', sourceId: 'mail', sourceName: 'Mail', repository: '/backup/mail' })] });
    let release;
    const gate = new Promise (resolve => { release = resolve; });
    const behaviour = { web: async (signal, context) => {
        context.report ({ state: 'waiting', message: 'Waiting for the repository; in use by restore', waitingSince: new Date ().toISOString () });
        await gate;
        // 80 ms of waiting would exceed the 50 ms timeout if it counted from the queue.
        context.started ();
        context.report ({ state: 'running', message: 'Running: create archive' });
        await delay (10);
        return signal.aborted ? 2 : 0;
    } };
    const state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => state.close ());
    const service = new BackupService (store, state, async (plan, _run, signal, context) =>
        behaviour[plan.destination.id] ? behaviour[plan.destination.id] (signal, context) : 0, { minuteMs: 50 });
    t.after (() => service.stop ());
    const web = await service.enqueue ('web');
    const mail = await service.enqueue ('mail');
    await until (() => service.runs ().find (run => run.id === web.id).state === 'waiting', 'waiting state');
    const waiting = service.runs ();
    assert.equal (waiting.find (run => run.id === web.id).message, 'Waiting for the repository; in use by restore');
    assert.ok (waiting.find (run => run.id === web.id).waitingSince);
    assert.equal (waiting.find (run => run.id === mail.id).message, 'Queued until Local array (waiting) has finished');
    assert.equal (service.busy ('web'), true);
    await delay (80);
    release ();
    await service.idle ();
    const done = service.runs ().find (run => run.id === web.id);
    assert.equal (done.state, 'done');
    assert.equal (done.waitingSince, undefined);
    // A run holding its repository for longer than the timeout is stopped.
    behaviour.web = async (signal, context) => { context.started (); await delay (120); return signal.aborted ? 2 : 0; };
    const slow = await service.enqueue ('web');
    await service.idle ();
    const timedOut = service.runs ().find (run => run.id === slow.id);
    assert.equal (timedOut.state, 'cancelled');
    assert.equal (timedOut.message, 'Timed out after 1 minutes');
    behaviour.web = async () => { throw Object.assign (Error ('Skipped: the repository was still in use when the next scheduled run was due'), { name: 'WaitExpired' }); };
    const skipped = await service.enqueue ('web');
    await service.idle ();
    assert.equal (service.runs ().find (run => run.id === skipped.id).state, 'skipped');
});

test ('a timeout during optional work (the SQLite shadow index) stops it but keeps the result of the run', async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-service-optional-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await seed (store, { backups: [definition ({ timeoutMinutes: 1 })] });
    const state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => state.close ());
    let stopped;
    const service = new BackupService (store, state, async (_plan, _run, signal, context) => {
        context.started ();
        context.optional ();
        // The optional step runs past the 50 ms limit and is stopped by it.
        await new Promise (resolve => { signal.addEventListener ('abort', resolve, { once: true }); });
        stopped = signal.aborted;
        return 0;
    }, { minuteMs: 50 });
    t.after (() => service.stop ());
    const run = await service.enqueue ('web');
    await service.idle ();
    assert.equal (stopped, true);
    const done = service.runs ().find (item => item.id === run.id);
    assert.equal (done.state, 'done');
    assert.notEqual (done.message, 'Timed out after 1 minutes');
});

test ('restores run one at a time per repository, in parallel across repositories, and wait visibly for backups', async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-restore-queue-'));
    const cwd = process.cwd ();
    // Restore logs are created in log/ of the working directory.
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); await fs.rm (dir, { recursive: true, force: true }); });
    const state = await StateStore.open (dir);
    t.after (() => state.close ());
    const locks = new RepositoryLocks ();
    const gates = new Map (), started = [];
    let lockedOnce = true;
    const runner = async (job, context) => {
        started.push (job.id);
        if (context.repository === '/repo/locked' && lockedOnce) { lockedOnce = false; return { error: 'Exit code 2', lines: 1, target: 't', lockTimeout: true }; }
        await new Promise (resolve => { gates.set (job.id, resolve); });
        return { lines: 1, target: job.params.directory };
    };
    const queue = new RestoreQueue (state, locks, { runner, retryDelaysMs: [20] });
    const request = (user = 'alice') => ({ backup: 'b', sourceId: 'b', archive: '2026-12-01-030000', list: ['x'], user, directory: '/restore' });
    const context = repository => ({ repository, root: '/restore', args: [], env: {} });
    const saved = item => state.job (item.id);
    const backup = await locks.acquire ('/repo/a', 'exclusive', 'backup Web to Local array (create archive)');
    const first = queue.enqueue (request (), context ('/repo/a'));
    const second = queue.enqueue (request ('bob'), context ('/repo/a'));
    const other = queue.enqueue (request (), context ('/repo/b'));
    const locked = queue.enqueue (request (), context ('/repo/locked'));
    await until (() => started.includes (other.id), 'restore on another repository');
    assert.equal (saved (first).state, 'waiting');
    assert.equal (saved (first).message, 'Waiting for the repository; in use by backup Web to Local array (create archive)');
    assert.ok (saved (first).waitingSince);
    assert.equal (saved (second).state, 'queued');
    assert.equal (saved (second).message, 'Queued until restore ' + first.handle + ' (alice) has finished');
    await until (() => saved (locked).retryAt, 'outside lock retry');
    assert.match (saved (locked).message, /locked by a program outside this server/);
    backup ();
    await until (() => started.includes (first.id) && started.filter (id => id === locked.id).length === 2, 'restores after the backup');
    assert.equal (saved (first).state, 'running');
    assert.equal (saved (first).waitingSince, undefined);
    assert.equal (started.includes (second.id), false);
    gates.get (first.id) (); gates.get (other.id) (); gates.get (locked.id) ();
    await until (() => started.includes (second.id), 'second restore of the lane');
    gates.get (second.id) ();
    await queue.idle ();
    assert.deepEqual ([first, second, other, locked].map (item => saved (item).state), ['done', 'done', 'done', 'done']);
    assert.equal (saved (first).message, 'finished restoring 1 entries into /restore/2026-12-01-030000/alice-' + first.handle);
    assert.equal (saved (first).requestedBy, 'alice');
    assert.deepEqual (saved (first).params.list, ['x']);
});

test ('a restore that completes while being cancelled stays done; one that is cut short ends cancelled', async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-restore-cancel-'));
    const cwd = process.cwd ();
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); await fs.rm (dir, { recursive: true, force: true }); });
    const state = await StateStore.open (dir);
    t.after (() => state.close ());
    let queue;
    // The cancellation arrives just as Borg exits: successfully the first time, terminated the second time.
    const runner = async (job, _context, _lockWait, signal) => {
        queue.cancel (job.id);
        return signal.aborted && job.params.list[0] === 'cut' ? { error: 'Exit code 143, signal null', lines: 0, target: '' } : { lines: 3, target: job.params.directory };
    };
    queue = new RestoreQueue (state, new RepositoryLocks (), { runner });
    const request = list => ({ backup: 'b', archive: 'a', list, user: 'alice', directory: '/restore' });
    const completed = queue.enqueue (request (['complete']), { repository: '/repo', root: '/restore', args: [], env: {} });
    const cut = queue.enqueue (request (['cut']), { repository: '/repo', root: '/restore', args: [], env: {} });
    await queue.idle ();
    assert.equal (state.job (completed.id).state, 'done');
    assert.equal (state.job (cut.id).state, 'cancelled');
});
