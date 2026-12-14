const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { spawn, spawnSync } = require ('node:child_process');
const { once } = require ('node:events');
const argon2 = require ('argon2');

test ('the server migrates legacy settings at startup, serves snapshots and union trees, and restores with snapshotted settings', { timeout: 60000 }, async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-server-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    await fs.mkdir (path.join (dir, 'etc'));
    // A deployment from before configuration version 2: a legacy tree in server.json, grants in management.json.
    await fs.writeFile (path.join (dir, 'etc/server.json'), JSON.stringify ({ httpPort: 0, borg_repo: '/test/repository', borg_backup_log: 'borg.log',
        data: [{ file: 'api-data-tree.bin', restore: 'restore', enable: true }], max_cache_entries: 10, max_status_entries: 10 }));
    await fs.writeFile (path.join (dir, 'etc/management.json'), JSON.stringify ({ version: 1, backups: [], credentials: [],
        users: [{ id: 'test', passwordHash: await argon2.hash ('password'), enabled: true, admin: true, grants: [] }] }));
    const filename = '2024-01-01-120000.json';
    await fs.writeFile (path.join (dir, filename), [{ type: '-', path: 'dir/file', size: 5, isomtime: '2024-01-01T12:00:00' },
        { type: '-', path: 'dir/sub dir/deep', size: 3, isomtime: '2024-01-01T12:00:00' }].map (entry => JSON.stringify (entry)).join ('\n') + '\n');
    const build = spawnSync (process.execPath, [path.resolve (__dirname, '../src/bot/tree.js'), '-c', '-m', 'api-data-tree.bin', '+' + filename], { cwd: dir, encoding: 'utf8' });
    assert.equal (build.status, 0, build.stderr);
    await fs.mkdir (path.join (dir, 'log'));
    await fs.mkdir (path.join (dir, 'bin'));
    const fakeBorg = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('borg 1.4.5'); process.exit(0); }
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
    const child = spawn (process.execPath, [path.resolve (__dirname, '../dist/server.js')], { cwd: dir, env: { ...process.env, PATH: path.join (dir, 'bin') + path.delimiter + process.env.PATH, BORG_TEST_ROOT: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after (async () => { child.kill (); if (child.exitCode === null) await once (child, 'exit'); });
    let output = '', errors = '';
    child.stderr.on ('data', chunk => { errors += chunk; });
    const port = await new Promise ((resolve, reject) => {
        child.on ('error', reject);
        child.on ('exit', code => reject (Error (`server exited ${code}: ${errors}`)));
        child.stdout.on ('data', chunk => {
            output += chunk;
            const match = output.match (/http server listening on port (\d+)/);
            if (match && output.includes ('All data opened successfully')) resolve (Number (match[1]));
        });
    });
    // server.json lost its legacy keys; the tree is an external source now.
    const settings = JSON.parse (await fs.readFile (path.join (dir, 'etc/server.json'), 'utf8'));
    assert.deepEqual ([settings.data, settings.borg_repo, settings.borg_backup_log, settings.max_status_entries], [undefined, undefined, undefined, 10]);
    await fs.access (path.join (dir, 'etc/server.v1.json'));
    await fs.access (path.join (dir, 'etc/management.v1.json'));

    const url = 'http://127.0.0.1:' + port;
    assert.equal ((await fetch (url + '/api/data/api/?archive=1')).status, 401);
    const headers = { Authorization: 'Basic ' + Buffer.from ('test:password').toString ('base64') };
    const request = route => fetch (url + route, { headers });
    assert.deepEqual (await (await request ('/api/archives/api')).json (), [null, '2024-01-01-120000']);
    const snapshot = await (await request ('/api/data/api/?archive=1')).json ();
    assert.deepEqual (Object.keys (snapshot.c), ['/dir']);
    assert.equal (snapshot.c['/dir'].a, undefined);
    assert.equal (snapshot.c['/dir'].o, undefined);
    assert.equal ((await (await request ('/api/data/api/dir?archive=1')).json ()).c.file.s, 5);
    // Multi-segment paths reach the handler as one path, in both views.
    assert.equal ((await (await request ('/api/data/api/dir/sub%20dir?archive=1')).json ()).c.deep.s, 3);
    assert.equal ((await (await request ('/api/data/api/dir/sub%20dir/')).json ()).c.deep.s, 3);
    assert.deepEqual ((await (await request ('/api/data/api/')).json ()).c['/dir'].a, [-1]);
    for (const query of ['archive=0', 'archive=2', 'archive=nope', 'archive=1&cursor=-1', 'archive=1&cursor=1.2', 'archive[]=1', 'archive=1&archive=1', 'archive=1&cursor[]=0']) {
        assert.equal ((await request ('/api/data/api/?' + query)).status, 400);
    }
    assert.equal ((await request ('/api/data/api/missing?archive=1')).status, 404);
    // Archive numbers and cursors belong to one revision of the archive table; requests naming another are refused.
    const revision = (await request ('/api/archives/api')).headers.get ('x-index-revision');
    assert.match (revision, /^[0-9a-f]{16}$/);
    const current = await request ('/api/data/api/?archive=1&cursor=0&revision=' + revision);
    assert.deepEqual ([current.status, current.headers.get ('x-index-revision')], [200, revision]);
    assert.equal ((await request ('/api/data/api/dir/?revision=' + revision)).status, 200);
    assert.equal ((await request ('/api/data/api/?archive=1&cursor=0&revision=0123456789abcdef')).status, 409);
    assert.equal ((await request ('/api/data/api/?archive=7&revision=0123456789abcdef')).status, 409);
    assert.equal ((await request ('/api/data/api/?revision=0123456789abcdef')).status, 409);
    // The single-page UI, its scripts and fonts are served without authentication; the pages it replaced redirect to it.
    const shell = await fetch (url + '/');
    const html = await shell.text ();
    assert.match (html, /<div id="app"><\/div>/);
    const map = /<script type="importmap">([\s\S]+?)<\/script>/.exec (html)[1];
    const csp = shell.headers.get ('content-security-policy');
    assert.ok (csp.includes ("'sha256-" + require ('node:crypto').createHash ('sha256').update (map).digest ('base64') + "'"));
    assert.doesNotMatch (csp, /unsafe-/);
    assert.equal (shell.headers.get ('x-powered-by'), null);
    assert.equal (shell.headers.get ('x-frame-options'), 'DENY');
    assert.equal (shell.headers.get ('strict-transport-security'), null);
    const proxied = await fetch (url + '/api/status', { headers: { ...headers, 'X-Forwarded-Proto': 'https' } });
    assert.equal (proxied.headers.get ('strict-transport-security'), 'max-age=31536000');
    assert.match (proxied.headers.get ('cache-control'), /no-store/);
    for (const name of ['11111111', '2'.repeat (32)]) {
        await fs.symlink ('../etc/server.json', path.join (dir, 'log', name + '.log'));
        assert.equal ((await request ('/log/' + name + '.log')).status, 404);
    }
    for (const file of ['/app/main.js', '/app/styles.css', '/vendor/preact/preact.mjs', '/fonts/archivo.css']) assert.equal ((await fetch (url + file)).status, 200, file);
    const location = async route => (await fetch (url + route, { redirect: 'manual' })).headers.get ('location');
    assert.equal (await location ('/listing.html?backup=api'), '/#/restore/api');
    assert.equal (await location ('/listing.html?backup=a%20b&view=archive'), '/#/restore/a%20b?mode=one');
    assert.equal (await location ('/login.html?next=%2Fadmin-access.html'), '/?next=%2Fadmin-access.html');
    assert.equal (await location ('/login.html'), '/');
    assert.equal (await location ('/admin-backups.html'), '/#/sources');
    assert.equal (await location ('/admin-access.html'), '/#/access');
    for (const file of ['/borg.png', '/favicon-16x16.png', '/favicon-32x32.png']) assert.equal ((await fetch (url + file)).status, 200, file);
    const overview = await (await request ('/api/overview')).json ();
    assert.deepEqual (overview.sources.map (source => [source.id, source.origin.type, source.destinations[0].archives, source.destinations[0].kind]), [['api', 'external', 1, 'index']]);
    assert.deepEqual (overview.repositories.map (repository => [repository.id, repository.location]), [['api', '/test/repository']]);
    // Metrics are off until enabled in the settings.
    assert.equal ((await request ('/metrics')).status, 404);

    // The web UI signs in once and then uses the session cookie.
    const ui = { 'X-Requested-With': 'borg-webgui' };
    const signIn = await fetch (url + '/api/session', { method: 'POST', headers: { ...ui, 'Content-Type': 'application/json' }, body: JSON.stringify ({ user: 'test', password: 'password' }) });
    assert.equal (signIn.status, 200);
    const sessionCookie = signIn.headers.get ('set-cookie').split (';')[0];
    // Restores requested in the browser arrive on the event stream; cookie writes need the UI header.
    const live = new AbortController ();
    t.after (() => { live.abort (); });
    const eventStream = await fetch (url + '/api/events', { headers: { Accept: 'text/event-stream', Cookie: sessionCookie }, signal: live.signal });
    assert.equal (eventStream.headers.get ('content-type'), 'text/event-stream; charset=utf-8');
    const cookieRestore = extra => fetch (url + '/api/restore/api', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, ...extra },
        body: JSON.stringify ({ archive: '2024-01-01-120000', list: ['dir/file'] }) });
    assert.equal ((await cookieRestore ({})).status, 403);
    assert.equal ((await cookieRestore ({ ...ui, 'Sec-Fetch-Site': 'same-site' })).status, 403);
    const restoreHandle = await (await cookieRestore (ui)).json ();
    let streamed = '';
    for await (const chunk of eventStream.body) {
        streamed += Buffer.from (chunk).toString ();
        if (streamed.includes ('"handle":"' + restoreHandle + '","state":"done"')) break;
    }
    live.abort ();
    const post = (body, destination = 'api') => fetch (url + '/api/restore/' + destination, { method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify (body) });
    for (const body of [null, {}, [], { archive: 1, list: ['file'] }, { archive: '2024-01-01-120000', list: [] }, { archive: '2024-01-01-120000', list: [1] },
        { archive: '2024-01-01-120000', list: ['file\n+pp:other'] }]) {
        assert.equal ((await post (body)).status, 400);
    }
    for (const list of [['../file'], ['dir/./file'], ['/file'], ['x'.repeat (4097)], Array (10001).fill ('x')]) {
        assert.equal ((await post ({ archive: '2024-01-01-120000', list })).status, 400);
    }
    assert.equal ((await post ({ archive: 'missing', list: ['dir/file'] })).status, 404);
    const waitForOutput = marker => new Promise ((resolve, reject) => {
        const check = () => {
            if (output.includes (marker)) { child.stdout.off ('data', check); resolve (); }
        };
        child.once ('exit', code => { reject (Error ('Server exited: ' + code + errors)); });
        child.stdout.on ('data', check);
        check ();
    });
    // A failed Borg process must finish its job and allow the next restore.
    await fs.writeFile (path.join (dir, 'fail-next'), '');
    const failed = await (await post ({ archive: '2024-01-01-120000', list: ['dir/file'] })).json ();
    const succeeded = await (await post ({ archive: '2024-01-01-120000', list: ['dir/'] })).json ();
    await waitForOutput ('Finished restore process ' + failed);
    await waitForOutput ('Finished restore process ' + succeeded);
    const status = await (await request ('/api/status')).json ();
    assert.equal (status.state.find (entry => entry.handle === failed).state, 'err');
    const done = status.state.find (entry => entry.handle === succeeded);
    assert.equal (done.state, 'done');
    // A migrated tree restores into RESTORE/ARCHIVE/USER-HANDLE, as before.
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
        const log = await fs.readFile (path.join (dir, 'log', handle + '.log'), 'utf8');
        assert.equal ((await fs.stat (path.join (dir, 'log', handle + '.log'))).mode & 0o777, 0o600);
        assert.ok (log.includes ('diagnostic entry'));
        assert.ok (log.includes ('lines 2'));
    }
    // A missing Borg executable must also produce an error status.
    await fs.rename (path.join (dir, 'bin/borg'), path.join (dir, 'bin/borg-disabled'));
    const missing = await (await post ({ archive: '2024-01-01-120000', list: ['dir/file'] })).json ();
    await waitForOutput ('Finished restore process ' + missing);
    assert.equal ((await (await request ('/api/status')).json ()).state.find (entry => entry.handle === missing).state, 'err');
    await fs.rename (path.join (dir, 'bin/borg-disabled'), path.join (dir, 'bin/borg'));
    // server.json changes apply without a restart.
    const reloaded = waitForOutput ('re-loaded config');
    await fs.writeFile (path.join (dir, 'etc/server.json.new'), JSON.stringify ({ ...settings, client_config: { max_restore_entries_trivial: 7 } }));
    await fs.rename (path.join (dir, 'etc/server.json.new'), path.join (dir, 'etc/server.json'));
    await reloaded;
    assert.equal ((await (await request ('/api/status')).json ()).config.max_restore_entries_trivial, 7);
    const pages = await Promise.all (Array.from ({ length: 6 }, () => request ('/api/data/api/dir?archive=1').then (res => res.json ())));
    assert.ok (pages.every (page => page.c.file.s === 5));

    const admin = async (route, method, body) => {
        const response = await fetch (url + '/api/admin' + route, { method, headers: { ...headers, ...ui, 'Content-Type': 'application/json' }, body: JSON.stringify (body) });
        assert.equal (response.status, 200, route + ': ' + await response.clone ().text ());
        return response.json ();
    };
    // Browsing and restoring are separate levels; the real server enforces both.
    const readerPassword = 'reader-long-password';
    await admin ('/users/reader', 'PUT', { revision: null, user: { id: 'reader', password: readerPassword, access: { api: 'browse' } } });
    const readerHeaders = { Authorization: 'Basic ' + Buffer.from ('reader:' + readerPassword).toString ('base64') };
    assert.equal ((await fetch (url + '/api/data/api/?archive=1', { headers: readerHeaders })).status, 200);
    assert.equal ((await fetch (url + '/api/data/other/?archive=1', { headers: readerHeaders })).status, 403);
    assert.equal ((await fetch (url + '/api/restore/api', { method: 'POST', headers: { ...readerHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify ({ archive: '2024-01-01-120000', list: ['dir/file'] }) })).status, 403);
    assert.equal ((await (await fetch (url + '/api/status', { headers: readerHeaders })).json ()).state.length, 0);
    assert.equal ((await fetch (url + '/log/' + succeeded + '.log', { headers: readerHeaders })).status, 403);

    // Prototype-shaped IDs are legitimate, and a repository change hides an old index.
    const managedFile = path.join (dir, 'data/managed/constructor-data-tree.bin');
    await fs.mkdir (path.dirname (managedFile), { recursive: true });
    const managedBuild = spawnSync (process.execPath, [path.resolve (__dirname, '../src/bot/tree.js'), '-c', '-m', managedFile, '+' + filename], { cwd: dir, encoding: 'utf8' });
    assert.equal (managedBuild.status, 0, managedBuild.stderr);
    const { repositoryIdentity } = require ('../dist/backup/backup-repository');
    await fs.writeFile (managedFile + '.repository.json', JSON.stringify ({ version: 1, repository: repositoryIdentity (path.join (dir, 'repo-a')) }));
    await admin ('/credentials/snapshot', 'PUT', { revision: null, credential: { id: 'snapshot', name: 'Snapshot', passphrase: 'snapshot-secret-A' } });
    await admin ('/repositories/repo', 'PUT', { revision: null, repository: { id: 'repo', name: 'Repository', location: './repo-a', credential: 'snapshot' } });
    const managedSource = { id: 'constructor', name: 'Prototype name', origin: { type: 'local' }, paths: ['/source'], restore: { directory: './snapshots-a' },
        destinations: [{ id: 'constructor', name: 'Local', repository: 'repo' }] };
    await admin ('/sources/constructor', 'PUT', { revision: null, source: managedSource });
    assert.equal ((await (await request ('/api/status')).json ()).backups.constructor, 1);
    assert.equal ((await request ('/api/data/constructor/')).status, 200);

    // Queued restores keep their repository, restore folder and passphrase.
    await fs.writeFile (path.join (dir, 'hold-restores'), 'repo-a');
    const blocked = new Promise (resolve => {
        const watcher = require ('node:fs').watch (dir, (_event, name) => { if (name === 'restore-blocked') { watcher.close (); resolve (); } });
    });
    // Restores of one repository run one after another; the blocker keeps the second one waiting.
    const postConstructor = async () => (await post ({ archive: '2024-01-01-120000', list: ['dir/file'] }, 'constructor')).json ();
    const blocker = await postConstructor ();
    await blocked;
    const queued = await postConstructor ();
    const queuedStatus = (await (await request ('/api/status')).json ()).state.find (item => item.handle === queued);
    assert.equal (queuedStatus.state, 'wait');
    assert.equal (queuedStatus.info, 'Queued until restore ' + blocker + ' (test) has finished');
    // A restore from another repository does not wait for that lane.
    const parallel = await (await post ({ archive: '2024-01-01-120000', list: ['dir/file'] })).json ();
    await waitForOutput ('Finished restore process ' + parallel);
    await admin ('/credentials/snapshot', 'PUT', { revision: 1, credential: { id: 'snapshot', name: 'Snapshot', passphrase: 'snapshot-secret-B' } });
    await admin ('/repositories/repo', 'PUT', { revision: 1, repository: { id: 'repo', name: 'Repository', location: './repo-b', credential: 'snapshot' } });
    await admin ('/sources/constructor', 'PUT', { revision: 1, source: { ...managedSource, restore: { directory: './snapshots-b' } } });
    // The index belongs to repo-a: it is hidden now.
    assert.equal ((await request ('/api/data/constructor/')).status, 404);
    assert.equal (Object.hasOwn ((await (await request ('/api/status')).json ()).backups, 'constructor'), false);
    await fs.rm (path.join (dir, 'hold-restores'));
    await waitForOutput ('Finished restore process ' + blocker);
    await waitForOutput ('Finished restore process ' + queued);
    // Backed-up sources restore into DIRECTORY/DESTINATION/ARCHIVE/USER-HANDLE.
    const queuedInvocation = JSON.parse (await fs.readFile (path.join (dir, 'snapshots-a/constructor/2024-01-01-120000/test-' + queued + '/borg-restore-' + queued + '.patterns.json'), 'utf8'));
    assert.equal (queuedInvocation.args.at (-1), path.join (dir, 'repo-a') + '::constructor-2024-01-01-120000');
    assert.equal (queuedInvocation.passphraseDigest, require ('node:crypto').createHash ('sha256').update ('snapshot-secret-A').digest ('hex'));
    const queuedLog = await fs.readFile (path.join (dir, 'log/' + queued + '.log'), 'utf8');
    assert.equal (queuedLog.includes ('snapshot-secret-A'), false);
    assert.equal (queuedLog.includes ('snapshot-secret-B'), false);
    // The migration is in the audit log.
    const audit = await (await request ('/api/admin/audit')).json ();
    assert.deepEqual ([audit[0].user, audit[0].action, audit[0].detail.legacyTrees], ['system', 'config.migrate', ['api']]);
});
