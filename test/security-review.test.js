// Regressions from the security review of the backend.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const express = require ('express');
const { errorHandler } = require ('../dist/http/errors');
const { extract } = require ('../dist/restore');

/** A temporary working directory with a fake `borg` (a Node script) first in PATH. */
async function sandbox (t, borg) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-security-'));
    const cwd = process.cwd (), previous = { ...process.env };
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); process.env = previous; await fs.rm (dir, { recursive: true, force: true }); });
    await fs.mkdir ('bin');
    if (borg !== undefined) await fs.writeFile ('bin/borg', '#!/usr/bin/env node\n' + borg, { mode: 0o755 });
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + process.env.PATH;
    return dir;
}
async function listen (t, app) {
    const server = app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    t.after (async () => { server.closeAllConnections (); await new Promise (resolve => { server.close (resolve); }); });
    return 'http://127.0.0.1:' + server.address ().port;
}

test ('a body that is not JSON gets a fixed message; the parser message, which quotes the body, is neither returned nor logged', async t => {
    const app = express ();
    app.use (express.json ());
    app.post ('/', (_req, res) => { res.json (true); });
    app.use (errorHandler);
    const url = await listen (t, app);
    const logged = [];
    t.mock.method (console, 'error', (...args) => { logged.push (args.join (' ')); });
    const response = await fetch (url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password": "hunter2-secret' });
    assert.equal (response.status, 400);
    assert.deepEqual (await response.json (), { error: 'Invalid JSON' });
    assert.deepEqual (logged, ['Invalid JSON']);
});

test ('restore logs and failure messages pass the passphrase redaction', async t => {
    const dir = await sandbox (t, `console.log('extracting with ' + process.env.BORG_PASSPHRASE);
console.error('failed: ' + process.env.BORG_PASSPHRASE.slice(0, 5));
setTimeout(() => { process.stderr.write(process.env.BORG_PASSPHRASE.slice(5) + '\\n'); process.exit(2); }, 50);
`);
    const job = { id: 'j', kind: 'restore', target: 'b', origin: 'manual', state: 'running', queuedAt: new Date ().toISOString (), message: '',
        handle: 'secret01', requestedBy: 'alice', params: { archive: '2026-12-01-030000', list: ['srv/'], short: 'srv/', directory: path.join (dir, 'restore/b/2026-12-01-030000/alice-secret01') } };
    const result = await extract (job, { repository: '/repo/b', root: path.join (dir, 'restore'), args: [], env: { ...process.env, BORG_PASSPHRASE: 'restore-passphrase' } }, 1);
    assert.match (result.error, /^Exit code 2/);
    const log = await fs.readFile ('log/secret01.log', 'utf8');
    assert.match (log, /extracting with \[redacted\]/);
    assert.equal (log.includes ('restore-passphrase'), false);
});
