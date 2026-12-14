const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const path = require ('node:path');
const os = require ('node:os');
const { execFile, spawnSync } = require ('node:child_process');
const { promisify } = require ('node:util');
const { ManagementStore } = require ('../dist/config/management-store');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { createBackupExecutor } = require ('../dist/backup/backup-engine');
const { StateStore } = require ('../dist/state/state-store');
const { seed } = require ('./v2');

const runFile = promisify (execFile);
// Node may inherit the original environment when env is omitted, bypassing our temporary Borg directories.
const borg = (bin, args, options) => runFile (bin, args, { env: process.env, ...options });
const version = spawnSync ('borg', ['--version'], { encoding: 'utf8' });
const hasBorg1 = version.status === 0 && /^borg 1\./.test (version.stdout);

test ('Borg 1 writes independent archives and durable statistics for manual and scheduled destinations', {
    skip: hasBorg1 ? false : 'Borg 1 is required for the real repository test', timeout: 60000
}, async () => {
    const root = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-real-'));
    const cwd = process.cwd ();
    const previous = process.env;
    process.chdir (root);
    process.env = { ...previous, BORG_BASE_DIR: root, BORG_CACHE_DIR: path.join (root, 'cache') };
    try {
        await fs.mkdir ('source-a');
        await fs.mkdir ('source-b');
        await fs.writeFile ('source-a/first.txt', 'first source\n');
        await fs.writeFile ('source-a/excluded.tmp', 'exclude me\n');
        await fs.writeFile ('source-b/second.txt', 'second source\n');
        await fs.mkdir ('source-a/sibling-repository');
        for (const repo of ['daily', 'source-a/sibling-repository/offsite', 'secondary']) await borg ('borg', ['init', '--encryption=none', path.join (root, repo)]);
        const store = await ManagementStore.open (path.join (root, 'etc'));
        const plan = (id, repository, source, options = {}) => ({
            id, name: id, repository: path.join (root, repository), sourceId: 'group-' + source, sourceName: source,
            mode: 'local', sources: [path.join (root, source)], templates: [], exclusions: ['*.tmp'],
            index: false, ...options
        });
        const schedule = { timezone: 'UTC', times: ['03:00'] };
        await seed (store, { backups: [
            plan ('primary', 'daily', 'source-a'),
            plan ('offsite', 'source-a/sibling-repository/offsite', 'source-a', { enabled: true, schedule }),
            plan ('missing', 'absent', 'source-b', { enabled: true, schedule }),
            plan ('secondary', 'secondary', 'source-b', { enabled: true, schedule })
        ] });
        const directory = path.join (root, 'var');
        const state = await StateStore.open (directory);
        const service = new BackupService (store, state, createBackupExecutor ());
        await service.enqueue ('primary');
        const due = new Date ('2026-11-25T03:00:05Z');
        await Promise.all ([service.tick (due), service.tick (due)]);
        await service.idle ();
        state.close ();
        const reopenedState = await StateStore.open (directory);
        const reopened = new BackupService (store, reopenedState, createBackupExecutor ());
        await reopened.tick (due);
        await reopened.idle ();
        const runs = reopened.runs ();
        // The repository's deduplicated size comes from `borg create --json`.
        const size = reopenedState.repositoryStatus ('primary', path.join (root, 'daily')).sizeBytes;
        reopenedState.close ();
        assert.ok (size > 0, 'repository size recorded');
        assert.equal (runs.length, 4);
        for (const [id, repo, expectedFile] of [['primary', 'daily', 'first.txt'], ['offsite', 'source-a/sibling-repository/offsite', 'first.txt'], ['secondary', 'secondary', 'second.txt']]) {
            const run = runs.find (entry => entry.destinationId === id);
            assert.equal (run.state, 'done', await fs.readFile ('log/backups/' + run.id + '.log', 'utf8'));
            assert.equal (run.origin, id === 'primary' ? 'manual' : 'scheduled');
            assert.equal (run.statistics.files, 1);
            assert.ok (run.statistics.originalBytes > 0);
            assert.ok (run.statistics.compressedBytes > 0);
            assert.ok (run.statistics.deduplicatedBytes > 0);
            const { stdout } = await borg ('borg', ['list', '--json', path.join (root, repo)]);
            assert.deepEqual (JSON.parse (stdout).archives.map (archive => archive.name), [run.archive]);
            const listing = await borg ('borg', ['list', '--json-lines', path.join (root, repo) + '::' + run.archive]);
            const files = listing.stdout.trim ().split ('\n').map (line => JSON.parse (line)).filter (entry => entry.type === '-');
            assert.deepEqual (files.map (entry => path.basename (entry.path)), [expectedFile]);
            const log = await fs.readFile ('log/backups/' + run.id + '.log', 'utf8');
            assert.match (log, /Borg create exit code: 0/);
            assert.match (log, /Borg prune exit code: 0/);
        }
        assert.equal (runs.find (entry => entry.destinationId === 'missing').state, 'error');
        // Each repository records the ID Borg reported for it.
        for (const [id, repo] of [['primary', 'daily'], ['secondary', 'secondary']]) {
            const { stdout } = await borg ('borg', ['info', '--json', path.join (root, repo)]);
            assert.equal (store.snapshot ().repositories.find (repository => repository.id === id).borgId, JSON.parse (stdout).repository.id);
        }
        assert.equal (store.snapshot ().repositories.find (repository => repository.id === 'missing').borgId, undefined);
    } finally {
        process.chdir (cwd);
        process.env = previous;
        await fs.rm (root, { recursive: true, force: true });
    }
});

test ('Borg 1 lock timeouts from an outside program are recognized, attributed and retried', {
    skip: hasBorg1 ? false : 'Borg 1 is required for the real repository test', timeout: 60000
}, async () => {
    const { randomUUID } = require ('node:crypto');
    const { spawn } = require ('node:child_process');
    const { planOf } = require ('./v2');
    const root = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-real-lock-'));
    const cwd = process.cwd ();
    const previous = process.env;
    process.chdir (root);
    process.env = { ...previous, BORG_BASE_DIR: root, BORG_CACHE_DIR: path.join (root, 'cache') };
    try {
        await fs.mkdir ('source');
        await fs.writeFile ('source/file.txt', 'content\n');
        const repository = path.join (root, 'repo');
        await borg ('borg', ['init', '--encryption=none', repository]);
        // Hold the real lock until the executor reports its first timeout, even on a slow runner.
        const holder = spawn ('borg', ['with-lock', repository, 'sh', '-c',
            'echo ready; i=0; while [ ! -e release ] && [ "$i" -lt 600 ]; do sleep 0.05; i=$((i+1)); done'],
            { stdio: ['ignore', 'pipe', 'inherit'], env: process.env });
        const holderExited = new Promise (resolve => { holder.once ('exit', resolve); });
        await new Promise ((resolve, reject) => {
            holder.stdout.once ('data', resolve);
            holder.once ('error', reject);
            holder.once ('exit', () => { reject (Error ('Borg did not acquire the test lock')); });
        });
        const reports = [];
        const execute = createBackupExecutor (undefined, { lockWaitSeconds: () => 1, retryDelaysMs: [1500] });
        const destination = planOf ({ id: 'lock', name: 'Lock', mode: 'local', repository, sources: [path.join (root, 'source')], templates: [], index: false });
        const run = { id: randomUUID (), archive: 'lock-2026-12-03-030000' };
        assert.equal (await execute ({ kind: 'backup', destination }, run, new AbortController ().signal, { report: update => {
            reports.push (update);
            if (update.state === 'waiting') require ('node:fs').writeFileSync ('release', '');
        } }), 0);
        await holderExited;
        const waiting = reports.find (update => update.state === 'waiting');
        assert.ok (waiting, 'the run reported waiting for the outside lock');
        assert.match (waiting.message, /locked by a program outside this server \(exclusive lock held by .+ process \d+\)/);
        assert.ok (Date.parse (waiting.retryAt) > Date.parse (waiting.waitingSince));
        const { stdout } = await borg ('borg', ['list', '--short', repository]);
        assert.deepEqual (stdout.trim ().split ('\n'), ['lock-2026-12-03-030000']);
    } finally {
        process.chdir (cwd);
        process.env = previous;
        await fs.rm (root, { recursive: true, force: true });
    }
});

test ('Borg 1 checks repositories (a damaged segment is a failed check) and exports repository keys', {
    skip: hasBorg1 ? false : 'Borg 1 is required for the real repository test', timeout: 60000
}, async () => {
    const { randomUUID } = require ('node:crypto');
    const { exportKey } = require ('../dist/backup/maintenance');
    const root = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-real-check-'));
    const cwd = process.cwd ();
    const previous = process.env;
    process.chdir (root);
    process.env = { ...previous, BORG_BASE_DIR: root, BORG_CACHE_DIR: path.join (root, 'cache') };
    try {
        await fs.mkdir ('source');
        await fs.writeFile ('source/file.txt', 'content\n'.repeat (1000));
        const location = path.join (root, 'repo');
        const credential = { id: 'key', name: 'Key', passphrase: 'real-check-secret' };
        await borg ('borg', ['init', '--encryption=repokey-blake2', location], { env: { ...process.env, BORG_PASSPHRASE: credential.passphrase } });
        await borg ('borg', ['create', location + '::check-2026-12-01-030000', 'source'], { env: { ...process.env, BORG_PASSPHRASE: credential.passphrase } });
        const repository = { id: 'repo', name: 'Repository', location, compact: false, credential };
        const execute = createBackupExecutor ();
        const check = async () => execute ({ kind: 'check', repository, verifyData: true }, { id: randomUUID () }, new AbortController ().signal);
        assert.equal (await check (), 0);
        const exported = await exportKey (repository);
        assert.match (exported.key, /^BORG_KEY [0-9a-f]{64}\n/);
        // Without a passphrase a repokey can be exported, but it stays encrypted.
        assert.ok ('key' in await exportKey ({ ...repository, credential: undefined }));
        await borg ('borg', ['init', '--encryption=none', path.join (root, 'plain')]);
        assert.match ((await exportKey ({ ...repository, location: path.join (root, 'plain') })).error, /not available for unencrypted repositories/);
        // Damage the newest data segment: Borg reports problems with exit code 1.
        const segments = (await fs.readdir (path.join (location, 'data/0'))).map (Number).sort ((a, b) => a - b);
        const handle = await fs.open (path.join (location, 'data/0', String (segments.at (-2))), 'r+');
        await handle.write (Buffer.from ('garbage'), 0, 7, 100);
        await handle.close ();
        const id = randomUUID ();
        assert.equal (await execute ({ kind: 'check', repository, verifyData: false }, { id }, new AbortController ().signal), 1);
        assert.match (await fs.readFile ('log/backups/' + id + '.log', 'utf8'), /errors found/);
    } finally {
        process.chdir (cwd);
        process.env = previous;
        await fs.rm (root, { recursive: true, force: true });
    }
});

test ('Borg 1 exports a selection as a tar file with the restore patterns', {
    skip: hasBorg1 ? false : 'Borg 1 is required for the real repository test', timeout: 60000
}, async t => {
    const express = require ('express');
    const { planOf } = require ('./v2');
    const { Downloads } = require ('../dist/restore/download');
    const { RepositoryLocks } = require ('../dist/backup/repository-lock');
    const root = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-real-tar-'));
    const cwd = process.cwd ();
    const previous = process.env;
    process.chdir (root);
    process.env = { ...previous, BORG_BASE_DIR: root, BORG_CACHE_DIR: path.join (root, 'cache') };
    t.after (async () => { process.chdir (cwd); process.env = previous; await fs.rm (root, { recursive: true, force: true }); });
    for (const file of ['srv/www/index.html', 'srv/www/css/site.css', 'srv/other/secret.txt', 'etc/hosts', 'etc/passwd']) {
        await fs.mkdir (path.dirname (file), { recursive: true });
        await fs.writeFile (file, 'content of ' + file + '\n');
    }
    const location = path.join (root, 'repo');
    const credential = { id: 'key', name: 'Key', passphrase: 'real-tar-secret' };
    const env = { ...process.env, BORG_PASSPHRASE: credential.passphrase };
    await borg ('borg', ['init', '--encryption=repokey-blake2', location], { env });
    await borg ('borg', ['create', location + '::web-2026-12-01-030000', 'srv', 'etc'], { env });
    const state = await StateStore.open (path.join (root, 'var'));
    t.after (() => { state.close (); });
    const downloads = new Downloads (state, new RepositoryLocks ());
    const plan = planOf ({ id: 'web', name: 'Web', mode: 'local', repository: location, sources: ['/srv'] }, credential);
    const app = express ();
    app.get ('/tar', (_req, res, next) => { downloads.serve (res, { plan, archive: '2026-12-01-030000', list: ['srv/www/', 'etc/hosts'], user: 'alice' }).catch (next); });
    const server = app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    t.after (() => new Promise (resolve => { server.close (resolve); }));
    const response = await fetch ('http://127.0.0.1:' + server.address ().port + '/tar');
    assert.equal (response.status, 200);
    await fs.writeFile ('download.tar', Buffer.from (await response.arrayBuffer ()));
    const listing = spawnSync ('tar', ['-tf', 'download.tar'], { encoding: 'utf8' });
    assert.equal (listing.status, 0, listing.stderr);
    assert.deepEqual (listing.stdout.trim ().split ('\n').map (entry => entry.replace (/\/$/, '')).sort (),
        ['etc', 'etc/hosts', 'srv', 'srv/www', 'srv/www/css', 'srv/www/css/site.css', 'srv/www/index.html']);
    await fs.mkdir ('extracted');
    assert.equal (spawnSync ('tar', ['-xf', 'download.tar', '-C', 'extracted']).status, 0);
    assert.equal (await fs.readFile ('extracted/srv/www/css/site.css', 'utf8'), 'content of srv/www/css/site.css\n');
    for (let i = 0; i < 100 && state.jobs ({ kinds: ['download'], limit: 1 })[0]?.state !== 'done'; i++) await new Promise (resolve => { setTimeout (resolve, 10); });
    const [job] = state.jobs ({ kinds: ['download'], limit: 1 });
    assert.deepEqual ([job.state, job.details.bytes], ['done', (await fs.stat ('download.tar')).size]);
});
