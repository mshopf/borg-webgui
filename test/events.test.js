const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const express = require ('express');
const argon2 = require ('argon2');
const { seed } = require ('./v2');
const { ManagementStore } = require ('../dist/config/management-store');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { StateStore } = require ('../dist/state/state-store');
const { AccessControl, protectMutation } = require ('../dist/auth/access-control');
const { EventBus } = require ('../dist/state/events');
const { sessionRoutes } = require ('../dist/http/session');
const { eventRoutes } = require ('../dist/http/events');

const password = 'events-test-password';
const delay = ms => new Promise (resolve => { setTimeout (resolve, ms); });
async function until (predicate, what) {
    for (const deadline = Date.now () + 10000; Date.now () < deadline; await delay (5)) if (await predicate ()) return;
    throw Error ('Timed out waiting for ' + what);
}
const destination = id => ({ id, name: id + ' disk', mode: 'local', repository: '/repo/' + id, sources: ['/srv'], index: false, enabled: true,
    schedule: { timezone: 'UTC', times: ['03:00'] } });

/** Reads a Server-Sent-Events response into `events` ({ type, data } and { comment }). */
async function stream (url, headers) {
    const controller = new AbortController ();
    const response = await fetch (url, { headers: { Accept: 'text/event-stream', ...headers }, signal: controller.signal });
    const result = { response, events: [], ended: false, close: () => { controller.abort (); } };
    if (response.status !== 200) return result;
    void (async () => {
        const decoder = new TextDecoder ();
        let buffer = '';
        try {
            for await (const chunk of response.body) {
                buffer += decoder.decode (chunk, { stream: true });
                for (let end = buffer.indexOf ('\n\n'); end >= 0; end = buffer.indexOf ('\n\n')) {
                    const event = {};
                    for (const line of buffer.slice (0, end).split ('\n')) {
                        if (line.startsWith (':')) event.comment = line.slice (1).trim ();
                        else if (line.startsWith ('event: ')) event.type = line.slice (7);
                        else if (line.startsWith ('data: ')) event.data = JSON.parse (line.slice (6));
                    }
                    result.events.push (event);
                    buffer = buffer.slice (end + 2);
                }
            }
        } catch { /* Aborted by the test. */ }
        result.ended = true;
    }) ();
    return result;
}
const ofType = (client, type) => client.events.filter (event => event.type === type).map (event => event.data);

async function fixture (t, { execute = async () => 0, heartbeatMs = 40 } = {}) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-events-'));
    const cwd = process.cwd ();
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); await fs.rm (dir, { recursive: true, force: true }); });
    const hash = await argon2.hash (password);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await seed (store, { backups: [destination ('web'), destination ('mail')], users: [{ id: 'admin', enabled: true, admin: true, access: {}, passwordHash: hash },
        { id: 'alice', enabled: true, admin: false, access: { web: 'operate' }, passwordHash: hash },
        { id: 'bob', enabled: true, admin: false, access: { mail: 'browse' }, passwordHash: hash }] });
    const state = await StateStore.open (path.join (dir, 'var'));
    const events = new EventBus ();
    state.onJob (job => { events.emit ({ type: 'job', job }); });
    store.onChange (changes => { events.emit ({ type: 'config', changes }); });
    const access = new AccessControl (store, state, { events });
    const service = new BackupService (store, state, execute, { events });
    const app = express ();
    app.use (express.json ());
    app.use ('/api', sessionRoutes ({ access }));
    app.use ('/api', access.authenticate);
    app.use ('/api', protectMutation);
    app.use ('/api', eventRoutes ({ access, events, service, state, store, heartbeatMs, logPollMs: 10 }));
    app.use ((error, _req, res, _next) => { res.status (error.status ?? 500).json ({ error: error.message }); });
    const server = app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    t.after (async () => { await service.stop (); state.close (); server.closeAllConnections (); await new Promise (resolve => { server.close (resolve); }); });
    const url = 'http://127.0.0.1:' + server.address ().port;
    const basic = user => ({ Authorization: 'Basic ' + Buffer.from (user + ':' + password).toString ('base64') });
    const open = (user, route = '/api/events') => stream (url + route, basic (user));
    return { access, events, open, service, state, store, url, basic };
}

test ('the event stream delivers job, progress, schedule and configuration events filtered by access level', async t => {
    let finish;
    const finished = new Promise (resolve => { finish = resolve; });
    const { events, open, service, state, store } = await fixture (t, { execute: async () => { await finished; return 0; } });
    const [admin, alice, bob] = await Promise.all (['admin', 'alice', 'bob'].map (user => open (user)));
    for (const client of [admin, alice, bob]) {
        assert.equal (client.response.headers.get ('content-type'), 'text/event-stream; charset=utf-8');
        assert.equal (client.response.headers.get ('cache-control'), 'no-store');
        assert.equal (client.response.headers.get ('x-accel-buffering'), 'no');
    }
    const run = service.enqueue ('web', 'backup', { requestedBy: 'alice' });
    await until (() => ofType (alice, 'job').some (data => data.job.state === 'running'), 'running event');
    const queued = ofType (alice, 'job')[0];
    assert.equal (queued.kind, 'backup');
    assert.deepEqual ([queued.job.id, queued.job.destinationId, queued.job.state, queued.job.kind, queued.job.sourceId], [run.id, 'web', 'queued', 'backup', 'web']);
    events.emit ({ type: 'progress', id: run.id, target: 'web', progress: { files: 10, originalBytes: 1, compressedBytes: 1, deduplicatedBytes: 1, path: '/srv/a', updatedAt: 'now' } });
    finish ();
    await until (() => ofType (alice, 'job').some (data => data.job.state === 'done'), 'done event');
    await until (() => ofType (admin, 'job').some (data => data.job.state === 'done'), 'admin done event');
    assert.deepEqual (ofType (alice, 'progress'), [{ id: run.id, destinationId: 'web', progress: { files: 10, originalBytes: 1, compressedBytes: 1, deduplicatedBytes: 1, path: '/srv/a', updatedAt: 'now' } }]);
    // Bob may browse "mail" only: nothing about "web" runs, but his own restore of "web".
    service.publishSchedule (new Date ('2026-12-04T10:00:00Z'));
    state.putJob ({ id: 'restore-1', kind: 'restore', target: 'web', origin: 'manual', requestedBy: 'bob', state: 'queued', queuedAt: '2026-12-04T10:00:00.000Z',
        message: 'queued', handle: 'abcd0001', params: { archive: '2026-12-01-030000', list: ['etc/hosts'], short: 'etc/hosts...', directory: '/restore' } });
    await store.update (draft => { draft.sources.find (source => source.id === 'web').name = 'renamed'; });
    for (const client of [admin, alice, bob]) await until (() => ofType (client, 'config').length === 1, 'config event');
    assert.deepEqual (ofType (bob, 'job').map (data => data.kind), ['restore']);
    assert.deepEqual (ofType (bob, 'progress'), []);
    assert.equal (ofType (bob, 'job')[0].restore.handle, 'abcd0001');
    assert.equal (ofType (bob, 'job')[0].restore.cancellable, true);
    assert.equal (ofType (bob, 'job')[0].job.restore.handle, 'abcd0001');
    // Operate includes restore: alice sees restores of "web".
    assert.equal (ofType (alice, 'job').filter (data => data.kind === 'restore').length, 1);
    assert.equal (ofType (alice, 'job').find (data => data.kind === 'restore').restore.cancellable, true);
    assert.equal (ofType (admin, 'job').filter (data => data.kind === 'restore').length, 1);
    assert.deepEqual (ofType (alice, 'schedule'), [{ nextRuns: { web: '2026-12-05T03:00:00.000Z' } }]);
    assert.deepEqual (ofType (bob, 'schedule'), [{ nextRuns: { mail: '2026-12-05T03:00:00.000Z' } }]);
    assert.deepEqual (ofType (admin, 'schedule'), [{ nextRuns: { web: '2026-12-05T03:00:00.000Z', mail: '2026-12-05T03:00:00.000Z' } }]);
    // An unchanged schedule is not sent again.
    service.publishSchedule (new Date ('2026-12-04T10:00:10Z'));
    // Configuration changes name what changed, as far as the user may see it.
    const change = [{ collection: 'sources', id: 'web', revision: 2 }];
    assert.deepEqual ([ofType (admin, 'config'), ofType (alice, 'config'), ofType (bob, 'config')], [[{ changes: change }], [{ changes: change }], [{ changes: [] }]]);
    // Permissions are those of the moment: without access, alice no longer hears of web runs.
    await store.update (draft => { draft.users.find (user => user.id === 'alice').access = {}; });
    const before = ofType (alice, 'job').length;
    service.enqueue ('web');
    await service.idle ();
    await until (() => ofType (admin, 'job').filter (data => data.job.state === 'done' && data.kind === 'backup').length === 2, 'second run');
    assert.equal (ofType (alice, 'job').length, before);
    // Heartbeats are comments.
    await until (() => admin.events.some (event => event.comment === 'heartbeat'), 'heartbeat');
    for (const client of [admin, alice, bob]) client.close ();
    await until (() => events.size === 0, 'unsubscribed streams');
});

test ('event streams close when the session ends or the user is disabled', async t => {
    const { access, events, open, store, url } = await fixture (t);
    const signIn = async user => (await fetch (url + '/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'borg-webgui' },
        body: JSON.stringify ({ user, password }) })).headers.get ('set-cookie').split (';')[0];
    const cookie = await signIn ('alice');
    const other = await signIn ('alice');
    const first = await stream (url + '/api/events', { Cookie: cookie });
    const second = await stream (url + '/api/events', { Cookie: other });
    assert.equal (first.response.status, 200);
    const signOut = await fetch (url + '/api/session', { method: 'DELETE', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'borg-webgui' }, body: '{}' });
    assert.equal (signOut.status, 204);
    await until (() => first.ended, 'signed-out stream to end');
    assert.equal (second.ended, false);
    assert.equal ((await stream (url + '/api/events', { Cookie: cookie })).response.status, 401);
    const basic = await open ('alice');
    await store.update (draft => { draft.users.find (user => user.id === 'alice').enabled = false; });
    access.endSessions ('alice');
    await until (() => second.ended && basic.ended, 'streams of the disabled user to end');
    await until (() => events.size === 0, 'unsubscribed streams');
});

test ('the log stream sends the last 64 KiB, then appended text, and ends with the run', async t => {
    let finish;
    const finished = new Promise (resolve => { finish = resolve; });
    let started;
    const running = new Promise (resolve => { started = resolve; });
    const { open, service } = await fixture (t, { execute: async (_plan, run) => {
        await fs.mkdir ('log/backups', { recursive: true });
        // A multi-byte character straddles the 64 KiB boundary.
        await fs.writeFile ('log/backups/' + run.id + '.log', 'old\n' + 'ä'.repeat (40000) + '\nnewest line\n');
        started ();
        await finished;
        await fs.appendFile ('log/backups/' + run.id + '.log', 'final line ✓\n');
        return 0;
    } });
    const run = service.enqueue ('web');
    await running;
    // Bob cannot see web's jobs at all; alice may see and operate them.
    assert.equal ((await open ('bob', '/api/jobs/' + run.id + '/log/stream')).response.status, 404);
    assert.equal ((await open ('alice', '/api/jobs/unknown/log/stream')).response.status, 404);
    const client = await open ('alice', '/api/jobs/' + run.id + '/log/stream');
    await until (() => ofType (client, 'output').length === 1, 'initial output');
    const [output] = ofType (client, 'output');
    assert.equal (output.truncated, true);
    assert.equal (output.available, true);
    assert.ok (output.text.startsWith ('ää'));
    assert.ok (output.text.endsWith ('\nnewest line\n'));
    assert.ok (Buffer.byteLength (output.text) <= 64 * 1024);
    assert.equal (client.ended, false);
    finish ();
    await until (() => client.ended, 'end of the log stream');
    assert.equal (ofType (client, 'append').map (data => data.text).join (''), 'final line ✓\n');
    assert.deepEqual (ofType (client, 'end'), [{ state: 'done' }]);
    // A finished run sends its log and ends at once; a run without log says so.
    const replay = await open ('alice', '/api/jobs/' + run.id + '/log/stream');
    await until (() => replay.ended, 'replay end');
    assert.ok (ofType (replay, 'output')[0].text.endsWith ('newest line\nfinal line ✓\n'));
    await fs.rm ('log/backups/' + run.id + '.log');
    const missing = await open ('admin', '/api/jobs/' + run.id + '/log/stream');
    await until (() => missing.ended, 'missing log end');
    assert.deepEqual (ofType (missing, 'output'), [{ text: '', truncated: false, available: false }]);
});


test ('streams recheck access before sending, not only at the heartbeat', async t => {
    let finish;
    const finished = new Promise (resolve => { finish = resolve; });
    t.after (() => { finish (); });
    let started;
    const running = new Promise (resolve => { started = resolve; });
    const { open, service, store } = await fixture (t, { heartbeatMs: 60000, execute: async (_plan, run) => {
        await fs.mkdir ('log/backups', { recursive: true });
        await fs.writeFile ('log/backups/' + run.id + '.log', 'first line\n');
        started ();
        await finished;
        return 0;
    } });
    const run = service.enqueue ('web');
    await running;
    const log = await open ('alice', '/api/jobs/' + run.id + '/log/stream');
    const events = await open ('alice');
    await until (() => ofType (log, 'output').length === 1, 'initial output');
    // Alice is moved down to browse: the log stream ends before the next piece, without an end event.
    await store.update (draft => { draft.users.find (user => user.id === 'alice').access = { web: 'browse' }; });
    await fs.appendFile ('log/backups/' + run.id + '.log', 'secret line\n');
    await until (() => log.ended, 'the log stream of the downgraded user to end');
    assert.deepEqual ([ofType (log, 'append'), ofType (log, 'end')], [[], []]);
    // A new password ends the event stream at its next event, even though no session was deleted.
    assert.equal (events.ended, false);
    const hash = await argon2.hash ('another-events-password');
    await store.update (draft => { draft.users.find (user => user.id === 'alice').passwordHash = hash; });
    await until (() => events.ended, 'the event stream after the password change to end');
    assert.equal (ofType (events, 'config').length, 1);
});
