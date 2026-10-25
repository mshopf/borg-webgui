const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const path = require ('node:path');
const http = require ('node:http');
const { fork } = require ('node:child_process');
const { once } = require ('node:events');
const { test } = require ('node:test');
const argon2 = require ('argon2');
const { archive, legacy_hash, sandbox, tree, waitFor } = require ('./helpers');

const auth = 'Basic ' + Buffer.from ('admin:admin').toString ('base64');

test ('Argon2 verifies existing passwords and new hashes on Node 24', async () => {
    assert.equal (await argon2.verify (legacy_hash, 'admin'), true);
    assert.equal (await argon2.verify (legacy_hash, 'wrong'), false);
    const hash = await argon2.hash ('new password');
    assert.match (hash, /^\$argon2id\$/);
    assert.equal (await argon2.verify (hash, 'new password'), true);
    assert.equal (await argon2.verify (hash, 'wrong'), false);
});

test ('Express 5 serves the backup UI, authenticated trees, and restores', async t => {
    const dir = await sandbox (t);
    await tree (dir, '-c', '-m', 'backup-data-tree.bin', `+backup-${archive}.json.bz2`);
    const entries = [];
    for (let i = 0; i < 24; i++) {
        entries.push ({ type: 'd', path: 'dir'+i });
        for (let j = 0; j < 12; j++) {
            entries.push ({ type: '-', path: 'dir'+i+'/file'+i+'-'+j, size: i*100+j, isomtime: '2026-10-22T12:00:00' });
        }
    }
    await fs.writeFile (path.join (dir, 'bulk-'+archive+'.json'), entries.map (e => JSON.stringify(e)).join ('\n')+'\n');
    await tree (dir, '-c', '-m', 'bulk-data-tree.bin', '+bulk-'+archive+'.json');
    await fs.writeFile (path.join (dir, 'log', '11111111111111111111111111111111.log'), 'restore log\n');

    // Stub borg so restores exercise the queue, patterns, and streams without a real repository.
    await fs.mkdir (path.join (dir, 'bin'));
    await fs.writeFile (path.join (dir, 'bin', 'borg'), `#!${process.execPath}
const fs = require ('node:fs');
const args = process.argv.slice (2);
const patterns = fs.readFileSync (args[args.indexOf ('--patterns-from') + 1], 'utf8');
fs.writeFileSync (process.env.BORG_TEST_RECORD, JSON.stringify ({ args, patterns, cwd: process.cwd(), patternMode: fs.statSync (args[args.indexOf ('--patterns-from') + 1]).mode & 0o777, directoryMode: fs.statSync (require ('node:path').dirname (args[args.indexOf ('--patterns-from') + 1])).mode & 0o777 }));
console.log ('docs/hello.txt');
console.error ('restore completed');
const control = fs.existsSync (process.env.BORG_TEST_CONTROL) ? JSON.parse (fs.readFileSync (process.env.BORG_TEST_CONTROL)) : {};
setTimeout (() => process.exit (control.code ?? 0), control.delay ?? 0);
`, { mode: 0o755 });

    const probe = http.createServer();
    probe.listen (0, '127.0.0.1');
    await once (probe, 'listening');
    const port = probe.address().port;
    await new Promise (resolve => probe.close (resolve));
    await fs.writeFile (path.join (dir, 'config.js'), `{
        httpPort: ${port},
        borg_repo: '/test/repository',
        data: [{ file: 'backup-data-tree.bin', enable: true, restore: 'restored', borg_args: ['--sparse'] }, { file: 'bulk-data-tree.bin', enable: true }],
        auth: { admin: { pwd: '${legacy_hash}' }, broken: { pwd: 'invalid hash' } },
        max_cache_entries: 5000,
        max_restore_jobs: 2,
        restore_queue_timeout_ms: 100,
        restore_timeout_ms: 2000,
        max_status_entries: 30,
        client_config: { max_restore_entries_trivial: 1000 },
        hook_poststartup (app, server) { process.send ({ port: server.address().port }); },
    }`);
    const child = fork (path.join (dir, 'server.js'), [], {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: { ...process.env, PATH: path.join (dir, 'bin') + path.delimiter + process.env.PATH,
               BORG_TEST_RECORD: path.join (dir, 'borg-call.json'), BORG_TEST_CONTROL: path.join (dir, 'borg-control.json') },
    });
    let output = '';
    child.stdout.on ('data', chunk => { output += chunk; });
    child.stderr.on ('data', chunk => { output += chunk; });
    t.after (async () => {
        if (child.exitCode === null && child.signalCode === null) {
            const stopped = once (child, 'exit');
            child.kill();
            await stopped;
        }
    });
    try {
        await Promise.race ([once (child, 'message', { signal: AbortSignal.timeout (10000) }),
                            once (child, 'exit').then (() => { throw Error (output); })]);
    } catch (err) {
        throw new Error ('Server failed to start: ' + output, { cause: err });
    }
    const base = `http://127.0.0.1:${port}`;
    const request = (url, options = {}) => fetch (base + url, { ...options, signal: AbortSignal.timeout (5000) });
    const authenticated = (url, options = {}) => request (url, {
        ...options, headers: { Authorization: auth, ...(options.method === 'POST' ? { 'X-Borg-WebGUI': '1' } : {}), ...options.headers },
    });
    await waitFor (async () => (await (await request ('/api/status')).json()).backups.bulk === 1);

    await t.test ('static UI and status remain public', async () => {
        for (const url of ['/', '/listing.html', '/index.js', '/listing.js', '/index.css', '/listing.css', '/borg.png', '/app.css', '/ui.mjs', '/workspace.mjs', '/tree-model.mjs', '/pages.mjs', '/activity.html', '/job.html', '/help.html', '/fonts/plex-sans.ttf']) {
            const response = await request (url);
            assert.equal (response.status, 200, url);
            assert.ok ((await response.arrayBuffer()).byteLength > 0, url);
        }
        const status = await (await request ('/api/status')).json();
        assert.deepEqual (status.backups, { backup: 1, bulk: 1 });
        assert.deepEqual (status.restorable, { backup: true, bulk: false });
        assert.equal (status.config.max_restore_entries_trivial, 1000);
    });

    await t.test ('missing pages use the shared UI and API errors stay JSON', async () => {
        const page = await request ('/missing-page', { headers: { Accept: 'text/html' } });
        assert.equal (page.status, 404);
        assert.match (page.headers.get ('content-type'), /^text\/html/);
        assert.match (await page.text (), /Page not found/);
        assert.equal (page.headers.get ('cache-control'), 'private, no-store');
        const api = await authenticated ('/api/missing');
        assert.equal (api.status, 404);
        assert.deepEqual (await api.json (), { error: 'Not found.' });
    });

    await t.test ('API and logs reject missing or incorrect passwords', async () => {
        for (const url of ['/api/archives/backup', '/api/data/backup/', '/log/11111111111111111111111111111111.log']) {
            for (const headers of [{}, { Authorization: 'Basic ' + Buffer.from ('admin:wrong').toString ('base64') }]) {
                const response = await request (url, { headers });
                assert.equal (response.status, 401);
                assert.equal (response.headers.get ('www-authenticate'), 'Basic realm="borg-backup"');
                await response.text();
            }
        }
        assert.deepEqual (await (await authenticated ('/api/archives/backup')).json(), [null, archive]);
    });

    await t.test ('parallel directory reads preserve each directory and its metadata', async () => {
        await Promise.all (Array.from ({ length: 24 }, async (_, i) => {
            const response = await authenticated ('/api/data/bulk/dir'+i);
            assert.equal (response.status, 200);
            const data = await response.json ();
            assert.equal (Object.keys (data.c).length, 12);
            assert.equal (data.c['file'+i+'-0'].s, i*100);
            assert.equal (data.c['file'+i+'-11'].s, i*100+11);
        }));
    });

    await t.test ('wildcard routes handle root, nested, encoded, and cached paths', async () => {
        const root = await (await authenticated ('/api/data/backup/')).json();
        assert.ok (root.c['/docs']);
        assert.equal (root.c['/docs'].o, undefined);
        for (let i = 0; i < 2; i++) {
            const docs = await (await authenticated ('/api/data/backup/docs')).json();
            assert.equal (docs.c['hello.txt'].s, 12);
            assert.equal (docs.c.link.l, 'hello.txt');
            assert.equal (docs.c['hello.txt'].o, undefined);
            const nested = await (await authenticated ('/api/data/backup/docs/sub%20dir')).json();
            assert.equal (nested.c['résumé.txt'].s, 7);
        }
        for (const url of ['/api/data/missing/', '/api/data/backup/missing', '/api/archives/missing',
                           '/api/data/backup/__proto__', '/api/archives/toString', '/api/archives/__proto__']) {
            const response = await authenticated (url);
            assert.equal (response.status, 404, url);
            await response.text();
        }
    });

    await t.test ('authenticated logs keep their plain text MIME type', async () => {
        const response = await authenticated ('/log/11111111111111111111111111111111.log');
        assert.equal (response.status, 200);
        assert.match (response.headers.get ('content-type'), /^text\/plain; charset=utf-8$/);
        assert.equal (await response.text(), 'restore log\n');
    });

    await t.test ('response policies work behind TLS proxies without creating cookies', async () => {
        const plain = await request ('/');
        assert.equal (plain.headers.get ('strict-transport-security'), null);
        assert.equal (plain.headers.get ('set-cookie'), null);
        assert.equal (plain.headers.get ('x-powered-by'), null);
        assert.equal (plain.headers.get ('x-frame-options'), 'DENY');
        assert.equal (plain.headers.get ('x-content-type-options'), 'nosniff');
        const policy = plain.headers.get ('content-security-policy');
        assert.match (policy, /script-src 'self'/);
        assert.match (policy, /style-src 'self'/);
        assert.match (policy, /font-src 'self'/);
        assert.equal (policy.includes ('unsafe-inline'), false);
        assert.equal (policy.includes ('unsafe-eval'), false);
        assert.equal ((await plain.text ()).includes ('<style>'), false);
        const secure = await request ('/api/status', { headers: { 'X-Forwarded-Proto': 'https' } });
        assert.equal (secure.headers.get ('strict-transport-security'), 'max-age=31536000');
        assert.equal (secure.headers.get ('cache-control'), 'private, no-store');
        assert.equal (secure.headers.get ('set-cookie'), null);
        await secure.text ();
        const malformed = await request ('/api/restore/backup', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
        });
        assert.equal (malformed.status, 400);
        assert.deepEqual (await malformed.json (), { error: 'Invalid request.' });
    });

    await t.test ('only regular job logs can be downloaded', async () => {
        await fs.writeFile (path.join (dir, 'log', 'server.log'), 'private configuration');
        await fs.symlink (path.join (dir, 'config.js'), path.join (dir, 'log', '22222222222222222222222222222222.log'));
        for (const filename of ['server.log', '22222222222222222222222222222222.log']) {
            const response = await authenticated ('/log/'+filename);
            assert.equal (response.status, 404);
            await response.text ();
        }
        const response = await authenticated ('/log/11111111111111111111111111111111.log');
        assert.equal (response.headers.get ('cache-control'), 'private, no-store');
        await response.text ();
    });

    await t.test ('rejected async authentication is handled and the server remains available', async () => {
        const response = await request ('/api/archives/backup', {
            headers: { Authorization: 'Basic ' + Buffer.from ('broken:anything').toString ('base64') },
        });
        assert.equal (response.status, 500);
        assert.deepEqual (await response.json (), { error: 'Internal server error.' });
        assert.equal ((await request ('/api/status')).status, 200);
    });

    await t.test ('empty or invalid restore requests retain their status codes', async () => {
        for (const options of [{}, { headers: { 'Content-Type': 'text/plain' }, body: 'unparsed' },
                               { headers: { 'Content-Type': 'application/json' }, body: '{}' }]) {
            const response = await authenticated ('/api/restore/backup', { method: 'POST', ...options });
            assert.equal (response.status, options.headers?.['Content-Type'] === 'application/json' ? 400 : 415);
            await response.text();
        }
        for (const [backup, name, status] of [['missing', archive, 403], ['backup', '2026-01-01-000000', 404]]) {
            const response = await authenticated ('/api/restore/' + backup, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify ({ archive: name, list: ['docs/hello.txt'] }),
            });
            assert.equal (response.status, status);
            await response.text();
        }
    });

    await t.test ('restore input is validated before scheduling', async () => {
        for (const body of [
            { archive, list: ['docs/hello.txt', null] },
            { archive, list: ['docs/hello.txt', 1] },
            { archive, list: 'docs/hello.txt' },
            { archive, list: null },
            { archive: null, list: ['docs/hello.txt'] },
            { archive, list: ['../file'] },
            { archive, list: ['/file'] },
            { archive, list: ['docs/hello.txt\n+pp:docs'] },
            { archive, list: ['docs/hello.txt\rignored'] },
            { archive, list: ['docs/hello.txt\0ignored'] },
            { archive, list: ['x'.repeat (4097)] },
            { archive, list: Array (10001).fill ('x') },
        ]) {
            const response = await authenticated ('/api/restore/backup', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify (body),
            });
            assert.equal (response.status, 400);
            await response.text();
        }
        assert.deepEqual ((await (await request ('/api/status')).json()).state, []);
    });

    await t.test ('restore API rejects forms and requests from other origins', async () => {
        for (const headers of [
            {},
            { 'X-Borg-WebGUI': '1', 'Sec-Fetch-Site': 'same-site' },
            { 'X-Borg-WebGUI': '1', 'Sec-Fetch-Site': 'cross-site' },
        ]) {
            const response = await request ('/api/restore/backup', {
                method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json', ...headers },
                body: JSON.stringify ({ archive, list: ['docs/hello.txt'] }),
            });
            assert.equal (response.status, 403);
            await response.text();
        }
        const form = await authenticated ('/api/restore/backup', {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams ({ archive, 'list[]': 'docs/hello.txt' }).toString(),
        });
        assert.equal (form.status, 415);
        await form.text();
    });

    await t.test ('JSON restores pass patterns to borg and finish logging', async () => {
        for (const form of [false]) {
            const response = await authenticated ('/api/restore/backup', {
                method: 'POST',
                headers: { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
                body: form ? new URLSearchParams ({ archive, 'list[]': 'docs/hello.txt' }).toString () :
                             JSON.stringify ({ archive, list: ['docs/hello.txt'] }),
            });
            assert.equal (response.status, 200);
            const handle = await response.json();
            assert.match (handle, /^[a-f0-9]{32}$/);
            const completed = await waitFor (async () => {
                const status = await (await request ('/api/status')).json();
                return status.state.find (entry => entry.handle === handle && entry.tfinish);
            });
            assert.equal (completed.state, 'done', output);
            assert.equal (completed.backup, 'backup');
            assert.equal (completed.short, 'docs/hello.txt');
            const call = JSON.parse (await fs.readFile (path.join (dir, 'borg-call.json'), 'utf8'));
            assert.deepEqual (call.args, ['extract', '--list', '--sparse', '--patterns-from',
                              call.args[4], `/test/repository::backup-${archive}`]);
            assert.equal (call.patterns, '+pf:docs\n+pf:docs/hello.txt\n!*\n');
            assert.equal (call.cwd, path.join (dir, 'restored', archive+'-'+handle));
            const log = await (await authenticated (`/log/${handle}.log`)).text();
            assert.match (log, /docs\/hello.txt/);
            assert.match (log, /restore completed/);
            assert.match (log, /Exit code 0, signal null, lines 2/);
            assert.equal (call.patternMode, 0o600);
            assert.equal (call.directoryMode, 0o700);
            assert.equal ((await fs.stat (path.join (dir, 'log', handle+'.log'))).mode & 0o777, 0o600);
            await assert.rejects (fs.access (path.dirname (call.args[4])), { code: 'ENOENT' });
        }
    });
    await t.test ('restore admission and failed jobs recover without losing queued state', async () => {
        const post = () => authenticated ('/api/restore/backup', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify ({ archive, list: ['docs/hello.txt'] }),
        });
        await fs.writeFile (path.join (dir, 'borg-control.json'), JSON.stringify ({ delay: 700 }));
        const first = await (await post ()).json ();
        const second = await (await post ()).json ();
        const full = await post ();
        assert.equal (full.status, 429);
        assert.ok (full.headers.get ('retry-after'));
        await full.text ();
        await waitFor (async () => (await (await request ('/api/status')).json ()).state.find (q => q.handle === first && q.tfinish));
        const expired = await waitFor (async () => (await (await request ('/api/status')).json ()).state.find (q => q.handle === second && q.tfinish));
        assert.equal (expired.state, 'err');
        await fs.writeFile (path.join (dir, 'borg-control.json'), JSON.stringify ({ code: 2 }));
        const failing = await (await post ()).json ();
        const failed = await waitFor (async () => (await (await request ('/api/status')).json ()).state.find (q => q.handle === failing && q.tfinish));
        assert.equal (failed.state, 'err');
        await fs.unlink (path.join (dir, 'borg-control.json'));
        const succeeding = await (await post ()).json ();
        const succeeded = await waitFor (async () => (await (await request ('/api/status')).json ()).state.find (q => q.handle === succeeding && q.tfinish));
        assert.equal (succeeded.state, 'done');
    });

    await t.test ('invalid index replacements preserve the previous loaded index', async () => {
        const original = await fs.readFile (path.join (dir, 'backup-data-tree.bin'));
        await fs.writeFile (path.join (dir, 'backup-data-tree.bin.new'), 'invalid');
        await fs.rename (path.join (dir, 'backup-data-tree.bin.new'), path.join (dir, 'backup-data-tree.bin'));
        await waitFor (() => output.includes ('Unable to reload backup backup:'));
        assert.deepEqual (await (await authenticated ('/api/archives/backup')).json (), [null, archive]);
        await fs.writeFile (path.join (dir, 'backup-data-tree.bin.new'), original);
        await fs.rename (path.join (dir, 'backup-data-tree.bin.new'), path.join (dir, 'backup-data-tree.bin'));
        await waitFor (async () => {
            const response = await authenticated ('/api/data/backup/docs');
            const data = await response.json ();
            return response.status === 200 && data.c['hello.txt'].s === 12;
        });
    });

    await t.test ('configuration reload logs do not contain password hashes', async () => {
        const filename = path.join (dir, 'config.js');
        await fs.writeFile (filename, await fs.readFile (filename, 'utf8')+'\n');
        await waitFor (() => output.includes ('Configuration reloaded.'));
        assert.equal (output.includes (legacy_hash), false);
        assert.equal (output.includes ('re-loaded config'), false);
    });

    await t.test ('HTTP authentication enforces failure budgets and the Basic scheme', async () => {
        for (let i = 0; i < 20; i++) {
            const response = await request ('/api/archives/backup', {
                headers: { Authorization: 'Basic '+Buffer.from ('admin:wrong').toString ('base64'),
                           'X-Forwarded-For': '192.0.2.10' },
            });
            assert.equal (response.status, 401);
            await response.text ();
        }
        const limited = await request ('/api/archives/backup', {
            headers: { Authorization: auth, 'X-Forwarded-For': '192.0.2.10' },
        });
        assert.equal (limited.status, 429);
        assert.ok (Number (limited.headers.get ('retry-after')) > 0);
        await limited.text ();
        const scheme = await request ('/api/archives/backup', {
            headers: { Authorization: 'Bearer '+Buffer.from ('admin:admin').toString ('base64'),
                       'X-Forwarded-For': '192.0.2.11' },
        });
        assert.equal (scheme.status, 401);
        await scheme.text ();
    });

});
