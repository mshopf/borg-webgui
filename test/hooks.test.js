// Hooks before and after `borg create`: on this server for local sources, in the SSH session for pull sources.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { randomUUID } = require ('node:crypto');
const { createBackupExecutor } = require ('../dist/backup/backup-engine');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { ManagementStore } = require ('../dist/config/management-store');
const { StateStore } = require ('../dist/state/state-store');
const { planOf } = require ('./v2');

/** A working directory with a fake borg (commands.jsonl) and a fake ssh that runs the remote script with `sh -s`. */
async function sandbox (t) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-hooks-'));
    const cwd = process.cwd (), previous = { ...process.env };
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); process.env = previous; await fs.rm (dir, { recursive: true, force: true }); });
    await fs.mkdir ('bin');
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + process.env.PATH;
    process.env.TEST_ROOT = dir;
    await fs.writeFile ('bin/borg', `#!/usr/bin/env node
const fs = require('node:fs'), net = require('node:net');
const args = process.argv.slice(2), op = args[0];
fs.appendFileSync(process.env.TEST_ROOT + '/commands.jsonl', JSON.stringify(args) + '\\n');
if (op === 'serve') process.stdin.pipe(process.stdout);
else if (op === 'create') {
  const done = () => { console.log(JSON.stringify({archive:{stats:{nfiles:1}}})); process.exitCode = Number(process.env.TEST_CREATE_EXIT || 0); };
  const socket = /UNIX-CONNECT:([^']+)/.exec(process.env.BORG_RSH || '')?.[1];
  // Pull mode: reach the repository through the forwarded socket, as Borg does.
  if (socket) { const client = net.connect(socket, () => { client.end(); }); client.on('close', done); client.on('error', error => { console.error(error.message); process.exitCode = 2; }); }
  else if (process.env.TEST_CREATE_SLEEP) setTimeout(done, Number(process.env.TEST_CREATE_SLEEP));
  else done();
}
`, { mode: 0o755 });
    // "Forwards" the remote socket with a symlink and runs the script it receives, like a remote sh -s.
    await fs.writeFile ('bin/ssh', `#!/usr/bin/env node
const fs = require('node:fs'), { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const [remote, local] = args[args.indexOf('-R') + 1].split(':');
fs.symlinkSync(local, remote);
const shell = spawn('sh', ['-s'], { stdio: ['pipe', 'inherit', 'inherit'], env: { PATH: process.env.PATH, TEST_ROOT: process.env.TEST_ROOT, TEST_CREATE_EXIT: process.env.TEST_CREATE_EXIT || '' } });
process.stdin.pipe(shell.stdin);
shell.on('close', code => { fs.rmSync(remote, { force: true }); process.exit(code ?? 2); });
`, { mode: 0o755 });
    return dir;
}
const credential = { id: 'key', name: 'Key', passphrase: 'hook-test-secret' };
const local = (hooks, extra) => {
    const plan = planOf ({ id: 'web', name: 'Web', mode: 'local', repository: '/backup/repo', sources: ['/srv'], index: false, ...extra }, credential);
    plan.hooks = { before: null, after: null, ...hooks };
    return plan;
};
const pull = hooks => local (hooks, { mode: 'pull', remote: { host: 'client', user: 'root' } });
const run = () => ({ id: randomUUID (), archive: 'web-2026-12-04-030000' });
const commands = async () => (await fs.readFile ('commands.jsonl', 'utf8')).trim ().split ('\n').map (line => JSON.parse (line)[0]);
const finished = stages => stages.filter (report => report.finished).map (report => [report.name, report.exitCode]);
/** A hook that records its environment and working directory. */
const record = name => 'env > "$TEST_ROOT/' + name + '.env"; pwd > "$TEST_ROOT/' + name + '.pwd"; stat -c %a . >> "$TEST_ROOT/' + name + '.pwd"; echo ' + name + ' hook output';
const environment = async name => Object.fromEntries ((await fs.readFile (name + '.env', 'utf8')).trim ().split ('\n').map (line => [line.slice (0, line.indexOf ('=')), line.slice (line.indexOf ('=') + 1)]));

test ('local hooks run around borg create in a private directory, without secrets, as stages of the run', async t => {
    await sandbox (t);
    const stages = [];
    const current = run ();
    const execute = createBackupExecutor ();
    const plan = local ({ before: { command: record ('before'), timeoutMinutes: 1 }, after: { command: record ('after'), timeoutMinutes: 1 } });
    assert.equal (await execute ({ kind: 'backup', destination: plan }, current, new AbortController ().signal, { stage: report => { stages.push (report); } }), 0);
    assert.deepEqual (finished (stages), [['before-hook', 0], ['create', 0], ['after-hook', 0], ['prune', 0]]);
    const before = await environment ('before'), after = await environment ('after');
    assert.deepEqual ([before.BORG_WEBGUI_HOOK, before.BORG_WEBGUI_SOURCE, before.BORG_WEBGUI_DESTINATION, before.BORG_WEBGUI_ARCHIVE], ['before', 'web', 'web', current.archive]);
    assert.deepEqual ([after.BORG_WEBGUI_HOOK, after.BORG_WEBGUI_CREATE_EXIT], ['after', '0']);
    assert.equal (JSON.stringify ([before, after]).includes ('hook-test-secret'), false);
    const [directory, mode] = (await fs.readFile ('before.pwd', 'utf8')).trim ().split ('\n');
    assert.equal (mode, '700');
    await assert.rejects (fs.access (directory));
    const log = await fs.readFile ('log/backups/' + current.id + '.log', 'utf8');
    assert.match (log, /Before hook \(time limit 1 minutes\)\nbefore hook output\nBefore hook exit code: 0\n/);
    assert.match (log, /After hook \(time limit 1 minutes\)\nafter hook output\nAfter hook exit code: 0\n/);
});

test ('a failing before hook stops the run; the after hook runs after a failed create and its failure is a warning', async t => {
    await sandbox (t);
    const execute = createBackupExecutor (undefined, { minuteMs: 100 });
    const after = { command: record ('after'), timeoutMinutes: 1 };
    // Before fails: nothing runs, not even the after hook.
    await assert.rejects (execute ({ kind: 'backup', destination: local ({ before: { command: 'echo snapshot failed; exit 3', timeoutMinutes: 1 }, after }) }, run (), new AbortController ().signal),
        /^Error: The before hook failed with exit code 3; nothing was backed up$/);
    await assert.rejects (fs.access ('commands.jsonl'));
    await assert.rejects (fs.access ('after.env'));
    // Before times out.
    await assert.rejects (execute ({ kind: 'backup', destination: local ({ before: { command: 'sleep 5', timeoutMinutes: 1 } }) }, run (), new AbortController ().signal),
        /The before hook timed out after 1 minute; nothing was backed up/);
    // A failed create still runs the after hook, with Borg's exit code.
    process.env.TEST_CREATE_EXIT = '2';
    assert.equal (await execute ({ kind: 'backup', destination: local ({ after }) }, run (), new AbortController ().signal), 2);
    assert.equal ((await environment ('after')).BORG_WEBGUI_CREATE_EXIT, '2');
    delete process.env.TEST_CREATE_EXIT;
    // A failed after hook makes a successful run a warning, with a message.
    const notes = [];
    assert.equal (await execute ({ kind: 'backup', destination: local ({ after: { command: 'exit 5', timeoutMinutes: 1 } }) }, run (), new AbortController ().signal,
        { note: message => { notes.push (message); } }), 1);
    assert.deepEqual (notes, ['Backup operation finished, but the after hook failed with exit code 5']);
    assert.deepEqual ((await commands ()).slice (-2), ['create', 'prune']);
    // A cancelled run still undoes what the before hook did.
    process.env.TEST_CREATE_SLEEP = '5000';
    const controller = new AbortController ();
    const cancelled = execute ({ kind: 'backup', destination: local ({ after }) }, run (), controller.signal);
    for (let i = 0; i < 100 && (await commands ()).filter (op => op === 'create').length < 3; i++) await new Promise (resolve => { setTimeout (resolve, 20); });
    await fs.rm ('after.env');
    controller.abort ();
    assert.equal (await cancelled, 2);
    assert.equal ((await environment ('after')).BORG_WEBGUI_CREATE_EXIT, '2');
});

test ('the job of a run whose after hook failed is a warning with that message', async t => {
    const dir = await sandbox (t);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update (draft => {
        draft.repositories.push ({ id: 'repo', name: 'Repository', location: '/backup/repo' });
        draft.sources.push ({ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'], hooks: { after: { command: 'exit 4' } },
            destinations: [{ id: 'web-local', name: 'Local', repository: 'repo', index: false }] });
    });
    const state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => { state.close (); });
    const service = new BackupService (store, state, createBackupExecutor ());
    const job = service.enqueue ('web-local');
    await service.idle ();
    const saved = state.job (job.id);
    assert.deepEqual ([saved.state, saved.message, saved.stages.map (stage => stage.name)],
        ['warning', 'Backup operation finished, but the after hook failed with exit code 4', ['create', 'after-hook', 'prune']]);
});

test ('pull hooks run on the source host in the SSH session, around the remote create, with stdin and secrets kept from them', async t => {
    await sandbox (t);
    const stages = [];
    const current = run ();
    const execute = createBackupExecutor (undefined, { minuteMs: 600 });
    // `cat` would swallow the rest of the script if hooks read it from stdin.
    const plan = pull ({ before: { command: 'cat; ' + record ('before'), timeoutMinutes: 1 }, after: { command: record ('after') + '; exit 6', timeoutMinutes: 1 } });
    const notes = [];
    assert.equal (await execute ({ kind: 'backup', destination: plan }, current, new AbortController ().signal,
        { stage: report => { stages.push (report); }, note: message => { notes.push (message); } }), 1);
    assert.deepEqual (finished (stages), [['connect', 0], ['before-hook', 0], ['create', 0], ['after-hook', 6], ['prune', 0]]);
    assert.ok (stages.every ((report, index) => index === 0 || stages[index - 1].at <= report.at));
    // The create stage began when the remote Borg reached the forwarded repository socket.
    assert.deepEqual ((await commands ()).filter (op => op !== 'serve'), ['create', 'prune']);
    const before = await environment ('before'), after = await environment ('after');
    assert.deepEqual ([before.BORG_WEBGUI_HOOK, before.BORG_WEBGUI_ARCHIVE, after.BORG_WEBGUI_CREATE_EXIT], ['before', current.archive, '0']);
    assert.equal ('BORG_PASSPHRASE' in before || 'BORG_PASSPHRASE' in after, false);
    assert.deepEqual (notes, ['Backup operation finished, but the after hook failed with exit code 6']);
    const log = await fs.readFile ('log/backups/' + current.id + '.log', 'utf8');
    assert.match (log, /before hook output\n/);
    assert.equal (log.includes ('borg_webgui_stage'), false);
    // A failing or slow before hook ends the session before Borg starts.
    await assert.rejects (execute ({ kind: 'backup', destination: pull ({ before: { command: 'exit 4', timeoutMinutes: 1 } }) }, run (), new AbortController ().signal),
        /The before hook failed with exit code 4; nothing was backed up/);
    await assert.rejects (execute ({ kind: 'backup', destination: pull ({ before: { command: 'sleep 5', timeoutMinutes: 1 } }) }, run (), new AbortController ().signal),
        /The before hook timed out after 1 minute/);
    // Exit code 1 without a trailing newline in the hook output: still a failure, and nothing is pruned.
    await assert.rejects (execute ({ kind: 'backup', destination: pull ({ before: { command: 'printf snapshot-failed >&2; exit 1', timeoutMinutes: 1 } }) }, run (), new AbortController ().signal),
        /The before hook failed with exit code 1; nothing was backed up/);
    assert.deepEqual ((await commands ()).filter (op => op === 'create' || op === 'prune'), ['create', 'prune']);
});
