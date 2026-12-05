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

test ('a secret that cannot be written leaves the document and its revisions unchanged; secrets of interrupted saves are removed on open', async t => {
    const { ManagementStore } = require ('../dist/management-store');
    const dir = await sandbox (t);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update ((draft, secrets) => { draft.credentials.push ({ id: 'key', name: 'Key' }); secrets.set ('key', 'first-secret'); });
    const before = await fs.readFile ('etc/management.json', 'utf8');
    // The document cannot be written: the new passphrases must not stay either.
    await fs.rename ('etc/management.json', 'saved.json');
    await fs.mkdir ('etc/management.json');
    await assert.rejects (store.update ((draft, secrets) => {
        draft.credentials[0].name = 'Renamed'; secrets.set ('key', 'second-secret');
        draft.credentials.push ({ id: 'other', name: 'Other' }); secrets.set ('other', 'other-secret');
    }));
    assert.deepEqual ([store.passphrase ('key'), store.hasPassphrase ('other'), store.snapshot ().credentials.map (item => item.name)], ['first-secret', false, ['Key']]);
    await fs.rmdir ('etc/management.json');
    await fs.rename ('saved.json', 'etc/management.json');
    // A secret file whose write fails: nothing changes.
    await fs.mkdir ('etc/secrets/credential-blocked');
    await assert.rejects (store.update ((draft, secrets) => { draft.credentials.push ({ id: 'blocked', name: 'Blocked' }); secrets.set ('blocked', 'secret'); }));
    assert.equal (await fs.readFile ('etc/management.json', 'utf8'), before);
    assert.deepEqual (store.snapshot ().credentials.map (item => [item.id, item.revision]), [['key', 1]]);
    await fs.rmdir ('etc/secrets/credential-blocked');
    // A save that stopped after its secret was in place, and one that stopped before removing a secret.
    await fs.writeFile ('etc/secrets/credential-orphan', 'secret', { mode: 0o600 });
    await fs.writeFile ('etc/secrets/credential-key.0b5a1c8e-6c39-4c1d-9a51-6f1a0e7d2b11.tmp', 'partial', { mode: 0o600 });
    await fs.writeFile ('etc/secrets/metrics-token', 'token-of-the-settings', { mode: 0o600 });
    const reopened = await ManagementStore.open (path.join (dir, 'etc'));
    assert.deepEqual ((await fs.readdir ('etc/secrets')).sort (), ['credential-key', 'metrics-token']);
    assert.equal (reopened.passphrase ('key'), 'first-secret');
});

test ('revisions stay monotonic across deleting and recreating an object', async t => {
    const { ManagementStore, expectRevision } = require ('../dist/management-store');
    const dir = await sandbox (t);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update (draft => { draft.credentials.push ({ id: 'key', name: 'Key' }); });
    await store.update (draft => { draft.credentials[0].name = 'Key 2'; });
    // A tab still holds revision 1 of the deleted credential.
    await store.update (draft => { draft.credentials = []; });
    const { changes } = await store.update (draft => { draft.credentials.push ({ id: 'key', name: 'New key' }); });
    assert.deepEqual (changes, [{ collection: 'credentials', id: 'key', revision: 3 }]);
    await assert.rejects (store.update (draft => { expectRevision (draft.credentials, 'key', 1, 'Credential'); }), /was changed meanwhile/);
    await assert.rejects (store.update (draft => { expectRevision (draft.credentials, 'key', 2, 'Credential'); }), /was changed meanwhile/);
    // The floor survives a restart.
    await store.update (draft => { draft.credentials = []; });
    const reopened = await ManagementStore.open (path.join (dir, 'etc'));
    assert.deepEqual ((await reopened.update (draft => { draft.credentials.push ({ id: 'key', name: 'Again' }); })).changes, [{ collection: 'credentials', id: 'key', revision: 4 }]);
});
