const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { randomUUID } = require ('node:crypto');
const { createBackupExecutor, createArguments, pruneArguments, pullInvocation } = require ('../dist/backup/backup-engine');
const { planOf } = require ('./v2');
const { RedactingStream } = require ('../dist/backup/backup-process');
const DBuffer = require ('../src/bot/dbuffer');
const { browseArchive } = require ('../dist/restore/archive-browse');

async function sandbox (t) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-engine-'));
    const cwd = process.cwd (), previous = { ...process.env };
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); process.env = previous; await fs.rm (dir, { recursive: true, force: true }); });
    await fs.mkdir ('bin'); await fs.mkdir ('etc');
    await fs.writeFile ('etc/server.json', JSON.stringify ({ data: [] }));
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + process.env.PATH;
    process.env.TEST_ENGINE_ROOT = dir;
    await fs.writeFile ('bin/borg', `#!/usr/bin/env node
const fs = require('node:fs');
const root = process.env.TEST_ENGINE_ROOT;
const args = process.argv.slice(2), op = args[0];
if (op === '--version') { console.log('borg 1.4.5'); process.exit(0); }
fs.appendFileSync(root + '/commands.jsonl', JSON.stringify({args}) + '\\n');
if (op === 'serve') { process.stdin.pipe(process.stdout); }
else if (op === 'list' && args.includes('--json-lines')) console.log(JSON.stringify({type:'-',path:process.env.TEST_LIST_PATH || 'dir/file',size:7,isomtime:'2026-10-30T00:00:00'}));
else if (op === 'list') console.log(JSON.stringify({archives:[{name:(process.env.TEST_LIST_PREFIX || 'source') + '-2026-10-30-030000'}]}));
else if (op === 'create' && process.env.TEST_REPO_ID) console.log(JSON.stringify({repository:{id:process.env.TEST_REPO_ID},archive:{stats:{nfiles:3,original_size:30,compressed_size:20,deduplicated_size:10}}}));
else if (op === 'create' && process.env.TEST_CREATE_LOCKED && !fs.existsSync(root + '/locked-once')) {
  // Borg's --log-json error for a lock held elsewhere; only the msgid says so.
  fs.writeFileSync(root + '/locked-once', '');
  process.stderr.write(JSON.stringify({type: 'log_message', time: 1796354474.85, message: 'repository busy', levelname: 'ERROR', name: 'borg.archiver', msgid: 'LockTimeout'}) + '\\n');
  process.exitCode = 2;
}
else {
  if (op === 'create' && process.env.TEST_CREATE_STDERR) process.stderr.write(fs.readFileSync(process.env.TEST_CREATE_STDERR));
  console.log('Borg ' + op + ' ' + (process.env.BORG_PASSPHRASE || ''));
  process.exitCode = Number(process.env['TEST_' + op.toUpperCase() + '_EXIT'] || 0);
}
`, { mode: 0o755 });
    await fs.writeFile ('bin/ssh', `#!/usr/bin/env node
const fs = require('node:fs'), net = require('node:net');
const args = process.argv.slice(2); let input = '';
process.stdin.on('data',chunk => { input += chunk; });
process.stdin.on('end',() => {
  fs.writeFileSync(process.env.TEST_ENGINE_ROOT + '/ssh.json',JSON.stringify({args,input}));
  const forward = args[args.indexOf('-R') + 1];
  const socket = net.connect(forward.slice(forward.indexOf(':') + 1));
  socket.on('connect',() => socket.write('protocol-test'));
  socket.on('data',chunk => { if(chunk.toString() !== 'protocol-test') process.exitCode=2; socket.end(); });
  socket.on('error',error => { console.error(error.message); process.exitCode=2; });
});
`, { mode: 0o755 });
    return dir;
}
const backup = (extra, credential) => planOf ({ id: 'source', name: 'Source', mode: 'local', repository: '/backup/repo', sources: ['/source path'], index: false, ...extra }, credential);
const job = (destination, kind = 'backup') => ({ kind, destination });
const initialize = (location, credential) => ({ kind: 'initialize', repository: { id: 'repo', name: 'Repository', location, compact: false, credential } });
const run = () => ({ id: randomUUID (), archive: 'source-2026-10-30-030000' });
const commands = async () => (await fs.readFile ('commands.jsonl', 'utf8')).trim ().split ('\n').map (line => JSON.parse (line).args);

test ('command plans quote shell input and scope pruning without shell execution locally', () => {
    const value = backup ({ exclusions: ["*/it's cache"] });
    const args = createArguments (value, 'source-2026-10-30-030000');
    assert.ok (args.includes ("*/it's cache")); assert.equal (args.at (-1), '/source path');
    const prune = pruneArguments (value);
    const archiveMatch = new RegExp ('^' + prune[prune.indexOf ('--glob-archives') + 1] + '$');
    assert.match ('source-2026-10-30-030000', archiveMatch);
    assert.doesNotMatch ('source-other-2026-10-30-030000', archiveMatch);
    const remote = backup ({ mode: 'pull', remote: { host: 'client', user: 'root' }, sources: ["/path with 'quotes' $(touch /bad)"] }, { id: 'key', name: 'Key', passphrase: "safe 'secret'", sshIdentityFile: '/keys/id' });
    const invocation = pullInvocation (remote, run (), '/tmp/socket');
    assert.equal (invocation.args[invocation.args.indexOf ('-i') + 1], '/keys/id');
    assert.ok (invocation.input.includes ("'\\''"));
    // Progress and readable messages come from the remote Borg's stderr, statistics from its stdout.
    for (const flag of ['--json', '--log-json', '--progress', '--show-rc']) {
        assert.ok (args.includes (flag), flag);
        assert.ok (invocation.input.includes (" '" + flag + "' "), flag);
    }
    assert.equal (invocation.args.some (arg => arg.includes ('secret')), false);
    assert.ok (invocation.args.includes ('ExitOnForwardFailure=yes'));
});

test ('streaming log redaction covers secrets split across chunks and UTF-8', async () => {
    const stream = new RedactingStream ('秘密-password'); let text = '';
    stream.on ('data', chunk => { text += chunk.toString (); });
    const bytes = Buffer.from ('before 秘密-password after 秘密-password');
    for (const byte of bytes) stream.write (Buffer.from ([byte]));
    stream.end (); await new Promise (resolve => { stream.on ('end', resolve); });
    assert.equal (text, 'before [redacted] after [redacted]');
});

test ('local create/prune, warning/error exits, encryption initialization and log redaction', async t => {
    await sandbox (t);
    const execute = createBackupExecutor ();
    const secret = { id: 'key', name: 'Key', passphrase: 'super-secret' };
    const first = run ();
    assert.equal (await execute (job (backup ({}, secret)), first, new AbortController ().signal), 0);
    assert.deepEqual ((await commands ()).map (args => args[0]), ['create', 'prune']);
    const log = await fs.readFile ('log/backups/' + first.id + '.log', 'utf8');
    assert.equal (log.includes (secret.passphrase), false); assert.ok (log.includes ('[redacted]'));
    process.env.TEST_CREATE_EXIT = '1'; assert.equal (await execute (job (backup ({}, secret)), run (), new AbortController ().signal), 1);
    const count = (await commands ()).length;
    process.env.TEST_CREATE_EXIT = '2'; assert.equal (await execute (job (backup ({}, secret)), run (), new AbortController ().signal), 2);
    assert.equal ((await commands ()).length, count + 1);
    delete process.env.TEST_CREATE_EXIT;
    assert.equal (await execute (initialize (path.resolve ('repositories/new'), secret), { id: randomUUID () }, new AbortController ().signal), 0);
    assert.ok ((await commands ()).at (-1).includes ('repokey-blake2'));
    await assert.rejects (execute (initialize (path.resolve ('repositories/missing-passphrase')), { id: randomUUID () }, new AbortController ().signal), /passphrase/);
});

test ('pull starts restricted local Borg serve, passes secrets on SSH stdin, prunes locally and cleans sockets', async t => {
    await sandbox (t);
    const current = run ();
    const value = backup ({ mode: 'pull', remote: { host: 'client', user: 'root' } }, { id: 'key', name: 'Key', passphrase: 'pull-secret' });
    const stages = [];
    assert.equal (await createBackupExecutor () (job (value), current, new AbortController ().signal,
        { stage: report => { stages.push (report); } }), 0);
    // Connecting ends when the remote Borg reaches the forwarded repository socket.
    assert.deepEqual (stages.map (report => [report.name, report.finished ?? false, report.exitCode]),
        [['connect', false, undefined], ['connect', true, 0], ['create', false, undefined], ['create', true, 0], ['prune', false, undefined], ['prune', true, 0]]);
    assert.ok (stages.every ((report, index) => index === 0 || stages[index - 1].at <= report.at));
    const ssh = JSON.parse (await fs.readFile ('ssh.json', 'utf8'));
    assert.ok (ssh.input.includes ('pull-secret'));
    assert.equal (ssh.args.join (' ').includes ('pull-secret'), false);
    const serve = (await commands ()).find (args => args[0] === 'serve');
    assert.ok (serve.includes ('--append-only'));
    assert.equal (serve[serve.indexOf ('--restrict-to-repository') + 1], '/backup/repo');
    assert.equal ((await commands ()).at (-1)[0], 'prune');
    const localSocket = ssh.args[ssh.args.indexOf ('-R') + 1].split (':').at (-1);
    await assert.rejects (fs.access (localSocket));
    await assert.rejects (fs.access (path.dirname (localSocket)));
});

test ('successful backups refresh the binary restore index through the real CLI', async t => {
    await sandbox (t); let indexed = false;
    const value = backup ({ index: true });
    assert.equal (await createBackupExecutor (async () => { indexed = true; }) (job (value), run (), new AbortController ().signal), 0);
    assert.equal (indexed, true);
    const db = new DBuffer (await fs.open ('data/managed/source-data-tree.bin', 'r'));
    try {
        const offset = await db.read_header ();
        const listing = await browseArchive ({ db, offset }, 'dir', 1);
        assert.equal (listing.c.file.s, 7);
    } finally { await db.close (); }
    const { indexMatchesRepository } = require ('../dist/backup/backup-index');
    const changed = backup ({ index: true, repository: './different-repo' });
    assert.equal (changed.repository.location, path.resolve ('different-repo'));
    assert.equal (await indexMatchesRepository (changed), false);
    process.env.TEST_LIST_PATH = 'newdir/newfile';
    assert.equal (await createBackupExecutor () (job (changed), run (), new AbortController ().signal), 0);
    assert.equal (await indexMatchesRepository (changed), true);
    const rebuilt = new DBuffer (await fs.open ('data/managed/source-data-tree.bin', 'r'));
    try {
        const offset = await rebuilt.read_header ();
        assert.equal (await browseArchive ({ db: rebuilt, offset }, 'dir', 1), null);
        assert.equal ((await browseArchive ({ db: rebuilt, offset }, 'newdir', 1)).c.newfile.s, 7);
    } finally { await rebuilt.close (); }
});

test ('log sink errors terminate a live command and Unicode outside secrets stays intact', { timeout: 10000 }, async () => {
    const { Writable } = require ('node:stream');
    const { command } = require ('../dist/backup/backup-process');
    const output = new Writable ({ write (_chunk, _encoding, callback) { callback (Error ('disk full')); } });
    await assert.rejects (command (process.execPath, ['-e', 'process.stdout.write("ready");setInterval(()=>process.stdout.write("more"),100);'], output, { signal: new AbortController ().signal }), /disk full/);
    const redacted = new RedactingStream ('abc'); let text = '';
    redacted.on ('data', chunk => { text += chunk.toString (); });
    redacted.write ('😀'); redacted.write ('x'); redacted.end ();
    await new Promise (resolve => { redacted.once ('end', resolve); });
    assert.equal (text, '😀x');
});

test ('cancellation kills descendants even after the process-group leader exits', { timeout: 10000 }, async () => {
    const { PassThrough } = require ('node:stream');
    const { command } = require ('../dist/backup/backup-process');
    const output = new PassThrough (); const controller = new AbortController ();
    let text = '', leader, rescued = false;
    output.on ('data', chunk => {
        text += chunk.toString ();
        leader = Number (/leader:(\d+)/.exec (text)?.[1]);
        if (text.includes ('ready') && !controller.signal.aborted) controller.abort ();
    });
    const rescue = setTimeout (() => {
        rescued = true;
        if (leader) { try { process.kill (-leader, 'SIGKILL'); } catch {} }
    }, 7000); rescue.unref ();
    const grandchild = 'setTimeout(()=>process.stdout.write("ready"),100);setInterval(()=>{},1000);';
    const parent = 'process.stdout.write("leader:"+process.pid+"\\n");require("node:child_process").spawn(process.execPath,["-e",' + JSON.stringify (grandchild) + '],{stdio:["ignore",1,2]});process.exit(0);';
    try {
        assert.equal (await command (process.execPath, ['-e', parent], output, { signal: controller.signal }), 2);
        assert.equal (rescued, false, 'normal cancellation must terminate the orphaned process group');
    } finally { clearTimeout (rescue); output.destroy (); }
});

test ('create logs readable --log-json lines from Borg 1.2.4, reports progress, stages and redacts', async t => {
    await sandbox (t);
    process.env.TEST_CREATE_STDERR = path.resolve (__dirname, 'fixtures/borg-1.2.4-create-warning.jsonl');
    const progress = [], stages = [];
    const current = run ();
    // The passphrase occurs in Borg's warning; it must not reach the log.
    const secret = { id: 'key', name: 'Key', passphrase: 'missing-path' };
    assert.equal (await createBackupExecutor () (job (backup ({ compact: true }, secret)), current, new AbortController ().signal, {
        progress: value => { progress.push (value); }, stage: report => { stages.push (report); }
    }), 0);
    const log = await fs.readFile ('log/backups/' + current.id + '.log', 'utf8');
    assert.ok (log.includes ("\n03:21:08 WARNING [redacted]: [Errno 2] No such file or directory: '[redacted]'\n"), log);
    assert.ok (log.includes ('\n03:21:05 Initializing cache transaction: Reading config\n'));
    assert.ok (log.includes ('\n03:21:08 WARNING terminating with warning status, rc 1\n'));
    // The run took less than a minute: one summary line, at the end.
    assert.deepEqual (log.match (/^.* files, .* read, .* new$/gm), ['03:21:08 1,748 files, 92.9 MB read, 86.9 MB new']);
    assert.equal (log.includes ('archive_progress'), false);
    assert.equal (log.includes ('missing-path'), false);
    assert.equal (progress.length, 12);
    assert.deepEqual (progress.at (-1), { files: 1748, originalBytes: 92880003, compressedBytes: 92885250, deduplicatedBytes: 86884344, path: 'src/sub/g1448', updatedAt: '2026-12-04T03:21:08.139Z' });
    assert.deepEqual (stages.filter (report => report.finished).map (report => [report.name, report.exitCode]), [['create', 0], ['prune', 0], ['compact', 0]]);
});

test ('a LockTimeout msgid from Borg is retried outside the lock even without the usual text', async t => {
    await sandbox (t);
    process.env.TEST_CREATE_LOCKED = '1';
    const reports = [], stages = [];
    const current = run ();
    assert.equal (await createBackupExecutor (undefined, { retryDelaysMs: [10] }) (job (backup ({})), current, new AbortController ().signal, {
        report: update => { reports.push (update); }, stage: report => { stages.push (report); }
    }), 0);
    assert.deepEqual ((await commands ()).map (args => args[0]), ['create', 'create', 'prune']);
    assert.match (reports.find (update => update.state === 'waiting').message, /locked by a program outside this server/);
    assert.deepEqual (stages.filter (report => report.finished).map (report => [report.name, report.exitCode]), [['create', 2], ['create', 0], ['prune', 0]]);
    assert.match (await fs.readFile ('log/backups/' + current.id + '.log', 'utf8'), /\n03:21:14 ERROR repository busy\n/);
});

test ('the first backup records the repository ID; a different repository fails before prune and indexing', async t => {
    await sandbox (t);
    const recorded = [];
    process.env.TEST_REPO_ID = 'a'.repeat (64);
    const statistics = [];
    const context = { recordBorgId: id => { recorded.push (id); }, record: value => { statistics.push (value); } };
    assert.equal (await createBackupExecutor () (job (backup ({})), run (), new AbortController ().signal, context), 0);
    assert.deepEqual (recorded, ['a'.repeat (64)]);
    // Known and matching: nothing to record.
    const known = backup ({});
    known.repository.borgId = 'a'.repeat (64);
    assert.equal (await createBackupExecutor () (job (known), run (), new AbortController ().signal, context), 0);
    assert.equal (recorded.length, 1);
    // Another repository at that location: the archive exists, but nothing is pruned or indexed.
    process.env.TEST_REPO_ID = 'b'.repeat (64);
    const before = (await commands ()).length;
    const replaced = backup ({ index: true });
    replaced.repository.borgId = 'a'.repeat (64);
    const current = run ();
    await assert.rejects (createBackupExecutor () (job (replaced), current, new AbortController ().signal, context),
        /The repository at \/backup\/repo is not the one this definition was created for: Borg reports ID bbbbbbbbbbbb…, recorded was aaaaaaaaaaaa…/);
    assert.deepEqual ((await commands ()).slice (before).map (args => args[0]), ['create']);
    assert.equal (statistics.length, 2);
    assert.match (await fs.readFile ('log/backups/' + current.id + '.log', 'utf8'), /Operation failed: The repository at/);
    await assert.rejects (fs.access ('data/managed/source-data-tree.bin'));
});

test ('an external destination only refreshes its index, into its configured tree file', async t => {
    await sandbox (t);
    const { documentOf } = require ('./v2');
    const { migrateDocument } = require ('../dist/config/management-migrate');
    const { destinationPlan } = require ('../dist/config/destinations');
    const document = migrateDocument (documentOf ([]), { data: [{ file: 'legacy/borg-backup-data-tree.bin', restore: '/restore', enable: true }], borg_repo: '/external/repo' }).document;
    const plan = destinationPlan (document, 'borg-backup');
    assert.equal (plan.origin.type, 'external');
    process.env.TEST_LIST_PREFIX = 'borg-backup';
    let indexed;
    const stages = [];
    assert.equal (await createBackupExecutor (async value => { indexed = value.id; }) (job (plan, 'index'), { id: randomUUID () }, new AbortController ().signal,
        { stage: report => { stages.push (report); } }), 0);
    assert.equal (indexed, 'borg-backup');
    assert.deepEqual ((await commands ()).map (args => args[0]), ['list', 'list']);
    assert.ok ((await commands ()).every (args => args.at (-1).startsWith ('/external/repo')));
    assert.deepEqual (stages.filter (report => report.finished).map (report => report.name), ['index']);
    await fs.access ('legacy/borg-backup-data-tree.bin');
    // Bound to its repository now: the next refresh extends the same file.
    const { indexMatchesRepository } = require ('../dist/backup/backup-index');
    assert.equal (await indexMatchesRepository (plan), true);
});
