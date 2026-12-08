// Regressions from the code review of jobs, locks, Borg processes and operations.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { randomUUID } = require ('node:crypto');
const { EventEmitter } = require ('node:events');
const { Writable } = require ('node:stream');
const { createBackupExecutor, deadlineSignal } = require ('../dist/backup/backup-engine');
const { command } = require ('../dist/backup/backup-process');
const { RepositoryLocks } = require ('../dist/backup/repository-lock');
const { removeRestoreFolders } = require ('../dist/restore/restore-cleanup');
const { Downloads } = require ('../dist/restore/download');
const { RestoreQueue } = require ('../dist/restore/restore');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { ManagementStore } = require ('../dist/config/management-store');
const { StateStore } = require ('../dist/state/state-store');
const { Notifier } = require ('../dist/monitoring/notifications');
const { EventBus } = require ('../dist/state/events');
const { destinationHealth } = require ('../dist/monitoring/health');
const { lockInstance } = require ('../dist/state/instance-lock');
const { planOf, seed } = require ('./v2');

const delay = ms => new Promise (resolve => { setTimeout (resolve, ms); });
const DAY = 86400000;

/** A temporary working directory with a fake `borg` that records its operations in `calls`. */
async function sandbox (t, borg = 'printf "%s\\n" "$1" >> "$TEST_ROOT/calls"\nif [ "$1" = create ]; then printf "%s\\n" "${TEST_CREATE_REPORT:-}"; fi\n') {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-robust-'));
    const cwd = process.cwd (), previous = { ...process.env };
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); process.env = previous; await fs.rm (dir, { recursive: true, force: true }); });
    await fs.mkdir ('bin');
    await fs.writeFile ('bin/borg', '#!/bin/sh\n' + borg, { mode: 0o755 });
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + process.env.PATH;
    process.env.TEST_ROOT = dir;
    return dir;
}
const calls = async () => (await fs.readFile ('calls', 'utf8').catch (() => '')).trim ().split ('\n').filter (Boolean);
const plan = (dir, extra) => planOf ({ id: 'web', name: 'Web', mode: 'local', repository: path.join (dir, 'repo'), sources: ['/srv'], index: false, ...extra });
const runRef = () => ({ id: randomUUID (), archive: 'web-2026-12-01-030000' });

test ('a scheduled run waits for a busy repository until a slot a month away, and its deadline ends with the create', async t => {
    const dir = await sandbox (t);
    // More than the 24.8 days a single timer can hold.
    const far = deadlineSignal (Date.now () + 59 * DAY);
    assert.equal (far.signal.aborted, false);
    far.clear ();
    const locks = new RepositoryLocks ();
    const destination = plan (dir);
    const release = await locks.acquire (destination.repository.location, 'exclusive', 'fixture');
    let settled = false;
    const running = createBackupExecutor (undefined, { locks }) ({ kind: 'backup', destination }, runRef (), new AbortController ().signal, { waitUntil: Date.now () + 31 * DAY })
        .finally (() => { settled = true; });
    await delay (50);
    assert.equal (settled, false, 'still waiting, not expired at once');
    release ();
    assert.equal (await running, 0);
    // Once the archive is written, prune follows even when the next slot passes while it waits.
    await fs.rm ('calls');
    let blocked;
    const result = await createBackupExecutor (undefined, { locks }) ({ kind: 'backup', destination }, runRef (), new AbortController ().signal, {
        waitUntil: Date.now () + 100,
        stage: report => {
            if (report.name !== 'create' || !report.finished) return;
            blocked = locks.acquire (destination.repository.location, 'exclusive', 'fixture').then (async free => { await delay (200); free (); });
        }
    });
    await blocked;
    assert.equal (result, 0);
    assert.deepEqual (await calls (), ['create', 'prune']);
});

test ('prune is skipped when Borg does not confirm a recorded repository ID', async t => {
    const dir = await sandbox (t);
    const destination = plan (dir);
    destination.repository.borgId = 'a'.repeat (64);
    const notes = [];
    assert.equal (await createBackupExecutor () ({ kind: 'backup', destination }, runRef (), new AbortController ().signal, { note: text => { notes.push (text); } }), 1);
    assert.deepEqual (await calls (), ['create']);
    assert.match (notes[0], /did not report the repository ID/);
});

test ('a failed index refresh of an external destination is an error, not a warning', async t => {
    const dir = await sandbox (t, 'echo "Repository is inaccessible" >&2\nexit 2\n');
    const destination = plan (dir, { index: true });
    destination.origin = { type: 'external' };
    assert.equal (await createBackupExecutor () ({ kind: 'index', destination }, runRef (), new AbortController ().signal), 2);
});

test ('restore cleanup does not follow a symbolic link out of the restore directory', async t => {
    const dir = await sandbox (t);
    await fs.mkdir ('restore');
    await fs.mkdir ('elsewhere/alice-deadbeef', { recursive: true });
    await fs.writeFile ('elsewhere/alice-deadbeef/kept.txt', 'not a restore');
    await fs.symlink (path.join (dir, 'elsewhere'), 'restore/archive');
    await fs.mkdir ('restore/real/alice-cafe0001', { recursive: true });
    const folder = (archive, handle) => ({ job: randomUUID (), directory: path.join (dir, 'restore', archive, 'alice-' + handle), archive, user: 'alice', handle });
    const outcomes = [];
    const code = await removeRestoreFolders ({ kind: 'cleanup', source: { id: 'web', name: 'Web' }, root: path.join (dir, 'restore'), keepDays: 1,
        folders: [folder ('archive', 'deadbeef'), folder ('real', 'cafe0001')] }, path.join (dir, 'cleanup.log'), new AbortController ().signal, (_folder, outcome) => { outcomes.push (outcome); });
    assert.equal (code, 0);
    assert.deepEqual (outcomes, ['skipped', 'removed']);
    assert.equal (await fs.readFile ('elsewhere/alice-deadbeef/kept.txt', 'utf8'), 'not a restore');
});

test ('repository locks stay consistent when a wait report or a download record fails', async t => {
    const dir = await sandbox (t);
    const locks = new RepositoryLocks ();
    const free = await locks.acquire ('/contested', 'exclusive', 'fixture');
    await assert.rejects (locks.acquire ('/contested', 'shared', 'failing report', { onWait () { throw Error ('state write failed'); } }), /state write failed/);
    free ();
    assert.deepEqual (locks.state ('/contested').holders, []);
    // A download whose job cannot be recorded releases its shared lock and its listener.
    const state = await StateStore.open (path.join (dir, 'var'));
    state.close ();
    const response = new EventEmitter ();
    const destination = plan (dir);
    await assert.rejects (new Downloads (state, locks).serve (response, { plan: destination, archive: 'archive', list: ['f'], user: 'alice' }), /not open|finalized/);
    assert.deepEqual (locks.state (destination.repository.location).holders, []);
    assert.equal (response.listenerCount ('close'), 0);
});

test ('stopping the restore queue waits for running downloads to end', async t => {
    const dir = await sandbox (t, `exec node -e "
if (process.argv[1] === 'export-tar') { process.on('SIGTERM', () => setTimeout(() => process.exit(2), 100)); process.stdout.write('tar'); setInterval(() => {}, 1000); }
" -- "$1"\n`);
    const state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => state.close ());
    const locks = new RepositoryLocks ();
    const queue = new RestoreQueue (state, locks);
    const destination = plan (dir);
    const response = new Writable ({ write (_chunk, _encoding, done) { done (); } });
    Object.assign (response, { status: () => response, setHeader: () => {}, headersSent: true });
    const download = queue.downloads.serve (response, { plan: destination, archive: 'archive', list: ['f'], user: 'alice' });
    for (let i = 0; i < 200 && state.activeJobs (['download']).length === 0; i++) await delay (10);
    await delay (100);
    await queue.stop ();
    assert.equal (state.activeJobs (['download']).length, 0);
    // A shutdown is not a user's cancellation.
    assert.deepEqual (state.jobs ({ kinds: ['download'], limit: 1 }).map (job => [job.state, job.message]), [['interrupted', 'Server stopped during this download']]);
    assert.deepEqual (locks.state (destination.repository.location).holders, []);
    await download;
});

test ('a cancelled command also kills descendants that ignore SIGTERM once the leader has exited', async t => {
    await sandbox (t);
    await fs.writeFile ('descendant.cjs', "process.on('SIGTERM', () => {}); require('fs').writeFileSync('descendant.pid', String(process.pid)); setInterval(() => {}, 1000);");
    await fs.writeFile ('leader.cjs', "require('child_process').spawn(process.execPath, ['descendant.cjs'], { stdio: 'ignore' }); setInterval(() => {}, 1000);");
    const cancel = new AbortController ();
    const sink = new Writable ({ write (_chunk, _encoding, done) { done (); } });
    const work = command (process.execPath, ['leader.cjs'], sink, { signal: cancel.signal, killGraceMs: 60000 });
    let pid;
    for (let i = 0; i < 300 && !pid; i++) { pid = Number (await fs.readFile ('descendant.pid', 'utf8').catch (() => '')) || undefined; await delay (10); }
    t.after (() => { try { process.kill (pid, 'SIGKILL'); } catch { /* gone */ } });
    cancel.abort ();
    assert.equal (await work, 2);
    await delay (100);
    assert.throws (() => process.kill (pid, 0), { code: 'ESRCH' });
});

test ('progress is not sent again after the run ended, and a timeout stays a failure after a user cancel', async t => {
    const dir = await sandbox (t);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await seed (store, { backups: [{ id: 'web', name: 'Web', mode: 'local', repository: dir + '/repo', sources: ['/srv'], index: false }] });
    const state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => state.close ());
    const events = new EventBus ();
    const sent = [];
    events.subscribe (event => { if (event.type === 'progress') sent.push (event.progress.files); });
    const progress = files => ({ files, originalBytes: files, compressedBytes: files, deduplicatedBytes: files, path: 'f', updatedAt: new Date ().toISOString () });
    const service = new BackupService (store, state, async (_plan, _run, _signal, context) => {
        context.progress (progress (1)); context.progress (progress (2));
        // Busy past the interval: the pending send of 2 has not run when 3 is sent at once.
        Atomics.wait (new Int32Array (new SharedArrayBuffer (4)), 0, 0, 45);
        context.progress (progress (3));
        return 0;
    }, { events, progressIntervalMs: 20 });
    t.after (() => service.stop ());
    service.enqueue ('web');
    await service.idle ();
    await delay (60);
    assert.deepEqual (sent, [1, 3]);
    const base = { target: 'mail', kind: 'backup', origin: 'manual', state: 'cancelled', message: 'Timed out after 1 minutes' };
    const timeout = { ...base, id: randomUUID (), queuedAt: '2026-12-05T00:00:00.000Z' };
    state.putJob (timeout);
    state.putJob ({ ...base, id: randomUUID (), message: 'Cancelled', queuedAt: '2026-12-05T01:00:00.000Z' });
    assert.equal (destinationHealth (plan (dir, { id: 'mail' }), state, new Date ('2026-12-05T04:00:00Z'), 36).failed?.id, timeout.id);
});

test ('a problem that reached no channel is sent again later, and no recovery follows an unsent problem', async t => {
    const dir = await sandbox (t);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await seed (store, { backups: [{ id: 'web', name: 'Web', mode: 'local', repository: dir + '/repo', sources: ['/srv'], index: false }] });
    await store.update (draft => { draft.settings.notifications.webhook = 'http://127.0.0.1:9/'; });
    const state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => state.close ());
    const job = (state_, queuedAt) => ({ id: randomUUID (), target: 'web', kind: 'backup', origin: 'manual', state: state_, message: state_, queuedAt, finishedAt: queuedAt });
    state.putJob (job ('error', '2026-12-05T02:00:00.000Z'));
    let online = false;
    const attempts = [];
    // Messages are dispatched at the time of the clock.
    let now = new Date ('2026-12-05T04:00:00Z');
    const notifier = new Notifier (store, state, { health () { return { status: {} }; } }, { config () { return { stale_hours: 36 }; }, rateLimitMs: 100, clock: () => now });
    notifier.deliver = async message => { attempts.push ([message.event, online]); return [online ? { channel: 'webhook', ok: true } : { channel: 'webhook', ok: false, error: 'offline' }]; };
    const at = ms => { now = new Date (Date.parse ('2026-12-05T04:00:00Z') + ms); return now; };
    notifier.evaluate (at (0)); await notifier.idle ();
    notifier.evaluate (at (10)); await notifier.idle ();
    assert.deepEqual (attempts, [['problem', false]], 'not again within the hourly limit');
    // The run recovers before the problem was ever delivered: nothing to report.
    state.putJob (job ('done', '2026-12-05T03:00:00.000Z'));
    notifier.evaluate (at (200)); await notifier.idle ();
    assert.deepEqual (attempts, [['problem', false]]);
    // A new failure while the channel works again is delivered, and so is its recovery.
    online = true;
    state.putJob (job ('error', '2026-12-05T03:30:00.000Z'));
    notifier.evaluate (at (400)); await notifier.idle ();
    state.putJob (job ('done', '2026-12-05T03:45:00.000Z'));
    notifier.evaluate (at (600)); await notifier.idle ();
    assert.deepEqual (attempts.map (([event]) => event), ['problem', 'problem', 'recovery']);
});

test ('one server per directory; tools open the job database without interrupting running jobs', async t => {
    const dir = await sandbox (t);
    const file = path.join (dir, 'var/server.pid');
    const release = lockInstance (file);
    await fs.writeFile (file, String (process.ppid));
    assert.throws (() => lockInstance (file), /Another borg-webgui server \(pid \d+\)/);
    // A server that died leaves its pid file behind; the next start takes it over.
    await fs.writeFile (file, '999999999');
    lockInstance (file) ();
    await assert.rejects (fs.access (file));
    release ();
    const state = await StateStore.open (path.join (dir, 'var'));
    const active = { id: randomUUID (), target: 'web', kind: 'backup', origin: 'manual', state: 'running', message: 'Running', queuedAt: new Date ().toISOString () };
    state.putJob (active);
    const tool = await StateStore.open (path.join (dir, 'var'), new Date (), { recover: false });
    tool.close ();
    assert.equal (state.job (active.id).state, 'running');
    state.close ();
});
