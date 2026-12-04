const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const express = require ('express');
const argon2 = require ('argon2');
const { JSDOM } = require ('jsdom');
const { backupSchema } = require ('../dist/management-schema');
const { ManagementStore } = require ('../dist/management-store');
const { BackupService } = require ('../dist/backup-runtime');
const { StateStore } = require ('../dist/state-store');
const { AccessControl, protectMutation } = require ('../dist/access-control');
const { EventBus } = require ('../dist/events');
const { sessionRoutes } = require ('../dist/http/session');
const { eventRoutes } = require ('../dist/http/events');
const { installEventSource } = require ('./fake-event-source');

const password = 'events-test-password';
const delay = ms => new Promise (resolve => { setTimeout (resolve, ms); });
async function until (predicate, what) {
    for (const deadline = Date.now () + 10000; Date.now () < deadline; await delay (5)) if (await predicate ()) return;
    throw Error ('Timed out waiting for ' + what);
}
const destination = id => backupSchema.parse ({ id, name: id + ' disk', mode: 'local', repository: '/repo/' + id, sources: ['/srv'], index: false, enabled: true,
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

async function fixture (t, { execute = async () => 0 } = {}) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-events-'));
    const cwd = process.cwd ();
    process.chdir (dir);
    t.after (async () => { process.chdir (cwd); await fs.rm (dir, { recursive: true, force: true }); });
    const hash = await argon2.hash (password);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update (draft => {
        draft.backups.push (destination ('web'), destination ('mail'));
        draft.users.push ({ id: 'admin', enabled: true, admin: true, grants: [], passwordHash: hash },
            { id: 'alice', enabled: true, admin: false, grants: [{ backup: 'web', browse: true, restore: false, run: true }], passwordHash: hash },
            { id: 'bob', enabled: true, admin: false, grants: [{ backup: 'mail', browse: false, restore: false, run: true }, { backup: 'web', browse: false, restore: true, run: false }], passwordHash: hash });
    });
    const state = await StateStore.open (path.join (dir, 'var'));
    const events = new EventBus ();
    state.onJob (job => { events.emit ({ type: 'job', job }); });
    store.onChange (revision => { events.emit ({ type: 'config', revision }); });
    const access = new AccessControl (store, state, { events });
    const service = new BackupService (store, state, execute, { events });
    const app = express ();
    app.use (express.json ());
    app.use ('/api', sessionRoutes ({ access }));
    app.use ('/api', access.authenticate);
    app.use ('/api', protectMutation);
    app.use ('/api', eventRoutes ({ access, events, service, state, store, heartbeatMs: 40, logPollMs: 10 }));
    app.use ((error, _req, res, _next) => { res.status (error.status ?? 500).json ({ error: error.message }); });
    const server = app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    t.after (async () => { await service.stop (); state.close (); server.closeAllConnections (); await new Promise (resolve => { server.close (resolve); }); });
    const url = 'http://127.0.0.1:' + server.address ().port;
    const basic = user => ({ Authorization: 'Basic ' + Buffer.from (user + ':' + password).toString ('base64') });
    const open = (user, route = '/api/events') => stream (url + route, basic (user));
    return { access, events, open, service, state, store, url, basic };
}

test ('the event stream delivers job, progress, schedule, configuration and legacy events filtered per user', async t => {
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
    await until (() => ofType (alice, 'job').some (data => data.run.state === 'running'), 'running event');
    const queued = ofType (alice, 'job')[0];
    assert.equal (queued.kind, 'backup');
    assert.deepEqual ([queued.run.id, queued.run.backupId, queued.run.state, queued.run.action], [run.id, 'web', 'queued', 'backup']);
    events.emit ({ type: 'progress', id: run.id, target: 'web', progress: { files: 10, originalBytes: 1, compressedBytes: 1, deduplicatedBytes: 1, path: '/srv/a', updatedAt: 'now' } });
    finish ();
    await until (() => ofType (alice, 'job').some (data => data.run.state === 'done'), 'done event');
    await until (() => ofType (admin, 'job').some (data => data.run.state === 'done'), 'admin done event');
    assert.deepEqual (ofType (alice, 'progress'), [{ id: run.id, progress: { files: 10, originalBytes: 1, compressedBytes: 1, deduplicatedBytes: 1, path: '/srv/a', updatedAt: 'now' } }]);
    // Bob may run "mail" only: nothing about "web" runs.
    service.publishSchedule (new Date ('2026-12-04T10:00:00Z'));
    state.putJob ({ id: 'restore-1', kind: 'restore', target: 'web', origin: 'manual', requestedBy: 'bob', state: 'queued', queuedAt: '2026-12-04T10:00:00.000Z',
        message: 'queued', handle: 'abcd0001', params: { archive: '2026-12-01-030000', list: ['etc/hosts'], short: 'etc/hosts...', directory: '/restore' } });
    events.emit ({ type: 'legacy', entry: { id: null, handle: null, state: 'backup', archive: 'system', short: 'backup done', info: 'legacy line', tschedule: null, texecute: null, tfinish: null } });
    await store.update (draft => { draft.backups[0].name = 'renamed'; });
    for (const client of [admin, alice, bob]) await until (() => ofType (client, 'config').length === 1, 'config event');
    assert.deepEqual (ofType (bob, 'job').map (data => data.kind), ['restore']);
    assert.deepEqual (ofType (bob, 'progress'), []);
    assert.equal (ofType (bob, 'job')[0].restore.handle, 'abcd0001');
    assert.equal (ofType (bob, 'job')[0].restore.cancellable, true);
    assert.deepEqual (ofType (alice, 'job').filter (data => data.kind === 'restore'), []);
    assert.equal (ofType (admin, 'job').filter (data => data.kind === 'restore').length, 1);
    assert.deepEqual (ofType (alice, 'schedule'), [{ nextRuns: { web: '2026-12-05T03:00:00.000Z' } }]);
    assert.deepEqual (ofType (bob, 'schedule'), [{ nextRuns: { mail: '2026-12-05T03:00:00.000Z' } }]);
    assert.deepEqual (ofType (admin, 'schedule'), [{ nextRuns: { web: '2026-12-05T03:00:00.000Z', mail: '2026-12-05T03:00:00.000Z' } }]);
    // An unchanged schedule is not sent again.
    service.publishSchedule (new Date ('2026-12-04T10:00:10Z'));
    assert.deepEqual (ofType (admin, 'legacy'), [{ entry: { id: null, handle: null, state: 'backup', archive: 'system', short: 'backup done', info: 'legacy line', tschedule: null, texecute: null, tfinish: null } }]);
    assert.deepEqual ([ofType (alice, 'legacy'), ofType (bob, 'legacy')], [[], []]);
    assert.deepEqual (ofType (alice, 'config'), [{ revision: store.snapshot ().revision }]);
    // Permissions are those of the moment: without the grant, alice no longer hears of web runs.
    await store.update (draft => { draft.users.find (user => user.id === 'alice').grants = []; });
    const before = ofType (alice, 'job').length;
    service.enqueue ('web');
    await service.idle ();
    await until (() => ofType (admin, 'job').filter (data => data.run?.state === 'done').length === 2, 'second run');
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
    const { open, service } = await fixture (t, { execute: async (_backup, _credential, run) => {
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
    assert.equal ((await open ('bob', '/api/runs/' + run.id + '/log/stream')).response.status, 403);
    assert.equal ((await open ('alice', '/api/runs/unknown/log/stream')).response.status, 404);
    const client = await open ('alice', '/api/runs/' + run.id + '/log/stream');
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
    const replay = await open ('alice', '/api/runs/' + run.id + '/log/stream');
    await until (() => replay.ended, 'replay end');
    assert.ok (ofType (replay, 'output')[0].text.endsWith ('newest line\nfinal line ✓\n'));
    await fs.rm ('log/backups/' + run.id + '.log');
    const missing = await open ('admin', '/api/runs/' + run.id + '/log/stream');
    await until (() => missing.ended, 'missing log end');
    assert.deepEqual (ofType (missing, 'output'), [{ text: '', truncated: false, available: false }]);
});

test ('pages load a snapshot on every (re)connect and apply events that arrive meanwhile afterwards', async t => {
    const dom = new JSDOM (await fs.readFile (require.resolve ('../public/index.html'), 'utf8'), { url: 'http://localhost/', runScripts: 'outside-only' });
    t.after (() => dom.window.close ());
    const Fake = installEventSource (dom.window);
    const timers = [];
    dom.window.setTimeout = (callback, ms) => { timers.push ({ callback, ms }); };
    const intervals = [];
    dom.window.setInterval = (_callback, ms) => { intervals.push (ms); };
    let respond;
    const requests = [];
    dom.window.fetch = (url, options) => {
        requests.push (url);
        if (url === '/api/session') return Promise.resolve ({ ok: false, status: 401, json: async () => ({}) });
        return new Promise (resolve => { respond = value => { resolve ({ ok: true, status: 200, json: async () => structuredClone (value) }); }; });
    };
    dom.window.eval (await fs.readFile (require.resolve ('../public/session.js'), 'utf8'));
    dom.window.eval (await fs.readFile (require.resolve ('../public/index.js'), 'utf8'));
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise (resolve => { setImmediate (resolve); }); };
    const doc = dom.window.document;
    const runs = () => [...doc.querySelectorAll ('#backup-runs p')].map (row => row.textContent);
    const source = Fake.instances[0];
    assert.equal (source.url, '/api/events');
    assert.deepEqual (requests, []);
    // No polling: only a slow safety refresh.
    assert.deepEqual (intervals, [300000]);
    source.open (); await settle ();
    assert.deepEqual (requests, ['/api/status']);
    const run = { id: 'r1', backupId: 'web', destinationName: 'Local', state: 'running', message: 'Running', queuedAt: '2026-12-04T03:00:00Z', archive: 'web-1' };
    // Arrives while the snapshot loads: applied after it, not overwritten by it.
    source.emit ('job', { kind: 'backup', run: { ...run, state: 'done', message: 'Backup operation finished' } });
    respond ({ admin: true, backups: {}, state: [], scheduled: [{ id: 'web', name: 'Local', enabled: true, nextRun: '2026-12-05T03:00:00Z', canRun: true }], backupRuns: [run] });
    await settle ();
    assert.match (runs ()[0], /^Local: Succeeded — Backup operation finished/);
    source.emit ('job', { kind: 'restore', restore: { id: 'x', handle: 'abcd0001', state: 'run', archive: 'a', short: 'etc/...', info: 'running', tschedule: 1, texecute: 2, tfinish: null } });
    source.emit ('legacy', { entry: { id: null, handle: null, state: 'backup', archive: 'system', short: 'backup done', info: 'legacy line', tschedule: null, texecute: null, tfinish: null } });
    const activity = [...doc.querySelectorAll ('#state li')].map (row => row.textContent);
    assert.match (activity[0], /legacy line/);
    assert.match (activity[1], /abcd0001/);
    source.emit ('schedule', { nextRuns: { web: '2026-12-06T03:00:00Z' } });
    assert.match (doc.getElementById ('scheduled').textContent, new RegExp (new Date ('2026-12-06T03:00:00Z').toLocaleString ().replace (/[.*+?^${}()|[\]\\]/g, '\\$&')));
    // A dropped connection reconnects by itself and reloads the snapshot on open.
    source.fail (false);
    assert.equal (timers.length, 0);
    source.open (); await settle ();
    assert.equal (requests.filter (url => url === '/api/status').length, 2);
    respond ({ admin: true, backups: {}, state: [], scheduled: [], backupRuns: [] });
    await settle ();
    assert.equal (doc.getElementById ('backup-runs').textContent, 'No backup runs yet.');
    source.emit ('config', { revision: 4 });
    assert.equal (requests.filter (url => url === '/api/status').length, 3);
    // A refused stream (signed out): the session check leads to the sign-in page; reconnect later.
    source.fail ();
    assert.equal (requests.at (-1), '/api/session');
    assert.deepEqual (timers.map (timer => timer.ms), [5000]);
    timers[0].callback ();
    assert.equal (Fake.instances.length, 2);
});
