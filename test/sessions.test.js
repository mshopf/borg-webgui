const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const https = require ('node:https');
const { spawnSync } = require ('node:child_process');
const express = require ('express');
const argon2 = require ('argon2');
const { ManagementStore } = require ('../dist/config/management-store');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { StateStore } = require ('../dist/state/state-store');
const { AccessControl, protectMutation } = require ('../dist/auth/access-control');
const { managementRouter } = require ('../dist/http/management-api');
const { sessionRoutes } = require ('../dist/http/session');

const password = 'session-test-password';
const ui = { 'X-Requested-With': 'borg-webgui' };

async function fixture (t, { settings = {}, tls, verifier } = {}) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-sessions-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    const hash = await argon2.hash (password);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update (draft => {
        draft.users.push ({ id: 'admin', enabled: true, admin: true, access: {}, passwordHash: hash },
            { id: 'alice', enabled: true, admin: false, access: { '*': 'restore' }, passwordHash: hash });
    });
    const state = await StateStore.open (path.join (dir, 'var'));
    const clock = { now: Date.parse ('2026-12-04T08:00:00Z') };
    const access = new AccessControl (store, state, { clock: () => new Date (clock.now), verifier,
        settings: () => ({ idleMinutes: 30, maxDays: 2, lockoutFailures: 10, lockoutMinutes: 15, ...settings }) });
    const service = new BackupService (store, state, async () => 0);
    const app = express ();
    app.use (express.json ());
    app.use ('/api', sessionRoutes ({ access }));
    app.use ('/api', access.authenticate);
    app.use ('/api', protectMutation);
    app.post ('/api/echo', (req, res) => { res.json ({ user: access.principal (req).id }); });
    app.get ('/api/echo', (req, res) => { res.json ({ user: access.principal (req).id }); });
    app.use ('/api/admin', managementRouter ({ store, service, access, state, onChanged: async () => {} }));
    app.use ((error, _req, res, _next) => { res.status (error.name === 'ZodError' ? 400 : error.status ?? 500).json ({ error: error.message }); });
    const server = tls ? https.createServer (tls, app).listen (0) : app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    t.after (async () => { await service.stop (); state.close (); server.closeAllConnections (); await new Promise (resolve => { server.close (resolve); }); });
    const url = (tls ? 'https' : 'http') + '://127.0.0.1:' + server.address ().port;
    const call = (route, { method = 'GET', body, cookie, headers = {} } = {}) => fetch (url + route, { method, headers: {
        ...body === undefined ? {} : { 'Content-Type': 'application/json' }, ...cookie ? { Cookie: cookie } : {}, ...headers
    }, body: body === undefined ? undefined : JSON.stringify (body) });
    const signIn = async (user = 'alice', secret = password) => {
        const response = await call ('/api/session', { method: 'POST', body: { user, password: secret }, headers: ui });
        const cookie = response.headers.get ('set-cookie');
        return { response, cookie: cookie?.split (';')[0] };
    };
    return { access, call, clock, dir, signIn, state, store, url };
}

test ('sign-in sets an HttpOnly SameSite cookie, stores only its hash and signs out', async t => {
    const { call, dir, signIn, state } = await fixture (t);
    const { response, cookie } = await signIn ();
    assert.equal (response.status, 200);
    assert.deepEqual (await response.json (), { id: 'alice', revision: 1, enabled: true, admin: false, access: { '*': 'restore' } });
    const header = response.headers.get ('set-cookie');
    assert.match (header, /^borg_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict$/);
    const token = cookie.slice ('borg_session='.length);
    const database = await fs.readFile (path.join (dir, 'var/state.db'));
    assert.equal (database.includes (token), false);
    const stored = state.session (require ('node:crypto').createHash ('sha256').update (token).digest ('hex'));
    assert.equal (stored.user, 'alice');
    assert.equal (stored.expires, '2026-12-06T08:00:00.000Z');
    assert.deepEqual (await (await call ('/api/session', { cookie })).json (), { id: 'alice', revision: 1, enabled: true, admin: false, access: { '*': 'restore' } });
    assert.equal ((await (await call ('/api/echo', { cookie })).json ()).user, 'alice');
    // Basic authentication keeps working for scripts.
    const basic = 'Basic ' + Buffer.from ('admin:' + password).toString ('base64');
    assert.equal ((await (await call ('/api/echo', { headers: { Authorization: basic } })).json ()).user, 'admin');
    assert.equal ((await call ('/api/echo', { method: 'POST', body: {}, headers: { Authorization: basic } })).status, 200);
    const signOut = await call ('/api/session', { method: 'DELETE', body: {}, cookie, headers: ui });
    assert.equal (signOut.status, 204);
    assert.match (signOut.headers.get ('set-cookie'), /^borg_session=; Path=\/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict$/);
    assert.equal ((await call ('/api/session', { cookie, headers: ui })).status, 401);
    assert.deepEqual (state.auditEntries (undefined, 10).map (entry => [entry.user, entry.action, entry.detail.address === undefined]),
        [['alice', 'session.login', false], ['alice', 'session.logout', true]]);
    assert.equal (JSON.stringify (state.auditEntries (undefined, 10)).includes (password), false);
});

test ('UI and event-stream requests get 401 without a Basic-auth challenge', async t => {
    const { call } = await fixture (t);
    assert.match ((await call ('/api/echo')).headers.get ('www-authenticate'), /^Basic realm=/);
    for (const headers of [ui, { Accept: 'text/event-stream' }]) {
        const response = await call ('/api/echo', { headers });
        assert.equal (response.status, 401);
        assert.equal (response.headers.get ('www-authenticate'), null);
    }
    const failed = await call ('/api/session', { method: 'POST', body: { user: 'alice', password: 'wrong' }, headers: ui });
    assert.equal (failed.status, 401);
    assert.equal (failed.headers.get ('www-authenticate'), null);
    assert.equal ((await call ('/api/session', { method: 'POST', body: { user: 'alice' }, headers: ui })).status, 400);
});

test ('cookie-authenticated writes need the UI header and the same origin', async t => {
    const { call, signIn, url } = await fixture (t);
    const { cookie } = await signIn ();
    assert.equal ((await call ('/api/echo', { method: 'POST', body: {}, cookie })).status, 403);
    assert.equal ((await call ('/api/echo', { method: 'POST', body: {}, cookie, headers: ui })).status, 200);
    assert.equal ((await call ('/api/echo', { method: 'POST', body: {}, cookie, headers: { 'X-Borg-Admin': '1' } })).status, 200);
    assert.equal ((await call ('/api/echo', { method: 'POST', body: {}, cookie, headers: { ...ui, Origin: 'https://evil.example' } })).status, 403);
    assert.equal ((await call ('/api/echo', { method: 'POST', body: {}, cookie, headers: { ...ui, Origin: url } })).status, 200);
    const form = await fetch (url + '/api/echo', { method: 'POST', headers: { Cookie: cookie, ...ui, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=1' });
    assert.equal (form.status, 415);
    // Sign-out is a cookie write as well.
    assert.equal ((await call ('/api/session', { method: 'DELETE', body: {}, cookie })).status, 403);
    assert.equal ((await call ('/api/session', { method: 'POST', body: { user: 'alice', password }, headers: { Origin: 'https://evil.example' } })).status, 403);
});

test ('sessions end after the idle time and at the absolute limit; last_seen is written at most once a minute', async t => {
    const { call, clock, signIn, state } = await fixture (t);
    const { cookie } = await signIn ();
    const hash = require ('node:crypto').createHash ('sha256').update (cookie.slice ('borg_session='.length)).digest ('hex');
    const status = async () => (await call ('/api/echo', { cookie, headers: ui })).status;
    clock.now += 30 * 1000;
    assert.equal (await status (), 200);
    assert.equal (state.session (hash).lastSeen, '2026-12-04T08:00:00.000Z');
    // Activity every 29 minutes keeps the session alive until the two-day limit.
    for (let step = 0; step < 99; step++) {
        clock.now += 29 * 60000;
        assert.equal (await status (), 200, 'step ' + step);
    }
    assert.equal (state.session (hash).lastSeen, new Date (clock.now).toISOString ());
    clock.now = Date.parse ('2026-12-06T08:00:00Z');
    const expired = await call ('/api/echo', { cookie, headers: ui });
    assert.equal (expired.status, 401);
    assert.match (expired.headers.get ('set-cookie'), /^borg_session=;/);
    assert.equal (state.session (hash), undefined);

    const second = await signIn ();
    clock.now += 30 * 60000;
    assert.equal ((await call ('/api/echo', { cookie: second.cookie, headers: ui })).status, 401);
});

test ('disabling or deleting a user ends its sessions; a password change ends its other sessions', async t => {
    const { call, signIn, store } = await fixture (t);
    const admin = await signIn ('admin');
    const adminOther = await signIn ('admin');
    const alice = await signIn ('alice');
    const aliceOther = await signIn ('alice');
    const alive = async session => (await call ('/api/session', { cookie: session.cookie, headers: ui })).status === 200;
    const save = (user, session = admin) => call ('/api/admin/users/' + user.id, { method: 'PUT', cookie: session.cookie, headers: ui,
        body: { revision: store.user (user.id).revision, user } });
    const aliceUser = { id: 'alice', enabled: true, admin: false, access: {} };
    assert.equal ((await save ({ ...aliceUser, password: 'another-long-password' })).status, 200);
    assert.deepEqual ([await alive (alice), await alive (aliceOther), await alive (admin), await alive (adminOther)], [false, false, true, true]);
    // An administrator who changes the own password keeps the current session only.
    assert.equal ((await save ({ id: 'admin', enabled: true, admin: true, access: {}, password: 'new-admin-password' })).status, 200);
    assert.deepEqual ([await alive (admin), await alive (adminOther)], [true, false]);
    const aliceAgain = await signIn ('alice', 'another-long-password');
    assert.equal (await alive (aliceAgain), true);
    assert.equal ((await save ({ ...aliceUser, enabled: false })).status, 200);
    assert.equal (await alive (aliceAgain), false);
    assert.equal ((await signIn ('alice', 'another-long-password')).response.status, 401);
    assert.equal ((await save ({ ...aliceUser, enabled: true })).status, 200);
    const aliceLast = await signIn ('alice', 'another-long-password');
    assert.equal (await alive (aliceLast), true);
    assert.equal ((await call ('/api/admin/users/alice', { method: 'DELETE', cookie: admin.cookie, headers: ui, body: { revision: store.user ('alice').revision } })).status, 200);
    assert.equal (await alive (aliceLast), false);
});

test ('failed sign-ins are delayed after five attempts, lock the user after ten and are audited', async t => {
    const { call, clock, signIn, state } = await fixture (t);
    const attempt = (user, secret = 'wrong-password') => call ('/api/session', { method: 'POST', body: { user, password: secret }, headers: ui });
    for (let failure = 1; failure <= 5; failure++) assert.equal ((await attempt ('alice')).status, 401);
    let throttled = await attempt ('alice', password);
    assert.equal (throttled.status, 429);
    assert.equal (throttled.headers.get ('retry-after'), '1');
    // Delays grow: 1, 2, 4, 8 seconds.
    for (const delay of [1, 2, 4, 8]) {
        clock.now += delay * 1000;
        assert.equal ((await attempt ('alice')).status, 401);
        throttled = await attempt ('alice');
        assert.equal (throttled.headers.get ('retry-after'), String (delay * 2));
    }
    clock.now += 16000;
    assert.equal ((await attempt ('alice')).status, 401);
    const lockedAt = clock.now;
    // Tenth failure: locked for 15 minutes, even with the right password and over Basic auth.
    throttled = await attempt ('alice', password);
    assert.equal (throttled.status, 429);
    assert.equal (throttled.headers.get ('retry-after'), '900');
    const basic = await call ('/api/echo', { headers: { Authorization: 'Basic ' + Buffer.from ('alice:' + password).toString ('base64') } });
    assert.equal (basic.status, 429);
    clock.now += 15 * 60000;
    assert.equal ((await signIn ()).response.status, 200);
    const audit = state.auditEntries (undefined, 100);
    assert.equal (audit.filter (entry => entry.action === 'session.failed').length, 10);
    const lockout = audit.find (entry => entry.action === 'session.lockout');
    assert.deepEqual ([lockout.user, lockout.target, lockout.detail.until], ['alice', 'alice', new Date (lockedAt + 15 * 60000).toISOString ()]);
    assert.equal (audit.at (-1).action, 'session.login');
    assert.equal (JSON.stringify (audit).includes ('wrong-password'), false);
    assert.equal (JSON.stringify (audit).includes (password), false);
});

test ('failures from one address are delayed across user names; Basic failures count too', async t => {
    const { call, signIn } = await fixture (t);
    for (let failure = 0; failure < 4; failure++) assert.equal ((await (await signIn ('nobody-' + failure, 'x')).response).status, 401);
    const basic = await call ('/api/echo', { headers: { Authorization: 'Basic ' + Buffer.from ('someone:wrong').toString ('base64') } });
    assert.equal (basic.status, 401);
    assert.match (basic.headers.get ('www-authenticate'), /^Basic/);
    const throttled = (await signIn ('admin')).response;
    assert.equal (throttled.status, 429);
    assert.equal (throttled.headers.get ('retry-after'), '1');
});

test ('with a one-minute idle time, last_seen is written often enough to keep an active session', async t => {
    const { call, clock, signIn } = await fixture (t, { settings: { idleMinutes: 1 } });
    const { cookie } = await signIn ();
    for (let step = 0; step < 5; step++) {
        clock.now += 40 * 1000;
        assert.equal ((await call ('/api/echo', { cookie, headers: ui })).status, 200, 'step ' + step);
    }
    clock.now += 61 * 1000;
    assert.equal ((await call ('/api/echo', { cookie, headers: ui })).status, 401);
});

test ('sessions are bound to the password hash: a new hash ends old cookies even when their sessions were not deleted', async t => {
    const { call, signIn, state, store } = await fixture (t);
    const { cookie } = await signIn ();
    const newHash = await argon2.hash ('a-completely-new-password');
    // As after a crash between saving the new hash and deleting the sessions.
    await store.update (draft => { draft.users.find (user => user.id === 'alice').passwordHash = newHash; });
    assert.equal ((await call ('/api/echo', { cookie, headers: ui })).status, 401);
    // A session stored before sessions were bound to a password does not authenticate either.
    const { createHash } = require ('node:crypto');
    state.createSession ({ idHash: createHash ('sha256').update ('legacy-token').digest ('hex'), user: 'alice', created: '2026-12-04T08:00:00.000Z',
        lastSeen: '2026-12-04T08:00:00.000Z', expires: '2026-12-06T08:00:00.000Z', address: '', userAgent: '' });
    assert.equal ((await call ('/api/echo', { cookie: 'borg_session=legacy-token', headers: ui })).status, 401);
});

test ('a password changed or an account disabled while Argon2 runs wins over the verification that started before', async t => {
    const { call, signIn, store } = await fixture (t);
    const verify = argon2.verify;
    let during;
    t.mock.method (argon2, 'verify', async (...args) => {
        const result = await verify (...args);
        const hook = during;
        during = undefined;
        await hook?.();
        return result;
    });
    const newHash = await argon2.hash ('a-completely-new-password');
    during = () => store.update (draft => { draft.users.find (user => user.id === 'alice').passwordHash = newHash; });
    assert.equal ((await signIn ()).response.status, 401);
    during = () => store.update (draft => { draft.users.find (user => user.id === 'admin').enabled = false; });
    const basic = await call ('/api/echo', { headers: { Authorization: 'Basic ' + Buffer.from ('admin:' + password).toString ('base64') } });
    assert.equal (basic.status, 401);
    assert.equal ((await signIn ('alice', 'a-completely-new-password')).response.status, 200);
});

test ('parallel sign-ins count against the throttle before Argon2 runs, and Argon2 runs only a few at a time', async t => {
    const verify = argon2.verify;
    let verifications = 0;
    t.mock.method (argon2, 'verify', async (...args) => {
        verifications++;
        await new Promise (resolve => { setTimeout (resolve, 100); });
        return verify (...args);
    });
    const { signIn, state } = await fixture (t);
    for (let failure = 0; failure < 4; failure++) assert.equal ((await signIn ('alice', 'wrong-password')).response.status, 401);
    verifications = 0;
    // The fifth failure is still being checked: the parallel attempts already count it.
    const statuses = (await Promise.all ([1, 2, 3].map (() => signIn ('alice', 'wrong-password')))).map (result => result.response.status).sort ();
    assert.deepEqual (statuses, [401, 429, 429]);
    assert.equal (verifications, 1);
    assert.equal (state.auditEntries (undefined, 100).filter (entry => entry.action === 'session.failed').length, 5);

    const gated = await fixture (t, { verifier: { concurrency: 1, queue: 0 } });
    const [first, second] = await Promise.all ([gated.signIn ('alice'), gated.signIn ('admin')]);
    assert.deepEqual ([first.response.status, second.response.status].sort (), [200, 429]);
    const refused = first.response.status === 429 ? first.response : second.response;
    assert.deepEqual ([await refused.json (), refused.headers.get ('retry-after')], [{ error: 'Too many sign-ins at once; try again shortly' }, '1']);
});

const hasOpenssl = spawnSync ('openssl', ['version']).status === 0;
test ('over HTTPS the session cookie is Secure', { skip: hasOpenssl ? false : 'openssl is required to create a test certificate' }, async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-tls-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    const made = spawnSync ('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
        '-keyout', path.join (dir, 'key.pem'), '-out', path.join (dir, 'cert.pem')], { encoding: 'utf8' });
    assert.equal (made.status, 0, made.stderr);
    const tls = { key: await fs.readFile (path.join (dir, 'key.pem')), cert: await fs.readFile (path.join (dir, 'cert.pem')) };
    const { url } = await fixture (t, { tls });
    const response = await new Promise ((resolve, reject) => {
        const body = JSON.stringify ({ user: 'alice', password });
        const request = https.request (url + '/api/session', { method: 'POST', rejectUnauthorized: false,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength (body), ...ui } }, resolve);
        request.on ('error', reject);
        request.end (body);
    });
    response.resume ();
    assert.equal (response.statusCode, 200);
    assert.match (response.headers['set-cookie'][0], /; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
});

