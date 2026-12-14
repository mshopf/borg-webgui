const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { BackupService } = require ('../dist/backup-runtime');
const { ManagementStore } = require ('../dist/management-store');
const { backupSchema } = require ('../dist/management-schema');
const { StateStore } = require ('../dist/state-store');
const { EventBus } = require ('../dist/events');
const { BorgLogFormatter, progressSummary } = require ('../dist/borg-log');

const delay = ms => new Promise (resolve => { setTimeout (resolve, ms); });
async function until (predicate, what) {
    for (const deadline = Date.now () + 10000; Date.now () < deadline; await delay (5)) if (await predicate ()) return;
    throw Error ('Timed out waiting for ' + what);
}
const progress = (files, extra) => ({ files, originalBytes: files * 1000, compressedBytes: files * 500, deduplicatedBytes: files * 10, path: '/srv/file-' + files, updatedAt: new Date ().toISOString (), ...extra });

test ('running backups report throttled progress with a percent estimate, save it now and then and record stages', async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-progress-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update (draft => { draft.backups.push (backupSchema.parse ({ id: 'web', name: 'Local array', mode: 'local', repository: '/backup/repo', sources: ['/srv'], index: false })); });
    const state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => state.close ());
    const events = new EventBus ();
    const sent = [];
    events.subscribe (event => { if (event.type === 'progress') sent.push (event); });
    let release;
    let behaviour = async (_signal, context) => {
        context.stage ({ name: 'create', at: '2026-12-04T03:00:00.000Z' });
        context.progress (progress (10));
        context.stage ({ name: 'create', at: '2026-12-04T03:04:12.000Z', finished: true, exitCode: 0 });
        context.record ({ files: 1000, originalBytes: 1, compressedBytes: 1, deduplicatedBytes: 1 });
        return 0;
    };
    const service = new BackupService (store, state, async (_backup, _credential, _run, signal, context) => behaviour (signal, context),
        { events, progressIntervalMs: 300, progressSaveMs: 0 });
    t.after (() => service.stop ());
    // The first backup has nothing to compare with: no percent.
    const first = await service.enqueue ('web');
    await service.idle ();
    assert.equal (sent.length, 1);
    assert.equal (sent[0].progress.percent, undefined);
    assert.equal (sent[0].target, 'web');
    const finished = service.runs ().find (run => run.id === first.id);
    assert.equal (finished.progress, undefined);
    assert.equal (state.job (first.id).progress, undefined);
    assert.deepEqual (finished.stages, [{ name: 'create', startedAt: '2026-12-04T03:00:00.000Z', finishedAt: '2026-12-04T03:04:12.000Z', exitCode: 0 }]);

    // The next one estimates from the 1000 files of the last successful backup and never claims 100 %.
    sent.length = 0;
    const gate = new Promise (resolve => { release = resolve; });
    behaviour = async (signal, context) => {
        for (const files of [1, 50, 120, 250]) context.progress (progress (files));
        // service.stop () after a failed assertion must not wait forever.
        signal.addEventListener ('abort', () => { release (); });
        await gate;
        context.progress (progress (5000));
        await delay (350);
        return 0;
    };
    const second = await service.enqueue ('web');
    await until (() => sent.length >= 2, 'the trailing progress event');
    // One event at once, then only the latest value once the interval has passed.
    assert.deepEqual (sent.map (event => event.progress.files), [1, 250]);
    assert.deepEqual ({ ...sent[1].progress, updatedAt: undefined }, { ...progress (250), updatedAt: undefined, expectedFiles: 1000, percent: 25 });
    const active = service.runs ().find (run => run.id === second.id);
    assert.equal (active.progress.files, 250);
    assert.equal (state.job (second.id).progress.files, 250, 'saved to the job row');
    release ();
    await service.idle ();
    assert.equal (sent.at (-1).progress.percent, 99);
    assert.equal (service.runs ().find (run => run.id === second.id).progress, undefined);
    // A run without statistics is no reference for the next estimate.
    assert.equal (state.lastFileCount ('web'), 1000);
});

test ('progress summaries read like Borg and the formatter keeps one per minute', () => {
    assert.equal (progressSummary (progress (1214331, { originalBytes: 38.4e9, deduplicatedBytes: 2.1e9 })), '1,214,331 files, 38.4 GB read, 2.1 GB new');
    const lines = [];
    const reports = [];
    const formatter = new BorgLogFormatter (text => { lines.push (text); }, value => { reports.push (value); });
    const line = (seconds, files) => JSON.stringify ({ type: 'archive_progress', time: 1796354400 + seconds, finished: false, nfiles: files, original_size: files, compressed_size: files, deduplicated_size: 0, path: 'f' + files }) + '\n';
    // Split inside a line and inside a multi-byte character: lines are reassembled.
    const text = line (0, 1) + line (30, 2) + line (61, 3) + line (90, 4) + '{"type": "log_message", "time": 1796354495, "levelname": "WARNING", "message": "Ü changed"}\nssh: plain text\n';
    const bytes = Buffer.from (text);
    const cut = bytes.indexOf (Buffer.from ('Ü')) + 1;
    formatter.push (bytes.subarray (0, 17)); formatter.push (bytes.subarray (17, cut)); formatter.push (bytes.subarray (cut));
    formatter.push (Buffer.from (JSON.stringify ({ type: 'archive_progress', time: 1796354500, finished: true }) + '\n'));
    formatter.end ();
    assert.equal (reports.length, 4);
    assert.deepEqual (lines, ['03:21:01 3 files, 3 B read, 0 B new\n', '03:21:35 WARNING Ü changed\n', 'ssh: plain text\n', '03:21:30 4 files, 4 B read, 0 B new\n']);
    assert.equal (formatter.lockTimeout, false);
});
