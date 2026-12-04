const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { spawn, spawnSync } = require ('node:child_process');
const { once } = require ('node:events');
const argon2 = require ('argon2');

test ('authenticated API serves snapshots, union trees and rejects invalid queries', { timeout: 30000 }, async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-server-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    const config = { httpPort: 0, borg_repo: '/test/repository', borg_backup_log: 'borg.log', data: [{ file: 'api-data-tree.bin', restore: 'restore', enable: true }],
        auth: { test: { pwd: await argon2.hash ('password') } }, max_cache_entries: 10, max_status_entries: 10 };
    const configSource = '({...' + JSON.stringify (config) + ', hook_poststartup(app, server) { console.log("TEST_PORT=" + server.address().port); }})';
    await fs.writeFile (path.join (dir, 'config.js'), configSource);
    await fs.writeFile (path.join (dir, 'borg.log'), 'legacy start\n');
    const filename = '2024-01-01-120000.json';
    await fs.writeFile (path.join (dir, filename), [{ type: '-', path: 'dir/file', size: 5, isomtime: '2024-01-01T12:00:00' },
        { type: '-', path: 'dir/sub dir/deep', size: 3, isomtime: '2024-01-01T12:00:00' }].map (entry => JSON.stringify (entry)).join ('\n') + '\n');
    const build = spawnSync (process.execPath, [path.resolve (__dirname, '../tree.js'), '-c', '-m', 'api-data-tree.bin', '+' + filename], { cwd: dir, encoding: 'utf8' });
    assert.equal (build.status, 0, build.stderr);
    await fs.mkdir (path.join (dir, 'log'));
    await fs.mkdir (path.join (dir, 'bin'));
    const fakeBorg = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const pattern = args[args.indexOf('--patterns-from') + 1];
fs.writeFileSync(path.basename(pattern) + '.json', JSON.stringify({args, patterns: fs.readFileSync(pattern, 'utf8'), patternMode: fs.statSync(pattern).mode & 0o777, patternDirMode: fs.statSync(path.dirname(pattern)).mode & 0o777, passphraseDigest: require('node:crypto').createHash('sha256').update(process.env.BORG_PASSPHRASE || '').digest('hex')}));
process.stdout.write('restored entry\\n');
process.stderr.write('diagnostic entry\\n');
const marker = path.join(process.env.BORG_TEST_ROOT, 'fail-next');
if (fs.existsSync(marker)) { fs.unlinkSync(marker); process.exitCode = 2; }
const hold = path.join(process.env.BORG_TEST_ROOT, 'hold-restores');
// The marker holds restores whose repository argument contains its text (all, if empty).
if (fs.existsSync(hold) && args.at(-1).includes(fs.readFileSync(hold, 'utf8'))) {
  fs.writeFileSync(path.join(process.env.BORG_TEST_ROOT, 'restore-blocked'), '');
  const timer = setInterval(() => { if (!fs.existsSync(hold)) clearInterval(timer); }, 10);
}
`;
    await fs.writeFile (path.join (dir, 'bin/borg'), fakeBorg, { mode: 0o755 });
    const child = spawn (process.execPath, [path.resolve (__dirname, '../server.js')], { cwd: dir, env: { ...process.env, PATH: path.join (dir, 'bin') + path.delimiter + process.env.PATH, BORG_TEST_ROOT: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after (async () => { child.kill (); if (child.exitCode === null) await once (child, 'exit'); });
    let output = '', errors = '';
    child.stderr.on ('data', chunk => { errors += chunk; });
    const port = await new Promise ((resolve, reject) => {
        child.on ('error', reject);
        child.on ('exit', code => reject (Error (`server exited ${code}: ${errors}`)));
        child.stdout.on ('data', chunk => {
            output += chunk;
            const match = output.match (/TEST_PORT=(\d+)/);
            if (match && output.includes ('All data opened successfully')) resolve (Number (match[1]));
        });
    });
    const url = 'http://127.0.0.1:' + port;
    assert.equal ((await fetch (url + '/api/data/api/?archive=1')).status, 401);
    const headers = { Authorization: 'Basic ' + Buffer.from ('test:password').toString ('base64') };
    const request = route => fetch (url + route, { headers });
    assert.deepEqual (await (await request ('/api/archives/api')).json (), [null, '2024-01-01-120000']);
    const snapshot = await (await request ('/api/data/api/?archive=1')).json ();
    assert.deepEqual (Object.keys (snapshot.c), ['/dir']);
    assert.equal (snapshot.c['/dir'].a, undefined);
    assert.equal (snapshot.c['/dir'].o, undefined);
    const nested = await (await request ('/api/data/api/dir?archive=1')).json ();
    assert.equal (nested.c.file.s, 5);
    // Multi-segment paths reach the handler as one path, in both views.
    assert.equal ((await (await request ('/api/data/api/dir/sub%20dir?archive=1')).json ()).c.deep.s, 3);
    assert.equal ((await (await request ('/api/data/api/dir/sub%20dir/')).json ()).c.deep.s, 3);
    const union = await (await request ('/api/data/api/')).json ();
    assert.deepEqual (union.c['/dir'].a, [-1]);
    for (const query of ['archive=0', 'archive=2', 'archive=nope', 'archive=1&cursor=-1', 'archive=1&cursor=1.2']) {
        assert.equal ((await request ('/api/data/api/?' + query)).status, 400);
    }
    assert.equal ((await request ('/api/data/api/missing?archive=1')).status, 404);
    // The single-page UI, its scripts and fonts are served without authentication; the pages it replaced redirect to it.
    const shell = await fetch (url + '/');
    assert.match (await shell.text (), /<div id="app"><\/div>/);
    for (const file of ['/app/main.js', '/app/styles.css', '/vendor/preact/preact.mjs', '/fonts/archivo.css']) assert.equal ((await fetch (url + file)).status, 200, file);
    const location = async route => (await fetch (url + route, { redirect: 'manual' })).headers.get ('location');
    assert.equal (await location ('/listing.html?backup=api'), '/#/restore/api');
    assert.equal (await location ('/listing.html?backup=a%20b&view=archive'), '/#/restore/a%20b?mode=one');
    assert.equal (await location ('/login.html?next=%2Fadmin-access.html'), '/?next=%2Fadmin-access.html');
    assert.equal (await location ('/login.html'), '/');
    // The web UI signs in once and then uses the session cookie.
    const ui = { 'X-Requested-With': 'borg-webgui' };
    assert.equal ((await fetch (url + '/api/status', { headers: ui })).headers.get ('www-authenticate'), null);
    const signIn = await fetch (url + '/api/session', { method: 'POST', headers: { ...ui, 'Content-Type': 'application/json' }, body: JSON.stringify ({ user: 'test', password: 'password' }) });
    assert.equal (signIn.status, 200);
    const sessionCookie = signIn.headers.get ('set-cookie').split (';')[0];
    assert.equal ((await (await fetch (url + '/api/archives/api', { headers: { ...ui, Cookie: sessionCookie } })).json ()).length, 2);
    // Restores requested in the browser arrive on the event stream; cookie writes need the UI header.
    const live = new AbortController ();
    t.after (() => { live.abort (); });
    const eventStream = await fetch (url + '/api/events', { headers: { Accept: 'text/event-stream', Cookie: sessionCookie }, signal: live.signal });
    assert.equal (eventStream.headers.get ('content-type'), 'text/event-stream; charset=utf-8');
    const cookieRestore = headers => fetch (url + '/api/restore/api', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, ...headers },
        body: JSON.stringify ({ archive: '2024-01-01-120000', list: ['dir/file'] }) });
    assert.equal ((await cookieRestore ({})).status, 403);
    const restoreHandle = await (await cookieRestore (ui)).json ();
    let streamed = '';
    for await (const chunk of eventStream.body) {
        streamed += Buffer.from (chunk).toString ();
        if (streamed.includes ('"handle":"' + restoreHandle + '","state":"done"')) break;
    }
    live.abort ();
    const post = body => fetch (url + '/api/restore/api', { method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify (body) });
    for (const body of [null, {}, [], { archive: 1, list: ['file'] },
        { archive: '2024-01-01-120000', list: [] }, { archive: '2024-01-01-120000', list: [1] },
        { archive: '2024-01-01-120000', list: ['file\n+pp:other'] }]) {
        assert.equal ((await post (body)).status, 400);
    }
    assert.equal ((await post ({ archive: 'missing', list: ['dir/file'] })).status, 404);
    for (const query of ['archive[]=1', 'archive=1&archive=1', 'archive=1&cursor[]=0']) {
        assert.equal ((await request ('/api/data/api/?' + query)).status, 400);
    }
    const waitForOutput = marker => new Promise ((resolve, reject) => {
        const check = () => {
            if (output.includes (marker)) { child.stdout.off ('data', check); resolve (); }
        };
        child.once ('exit', code => { reject (Error ('Server exited: ' + code + errors)); });
        child.stdout.on ('data', check);
        check ();
    });
    // A failed Borg process must finish its queue entry and allow the next restore.
    await fs.writeFile (path.join (dir, 'fail-next'), '');
    const failed = await (await post ({ archive: '2024-01-01-120000', list: ['dir/file'] })).json ();
    const succeeded = await (await post ({ archive: '2024-01-01-120000', list: ['dir/'] })).json ();
    await waitForOutput ('Finished restore process ' + failed);
    await waitForOutput ('Finished restore process ' + succeeded);
    const status = await (await fetch (url + '/api/status', { headers })).json ();
    assert.equal (status.state.find (entry => entry.handle === failed).state, 'err');
    const done = status.state.find (entry => entry.handle === succeeded);
    assert.equal (done.state, 'done');
    // Each request restores into its own folder, named after the requesting account.
    const restored = path.join (dir, 'restore/2024-01-01-120000/test-' + succeeded);
    assert.equal (done.info, 'finished restoring 2 entries into ' + restored);
    const invocation = JSON.parse (await fs.readFile (path.join (restored, 'borg-restore-' + succeeded + '.patterns.json'), 'utf8'));
    assert.equal (invocation.args.at (-1), '/test/repository::api-2024-01-01-120000');
    assert.equal (invocation.patternMode, 0o600);
    assert.equal (invocation.patternDirMode, 0o700);
    await assert.rejects (fs.access (invocation.args[invocation.args.indexOf ('--patterns-from') + 1]));
    assert.ok (invocation.patterns.includes ('+pp:dir/\n'));
    assert.ok (invocation.patterns.endsWith ('!*\n'));
    for (const handle of [failed, succeeded]) {
        await assert.rejects (fs.access ('/tmp/borg-restore-' + handle + '.patterns'));
        const log = await fs.readFile (path.join (dir, 'log', handle + '.log'), 'utf8');
        assert.equal ((await fs.stat (path.join (dir, 'log', handle + '.log'))).mode & 0o777, 0o600);
        assert.ok (log.includes ('diagnostic entry'));
        assert.ok (log.includes ('lines 2'));
    }
    // A missing Borg executable must also produce an error status and clean up.
    await fs.rename (path.join (dir, 'bin/borg'), path.join (dir, 'bin/borg-disabled'));
    const missing = await (await post ({ archive: '2024-01-01-120000', list: ['dir/file'] })).json ();
    await waitForOutput ('Finished restore process ' + missing);
    const missingStatus = await (await fetch (url + '/api/status', { headers })).json ();
    assert.equal (missingStatus.state.find (entry => entry.handle === missing).state, 'err');
    await assert.rejects (fs.access ('/tmp/borg-restore-' + missing + '.patterns'));
    const reloaded = waitForOutput ('re-loaded config');
    await fs.writeFile (path.join (dir, 'config.js.new'), configSource.replace ('"max_status_entries":10', '"max_status_entries":20')
        .replace ('"auth":', '"client_config":{"max_restore_entries_trivial":7},"auth":'));
    await fs.rename (path.join (dir, 'config.js.new'), path.join (dir, 'config.js'));
    await reloaded;
    assert.equal ((await (await fetch (url + '/api/status', { headers })).json ()).config.max_restore_entries_trivial, 7);
    const pages = await Promise.all (Array.from ({ length: 6 }, () => request ('/api/data/api/dir?archive=1').then (res => res.json ())));
    assert.ok (pages.every (page => page.c.file.s === 5));
    // Backup browsing and restoration are separate grants; the real server must enforce both.
    const adminConfig = await (await request ('/api/admin/configuration')).json ();
    const readerPassword = 'reader-long-password';
    const userResponse = await fetch (url + '/api/admin/users/reader', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json', 'X-Borg-Admin': '1' },
        body: JSON.stringify ({ revision: adminConfig.revision, user: { id: 'reader', password: readerPassword, enabled: true, admin: false, grants: [{ backup: 'api', browse: true, restore: false, run: false }] } }) });
    assert.equal (userResponse.status, 200);
    const readerHeaders = { Authorization: 'Basic ' + Buffer.from ('reader:' + readerPassword).toString ('base64') };
    assert.equal ((await fetch (url + '/api/data/api/?archive=1', { headers: readerHeaders })).status, 200);
    assert.equal ((await fetch (url + '/api/data/other/?archive=1', { headers: readerHeaders })).status, 403);
    assert.equal ((await fetch (url + '/api/restore/api', { method: 'POST', headers: { ...readerHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify ({ archive: '2024-01-01-120000', list: ['dir/file'] }) })).status, 403);
    const readerStatus = await (await fetch (url + '/api/status', { headers: readerHeaders })).json ();
    assert.equal (readerStatus.state.length, 0);
    assert.equal ((await fetch (url + '/log/' + succeeded + '.log', { headers: readerHeaders })).status, 403);

    // Prototype-shaped IDs are legitimate, and repository changes must hide an old index.
    const managedDirectory = path.join (dir, 'data/managed');
    await fs.mkdir (managedDirectory, { recursive: true });
    const managedFile = path.join (managedDirectory, 'constructor-data-tree.bin');
    const managedBuild = spawnSync (process.execPath, [path.resolve (__dirname, '../tree.js'), '-c', '-m', managedFile, '+' + filename], { cwd: dir, encoding: 'utf8' });
    assert.equal (managedBuild.status, 0, managedBuild.stderr);
    const { repositoryIdentity } = require ('../dist/backup-repository');
    await fs.writeFile (managedFile + '.repository.json', JSON.stringify ({ version: 1, repository: repositoryIdentity (path.join (dir, 'repo-a')) }));
    let managedConfig = await (await request ('/api/admin/configuration')).json ();
    let managedBackup = { id: 'constructor', name: 'Prototype name', mode: 'local', repository: './repo-a', sources: ['/source'], index: true };
    const putManaged = backup => fetch (url + '/api/admin/backups/constructor', { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json', 'X-Borg-Admin': '1' }, body: JSON.stringify ({ revision: managedConfig.revision, backup }) });
    assert.equal ((await putManaged (managedBackup)).status, 200);
    assert.equal ((await (await fetch (url + '/api/status', { headers })).json ()).backups.constructor, 1);
    assert.equal ((await request ('/api/data/constructor/')).status, 200);
    managedConfig = await (await request ('/api/admin/configuration')).json ();
    managedBackup = { ...managedConfig.backups[0], repository: './repo-b' };
    assert.equal ((await putManaged (managedBackup)).status, 200);
    assert.equal ((await request ('/api/data/constructor/')).status, 404);
    assert.equal (Object.hasOwn ((await (await fetch (url + '/api/status', { headers })).json ()).backups, 'constructor'), false);

    // Queued restores retain their original repository, destination and credentials.
    await fs.rename (path.join (dir, 'bin/borg-disabled'), path.join (dir, 'bin/borg'));
    const adminWrite = (route, body) => fetch (url + '/api/admin' + route, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json', 'X-Borg-Admin': '1' }, body: JSON.stringify (body) });
    let snapshotConfig = await (await request ('/api/admin/configuration')).json ();
    assert.equal ((await adminWrite ('/credentials/snapshot', { revision: snapshotConfig.revision, credential: { id: 'snapshot', name: 'Snapshot', passphrase: 'snapshot-secret-A' } })).status, 200);
    snapshotConfig = await (await request ('/api/admin/configuration')).json ();
    const snapshotBackup = { ...snapshotConfig.backups[0], repository: './repo-a', restoreDirectory: './snapshots-a', credentialId: 'snapshot' };
    assert.equal ((await adminWrite ('/backups/constructor', { revision: snapshotConfig.revision, backup: snapshotBackup })).status, 200);
    await fs.writeFile (path.join (dir, 'hold-restores'), 'repo-a');
    const blocked = new Promise (resolve => {
        const watcher = require ('node:fs').watch (dir, (_event, filename) => { if (filename === 'restore-blocked') { watcher.close (); resolve (); } });
    });
    // Restores of one repository run one after another; the blocker keeps the second one waiting.
    const postConstructor = async () => (await fetch (url + '/api/restore/constructor', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify ({ archive: '2024-01-01-120000', list: ['dir/file'] }) })).json ();
    const blocker = await postConstructor ();
    await blocked;
    const queued = await postConstructor ();
    const queuedStatus = await (await fetch (url + '/api/status', { headers })).json ();
    assert.equal (queuedStatus.state.find (item => item.handle === queued).state, 'wait');
    assert.equal (queuedStatus.state.find (item => item.handle === queued).info, 'Queued until restore ' + blocker + ' (test) has finished');
    // A restore from another repository does not wait for that lane.
    const parallel = await (await post ({ archive: '2024-01-01-120000', list: ['dir/file'] })).json ();
    await waitForOutput ('Finished restore process ' + parallel);
    // Many legacy log lines while a restore waits must neither drop it nor stall the server.
    const statusUntil = async predicate => {
        for (let attempt = 0; attempt < 200; attempt++) {
            const current = await (await fetch (url + '/api/status', { headers })).json ();
            if (predicate (current.state)) return current.state;
            await new Promise (resolve => { setTimeout (resolve, 25); });
        }
        throw Error ('Status condition not reached');
    };
    await fs.appendFile (path.join (dir, 'borg.log'), Array.from ({ length: 40 }, (_, index) => 'legacy line ' + index + '\n').join (''));
    let legacyState = await statusUntil (state => state.some (item => item.info === 'legacy line 39'));
    assert.equal (legacyState.find (item => item.handle === queued).state, 'wait');
    // Legacy lines are trimmed to max_status_entries; restore jobs are listed separately from the job store.
    assert.equal (legacyState.filter (item => item.handle === null).length, 20);
    assert.ok (legacyState.some (item => item.handle === blocker));
    // Rotation: the new file is read from its start, the old lines are not read again.
    await fs.rename (path.join (dir, 'borg.log'), path.join (dir, 'borg.log.1'));
    await fs.writeFile (path.join (dir, 'borg.log'), 'rotated line\n');
    legacyState = await statusUntil (state => state.some (item => item.info === 'rotated line'));
    assert.equal (legacyState.filter (item => item.info === 'legacy line 39').length, 1);
    snapshotConfig = await (await request ('/api/admin/configuration')).json ();
    assert.equal ((await adminWrite ('/credentials/snapshot', { revision: snapshotConfig.revision, credential: { id: 'snapshot', name: 'Snapshot', passphrase: 'snapshot-secret-B' } })).status, 200);
    snapshotConfig = await (await request ('/api/admin/configuration')).json ();
    assert.equal ((await adminWrite ('/backups/constructor', { revision: snapshotConfig.revision, backup: { ...snapshotBackup, repository: './repo-b', restoreDirectory: './snapshots-b' } })).status, 200);
    await fs.rm (path.join (dir, 'hold-restores'));
    await waitForOutput ('Finished restore process ' + blocker);
    await waitForOutput ('Finished restore process ' + queued);
    const queuedInvocation = JSON.parse (await fs.readFile (path.join (dir, 'snapshots-a/constructor/2024-01-01-120000/test-' + queued + '/borg-restore-' + queued + '.patterns.json'), 'utf8'));
    assert.equal (queuedInvocation.args.at (-1), path.join (dir, 'repo-a') + '::constructor-2024-01-01-120000');
    assert.equal (queuedInvocation.passphraseDigest, require ('node:crypto').createHash ('sha256').update ('snapshot-secret-A').digest ('hex'));
    const queuedLog = await fs.readFile (path.join (dir, 'log/' + queued + '.log'), 'utf8');
    assert.equal (queuedLog.includes ('snapshot-secret-A'), false);
    assert.equal (queuedLog.includes ('snapshot-secret-B'), false);

});
