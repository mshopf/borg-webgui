// Notification settings, change-based notifications by email (fake sendmail) and webhook, and Prometheus metrics.
process.env.TZ = 'UTC';
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const http = require ('node:http');
const os = require ('node:os');
const path = require ('node:path');
const { randomUUID } = require ('node:crypto');
const express = require ('express');
const argon2 = require ('argon2');
const { ManagementStore } = require ('../dist/config/management-store');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { StateStore } = require ('../dist/state/state-store');
const { Maintenance } = require ('../dist/backup/maintenance');
const { Notifier, notificationRoutes, sendMail } = require ('../dist/monitoring/notifications');
const { metricsRoutes } = require ('../dist/http/metrics');
const { AccessControl, protectMutation } = require ('../dist/auth/access-control');
const { managementRouter } = require ('../dist/http/management-api');

const password = 'notification-test-password';

async function sandbox (t) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-notifications-'));
    const cleanups = [];
    t.after (async () => { for (const cleanup of cleanups.reverse ()) await cleanup (); await fs.rm (dir, { recursive: true, force: true }); });
    const hash = await argon2.hash (password);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update (draft => {
        draft.repositories.push ({ id: 'local', name: 'Local', location: '/repo/local', maintenance: { checkEveryDays: 7 } }, { id: 'mail-repo', name: 'Mail array', location: '/repo/mail' });
        draft.sources.push ({ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'],
            destinations: [{ id: 'web-local', name: 'Local', repository: 'local', enabled: true, schedule: { timezone: 'UTC', times: ['03:00'] } }] },
        { id: 'mail', name: 'Mail', origin: { type: 'local' }, paths: ['/var/mail'], destinations: [{ id: 'mail-local', name: 'Local', repository: 'mail-repo' }] });
        draft.users.push ({ id: 'admin', admin: true, passwordHash: hash }, { id: 'operator', passwordHash: hash, access: { web: 'operate' } },
            { id: 'reader', passwordHash: hash, access: { '*': 'browse' } });
    });
    const state = await StateStore.open (path.join (dir, 'var'));
    cleanups.push (() => { state.close (); });
    // A sendmail that keeps every message; it fails while `fail-mail` exists.
    await fs.mkdir (path.join (dir, 'bin'));
    const sendmail = path.join (dir, 'bin/sendmail');
    await fs.writeFile (sendmail, `#!/bin/sh
[ -e "${dir}/fail-mail" ] && { echo "mail system down" >&2; exit 75; }
echo "ARGS $*" >> "${dir}/mail.txt"; cat >> "${dir}/mail.txt"; echo "<<<END" >> "${dir}/mail.txt"
`, { mode: 0o755 });
    // A webhook receiver; it answers 500 while `failing` is set.
    const received = [];
    // `hold`: answers wait for it (a slow receiver).
    const receiver = { failing: false, hold: Promise.resolve () };
    const hook = http.createServer ((req, res) => {
        let body = '';
        req.on ('data', chunk => { body += chunk; });
        req.on ('end', () => { void receiver.hold.then (() => {
            received.push ({ path: req.url, authorization: req.headers.authorization, body: JSON.parse (body) }); res.writeHead (receiver.failing ? 500 : 204).end ();
        }); });
    });
    hook.listen (0);
    await new Promise (resolve => { hook.once ('listening', resolve); });
    cleanups.push (() => new Promise (resolve => { hook.close (resolve); }));
    let now = new Date ('2026-12-04T10:00:00Z');
    const clock = () => now;
    const config = { stale_hours: 36, maintenance_time: '05:00', low_disk_percent: 10, sendmail_path: sendmail };
    const service = new BackupService (store, state, async () => 0, { clock });
    const spaces = {};
    const maintenance = new Maintenance (store, state, service, { config: () => config, clock, statfs: async location => {
        if (!spaces[location]) throw Error ('missing');
        return spaces[location];
    } });
    const notifier = new Notifier (store, state, maintenance, { config: () => config, clock });
    cleanups.push (async () => { await notifier.stop (); await service.stop (); });
    const mails = async () => {
        const text = await fs.readFile (path.join (dir, 'mail.txt'), 'utf8').catch (() => '');
        return text.split ('<<<END\n').filter (Boolean);
    };
    const hookUrl = 'http://127.0.0.1:' + hook.address ().port + '/hook/secret-path';
    return { dir, store, state, service, maintenance, notifier, received, receiver, mails, hookUrl, spaces, config,
        setNow: value => { now = new Date (value); }, advance: ms => { now = new Date (now.getTime () + ms); } };
}
async function serve (t, { store, state, notifier, maintenance, config }) {
    const access = new AccessControl (store, state);
    const service = new BackupService (store, state, async () => 0);
    const app = express ();
    app.use (express.json ());
    app.use (metricsRoutes ({ access, config: () => config, maintenance, state, store, clock: () => new Date ('2026-12-04T12:00:00Z') }));
    app.use ('/api', access.authenticate);
    app.use ('/api', protectMutation);
    app.use ('/api/admin', notificationRoutes ({ access, notifier, state }));
    app.use ('/api/admin', managementRouter ({ store, service, access, state, onChanged: async () => {} }));
    app.use ((error, _req, res, _next) => { res.status (error.name === 'ZodError' ? 400 : error.status ?? 500).json ({ error: error.message }); });
    const server = app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    t.after (async () => { await service.stop (); server.closeAllConnections (); await new Promise (resolve => { server.close (resolve); }); });
    const url = 'http://127.0.0.1:' + server.address ().port;
    return (user, route, method = 'GET', body, headers = {}) => fetch (url + route, { method, headers: {
        ...user ? { Authorization: 'Basic ' + Buffer.from (user + ':' + password).toString ('base64') } : {}, 'Content-Type': 'application/json', 'X-Requested-With': 'borg-webgui', ...headers
    }, body: body === undefined ? undefined : JSON.stringify (body) });
}
const job = fields => ({ id: randomUUID (), kind: 'backup', target: 'web-local', sourceId: 'web', sourceName: 'Web', destinationName: 'Local', origin: 'scheduled',
    state: 'done', queuedAt: '2026-12-04T03:00:00.000Z', startedAt: '2026-12-04T03:00:01.000Z', finishedAt: '2026-12-04T03:10:00.000Z', message: 'Backup operation finished', ...fields });
async function configure (store, notifications) {
    await store.update ((draft, _secrets, tokens) => {
        Object.assign (draft.settings.notifications, notifications);
        tokens.set ('webhook-token', 'webhook-bearer-token-1234');
    });
}

test ('notifications report the begin and end of each problem, at most once an hour, and survive a restart', async t => {
    const { store, state, maintenance, notifier, received, mails, hookUrl, setNow, advance, config } = await sandbox (t);
    state.observeDestination ('web-local', 'schedule', 'local', new Date ('2026-12-04T00:00:00Z'));
    // Problems that exist before notifications are configured are not reported afterwards.
    state.putJob (job ({ state: 'skipped', message: 'Missed: the server was not running at 03:00 (UTC)', startedAt: undefined }));
    notifier.evaluate ();
    await configure (store, { email: ['ops@example.org', 'backup@example.org'], webhook: hookUrl });
    notifier.evaluate ();
    await notifier.idle ();
    assert.deepEqual ([await mails (), received], [[], []]);

    // The first failure is reported by mail and webhook.
    const failure = job ({ queuedAt: '2026-12-04T09:00:00.000Z', state: 'error', exitCode: 2, message: 'Backup operation failed; see log' });
    state.putJob (failure);
    notifier.evaluate ();
    await notifier.idle ();
    const [mail] = await mails ();
    assert.match (mail, /^ARGS -t -oi\nTo: ops@example\.org, backup@example\.org\nSubject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=\n/);
    assert.equal (Buffer.from (/Subject: =\?UTF-8\?B\?(.*)\?=/.exec (mail)[1], 'base64').toString (), '[borg-webgui] Web → Local: backup failed');
    assert.match (mail, /\nAuto-Submitted: auto-generated\n\nWeb → Local: backup failed\n\nBackup operation failed; see log\n\nSince: 2026-12-04T10:00:00.000Z\nJob: /);
    assert.equal (received.length, 1);
    assert.equal (received[0].path, '/hook/secret-path');
    assert.equal (received[0].authorization, 'Bearer webhook-bearer-token-1234');
    const problem = received[0].body;
    assert.deepEqual ([problem.event, problem.kind, problem.level, problem.title, problem.jobId, problem.subject],
        ['problem', 'failed', 'error', 'Web → Local: backup failed', failure.id, { type: 'destination', id: 'web-local', name: 'Web → Local', sourceId: 'web' }]);
    // The missed slot ended with that run; it had never been reported, so its end is not either.
    // A run cancelled by a user ends nothing; another failure is no news.
    state.putJob (job ({ queuedAt: '2026-12-04T09:20:00.000Z', state: 'cancelled', message: 'Cancelled' }));
    notifier.evaluate ();
    await notifier.idle ();
    assert.equal (received.length, 1);
    advance (60000);
    state.putJob (job ({ queuedAt: '2026-12-04T09:30:00.000Z', state: 'interrupted', message: 'Server stopped before this run finished' }));
    notifier.evaluate ();
    await notifier.idle ();
    assert.equal (received.length, 1);
    // A success within the hour waits; the next failure within it is no news either; then the recovery after the hour.
    advance (60000);
    state.putJob (job ({ queuedAt: '2026-12-04T09:40:00.000Z' }));
    notifier.evaluate ();
    await notifier.idle ();
    assert.equal (received.length, 1);
    setNow ('2026-12-04T11:00:00Z');
    notifier.evaluate ();
    await notifier.idle ();
    assert.deepEqual (received.slice (1).map (item => [item.body.event, item.body.level, item.body.title, item.body.detail]),
        [['recovery', 'ok', 'Web → Local: backup succeeded again', 'Was: Web → Local: backup failed']]);
    assert.match ((await mails ())[1], /Subject: =\?UTF-8\?B\?/);
    // A restart remembers what was reported.
    const restarted = new Notifier (store, state, maintenance, { config: () => config, clock: () => new Date ('2026-12-04T11:30:00Z') });
    restarted.evaluate ();
    await restarted.idle ();
    assert.equal (received.length, 2);

    // Warnings are only sent with the setting, stale destinations with the hours of the settings.
    state.putJob (job ({ queuedAt: '2026-12-04T11:00:00.000Z', finishedAt: '2026-12-04T11:05:00.000Z', state: 'warning', exitCode: 1 }));
    setNow ('2026-12-04T12:10:00Z');
    notifier.evaluate ();
    await notifier.idle ();
    assert.equal (received.length, 2);
    await store.update (draft => { draft.settings.notifications.warnings = true; draft.settings.notifications.staleHours = 2; });
    state.putJob (job ({ queuedAt: '2026-12-04T12:00:00.000Z', finishedAt: '2026-12-04T12:05:00.000Z' }));
    setNow ('2026-12-04T12:15:00Z');
    notifier.evaluate ();
    state.putJob (job ({ queuedAt: '2026-12-04T12:20:00.000Z', finishedAt: '2026-12-04T12:25:00.000Z', state: 'warning', exitCode: 1 }));
    setNow ('2026-12-04T14:30:00Z');
    notifier.evaluate ();
    await notifier.idle ();
    assert.deepEqual (received.slice (2).map (item => [item.body.kind, item.body.title]).sort (), [
        ['stale', 'Web → Local: no successful backup for 2 hours'], ['warning', 'Web → Local: backup finished with warnings']]);
    // A removed destination is forgotten without a message.
    await store.update (draft => {
        draft.sources = draft.sources.filter (source => source.id !== 'web');
        for (const user of draft.users) delete user.access.web;
    });
    setNow ('2026-12-04T16:00:00Z');
    notifier.evaluate ();
    await notifier.idle ();
    assert.equal (received.length, 4);
    assert.deepEqual (state.notificationStates (), []);
});

test ('repository checks and disk space are reported; delivery failures are audited and never thrown', async t => {
    const { store, state, maintenance, notifier, received, receiver, mails, hookUrl, dir, spaces, setNow } = await sandbox (t);
    await configure (store, { email: ['ops@example.org'], webhook: hookUrl });
    // Checks were enabled at 10:00 on December 4th and never ran.
    spaces['/repo/mail'] = { bavail: 3, blocks: 100, bsize: 1000 };
    maintenance.tick ();
    await maintenance.refreshSpace ();
    notifier.evaluate ();
    await notifier.idle ();
    assert.deepEqual (received.map (item => [item.body.kind, item.body.subject.id, item.body.detail]), [['low-disk', 'mail-repo', '3.0 kB of 100.0 kB free']]);
    setNow ('2026-12-12T10:00:01Z');
    state.updateRepositoryStatus ('local', '/repo/local', status => { Object.assign (status, { lastCheckAt: '2026-12-12T09:00:00.000Z', lastCheckResult: 'failed', lastCheckJob: 'job-1' }); });
    // Both channels fail now.
    receiver.failing = true;
    await fs.writeFile (path.join (dir, 'fail-mail'), '');
    notifier.evaluate ();
    await notifier.idle ();
    assert.deepEqual (received.slice (1).map (item => [item.body.kind, item.body.level, item.body.jobId]), [['check-failed', 'error', 'job-1']]);
    const audit = state.auditEntries (undefined, 100).filter (entry => entry.action === 'notification.failed');
    assert.deepEqual (audit.map (entry => [entry.user, entry.target, entry.detail.error]), [['system', 'email', 'sendmail exited with code 75: mail system down'], ['system', 'webhook', 'HTTP 500']]);
    assert.equal (JSON.stringify (audit).includes ('secret-path'), false);
    assert.equal ((await mails ()).length, 1);
    // Unreachable receivers fail the same way.
    await fs.rm (path.join (dir, 'fail-mail'));
    await store.update (draft => { draft.settings.notifications.webhook = 'http://127.0.0.1:1/unreachable'; draft.settings.notifications.email = []; });
    const results = await notifier.test ('admin');
    assert.equal (results.length, 1);
    assert.deepEqual ([results[0].channel, results[0].ok], ['webhook', false]);
    assert.match (results[0].error, /fetch failed/);
});

test ('administrators edit the settings with write-only tokens and send a test notification', async t => {
    const context = await sandbox (t);
    const { store, state, received, hookUrl, mails, dir } = context;
    const call = await serve (t, context);
    const config = await (await call ('admin', '/api/admin/config')).json ();
    assert.deepEqual (config.settings, { revision: 1, notifications: { email: [], webhook: null, staleHours: null, warnings: false, hasWebhookToken: false },
        metrics: { enabled: false, hasToken: false } });
    // Nothing configured: the test is a conflict.
    assert.equal ((await call ('admin', '/api/admin/notifications/test', 'POST', {})).status, 409);
    const changes = [];
    store.onChange (list => { changes.push (...list); });
    const saved = await call ('admin', '/api/admin/settings', 'PUT', { revision: 1, settings: { ...config.settings,
        notifications: { ...config.settings.notifications, email: ['ops@example.org'], webhook: hookUrl, webhookToken: 'webhook-bearer-token-1234' },
        metrics: { enabled: true, token: 'metrics-bearer-token-5678' } } });
    assert.equal (saved.status, 200);
    const body = await saved.json ();
    assert.deepEqual ([body.revision, body.settings.notifications.hasWebhookToken, body.settings.metrics.hasToken, body.changes], [2, true, true, [{ collection: 'settings', id: 'settings', revision: 2 }]]);
    assert.deepEqual (changes, [{ collection: 'settings', id: 'settings', revision: 2 }]);
    for (const name of ['webhook-token', 'metrics-token']) assert.equal ((await fs.stat (path.join (dir, 'etc/secrets', name))).mode & 0o777, 0o600);
    assert.equal (JSON.stringify (await (await call ('admin', '/api/admin/config')).json ()).includes ('bearer-token'), false);
    // A stale revision conflicts; invalid values are rejected; tokens are set or cleared, not both.
    assert.equal ((await call ('admin', '/api/admin/settings', 'PUT', { revision: 1, settings: {} })).status, 409);
    for (const settings of [{ notifications: { email: ['not an address'] } }, { notifications: { email: ['a@b\nBcc: c@d'] } }, { notifications: { webhook: 'ftp://host/' } },
        { notifications: { staleHours: 0 } }, { metrics: { token: 'short' } }, { metrics: { token: 'metrics-bearer-token-5678', clearToken: true } }, { other: true }]) {
        assert.equal ((await call ('admin', '/api/admin/settings', 'PUT', { revision: 2, settings })).status, 400, JSON.stringify (settings));
    }
    assert.equal ((await call ('operator', '/api/admin/settings', 'PUT', { revision: 2, settings: {} })).status, 403);
    // Saving without tokens keeps them; clearing removes one.
    const kept = await (await call ('admin', '/api/admin/settings', 'PUT', { revision: 2, settings: { ...body.settings, metrics: { enabled: true, clearToken: true } } })).json ();
    assert.deepEqual ([kept.settings.notifications.hasWebhookToken, kept.settings.metrics.hasToken], [true, false]);
    assert.equal (store.secret ('webhook-token'), 'webhook-bearer-token-1234');
    // The test reaches both channels.
    assert.equal ((await call ('operator', '/api/admin/notifications/test', 'POST', {})).status, 403);
    const tested = await (await call ('admin', '/api/admin/notifications/test', 'POST', {})).json ();
    assert.deepEqual (tested.results, [{ channel: 'email', ok: true }, { channel: 'webhook', ok: true }]);
    assert.deepEqual ([received[0].body.event, received[0].body.title, received[0].body.detail], ['test', 'Test notification', 'Sent by admin to check the notification settings.']);
    assert.match ((await mails ())[0], /Subject: \[borg-webgui\] Test notification\n/);
    const audit = state.auditEntries (undefined, 100).filter (entry => entry.action.startsWith ('settings') || entry.action.startsWith ('notification'));
    assert.deepEqual (audit.map (entry => entry.action), ['settings.save', 'settings.save', 'notification.test']);
    assert.deepEqual ([audit[0].detail.webhookHost, audit[0].detail.webhookTokenChanged, audit[0].detail.metricsTokenChanged], [new URL (hookUrl).host, true, true]);
    assert.equal (JSON.stringify (audit).includes ('secret-path') || JSON.stringify (audit).includes ('bearer-token'), false);
});

test ('metrics: disabled by default, then for a bearer token or an operate login, filtered by access', async t => {
    const context = await sandbox (t);
    const { store, state, maintenance, spaces } = context;
    const call = await serve (t, context);
    assert.equal ((await call ('admin', '/metrics')).status, 404);
    await store.update ((draft, _secrets, tokens) => { draft.settings.metrics.enabled = true; tokens.set ('metrics-token', 'metrics-bearer-token-5678'); });
    state.putJob (job ({ statistics: { originalBytes: 1000, compressedBytes: 600, deduplicatedBytes: 50, files: 7 } }));
    state.putJob (job ({ queuedAt: '2026-12-04T09:00:00.000Z', startedAt: '2026-12-04T09:00:00.000Z', finishedAt: '2026-12-04T09:01:30.000Z', state: 'error', exitCode: 2 }));
    state.putJob (job ({ kind: 'restore', target: 'mail-local', queuedAt: '2026-12-04T11:00:00.000Z', state: 'waiting', finishedAt: undefined, handle: 'abcd0001', requestedBy: 'admin',
        params: { archive: '2026-12-01-030000', list: ['etc/'], short: 'etc/...', directory: '/r' } }));
    state.updateRepositoryStatus ('local', '/repo/local', status => { Object.assign (status, { sizeBytes: 123456, lastCheckAt: '2026-12-03T05:30:00.000Z', lastCheckResult: 'ok' }); });
    spaces['/repo/local'] = { bavail: 50, blocks: 100, bsize: 1000 };
    await maintenance.refreshSpace ();
    const bearer = { Authorization: 'Bearer metrics-bearer-token-5678' };
    const response = await call (undefined, '/metrics', 'GET', undefined, bearer);
    assert.equal (response.status, 200);
    assert.equal (response.headers.get ('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
    const text = await response.text ();
    const web = '{source="web",destination="web-local"}';
    for (const line of ['borg_webgui_destination_last_success_timestamp_seconds' + web + ' ' + Date.parse ('2026-12-04T03:10:00Z') / 1000,
        'borg_webgui_destination_last_result' + web + ' 2', 'borg_webgui_destination_last_duration_seconds' + web + ' 90',
        'borg_webgui_destination_last_archive_original_bytes' + web + ' 1000', 'borg_webgui_destination_last_archive_compressed_bytes' + web + ' 600',
        'borg_webgui_destination_last_archive_deduplicated_bytes' + web + ' 50', 'borg_webgui_destination_last_archive_files' + web + ' 7',
        'borg_webgui_repository_size_bytes{repository="local"} 123456', 'borg_webgui_repository_free_bytes{repository="local"} 50000',
        'borg_webgui_repository_last_check_timestamp_seconds{repository="local"} ' + Date.parse ('2026-12-03T05:30:00Z') / 1000,
        'borg_webgui_repository_last_check_result{repository="local"} 0', 'borg_webgui_jobs_running 0', 'borg_webgui_jobs_waiting 1',
        '# HELP borg_webgui_destination_last_result Result of the last run: 0 done, 1 warning, 2 failed, interrupted, cancelled or timed out.',
        '# TYPE borg_webgui_destination_last_result gauge']) {
        assert.ok (text.split ('\n').includes (line), line + '\n' + text);
    }
    // Unknown values have no sample.
    assert.equal (text.includes ('destination="mail-local"} '), false);
    assert.equal ((await call ('admin', '/metrics')).status, 200);
    // Wrong tokens and anonymous requests are refused; browse is not enough.
    assert.equal ((await call (undefined, '/metrics', 'GET', undefined, { Authorization: 'Bearer wrong-token-000000000' })).status, 401);
    assert.equal ((await call (undefined, '/metrics')).status, 401);
    assert.equal ((await call ('reader', '/metrics')).status, 403);
    // Operators see their sources' destinations, no repositories.
    const operator = await (await call ('operator', '/metrics')).text ();
    assert.ok (operator.includes ('borg_webgui_destination_last_result' + web + ' 2'));
    assert.equal (operator.includes ('mail-local') || operator.includes ('borg_webgui_repository_'), false);
});

test ('sendmail failures and timeouts are errors', async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-sendmail-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    await assert.rejects (sendMail (path.join (dir, 'missing'), ['a@b.c'], 'Subject', 'Body'), /ENOENT/);
    await fs.writeFile (path.join (dir, 'slow'), '#!/bin/sh\nexec sleep 10\n', { mode: 0o755 });
    await assert.rejects (sendMail (path.join (dir, 'slow'), ['a@b.c'], 'Subject', 'Body', 200), /sendmail exited with code 2/);
});

test ('a message is reported only after its delivery: a stop before dispatch sends it after the restart', async t => {
    const { store, state, maintenance, notifier, received, hookUrl, config } = await sandbox (t);
    await configure (store, { webhook: hookUrl });
    state.putJob (job ({ queuedAt: '2026-12-04T09:00:00.000Z', state: 'error', exitCode: 2, message: 'Backup operation failed; see log' }));
    // The process ends while the message is still on its way.
    let end;
    t.mock.method (notifier, 'deliver', () => new Promise (resolve => { end = () => { resolve ([]); }; }));
    notifier.evaluate ();
    await new Promise (resolve => { setImmediate (resolve); });
    assert.equal (state.notificationStates ()[0].notified, false);
    const restarted = new Notifier (store, state, maintenance, { config: () => config, clock: () => new Date ('2026-12-04T10:05:00Z') });
    restarted.evaluate ();
    await restarted.idle ();
    assert.deepEqual (received.map (item => [item.body.event, item.body.kind]), [['problem', 'failed']]);
    assert.deepEqual (state.notificationStates ().map (row => [row.notified, row.reported, row.notifiedAt]), [[true, true, '2026-12-04T10:05:00.000Z']]);
    end ();
});

test ('the hourly limit and whether a message is still due are decided at dispatch, not when it was queued', async t => {
    const { store, state, notifier, received, receiver, hookUrl, setNow } = await sandbox (t);
    await configure (store, { webhook: hookUrl });
    const mailJob = fields => job ({ target: 'mail-local', sourceId: 'mail', ...fields });
    let release;
    receiver.hold = new Promise (resolve => { release = resolve; });
    // Two problems at 10:00; the receiver is slow, so the second (web) waits behind the first (mail).
    state.putJob (mailJob ({ queuedAt: '2026-12-04T09:00:00.000Z', state: 'error', message: 'Backup operation failed; see log' }));
    state.putJob (job ({ queuedAt: '2026-12-04T09:00:00.000Z', state: 'error', message: 'Backup operation failed; see log' }));
    notifier.evaluate ();
    // At 11:10 the receiver answers: the second problem is dispatched now, and its hour starts now.
    setNow ('2026-12-04T11:10:00Z');
    release ();
    await notifier.idle ();
    assert.deepEqual (received.map (item => [item.body.event, item.body.subject.id]), [['problem', 'mail-local'], ['problem', 'web-local']]);
    const web = () => state.notificationStates ().find (row => row.key === 'failed:destination:web-local');
    assert.equal (web ().notifiedAt, '2026-12-04T11:10:00.000Z');
    // It ends at 11:15: no recovery right behind the problem.
    state.putJob (job ({ queuedAt: '2026-12-04T11:12:00.000Z' }));
    setNow ('2026-12-04T11:15:00Z');
    notifier.evaluate ();
    await notifier.idle ();
    assert.equal (received.length, 2);
    setNow ('2026-12-04T12:10:01Z');
    notifier.evaluate ();
    await notifier.idle ();
    assert.deepEqual (received.slice (2).map (item => [item.body.event, item.body.subject.id]), [['recovery', 'web-local']]);
    // A problem that ended while its message waited is not sent at all.
    receiver.hold = new Promise (resolve => { release = resolve; });
    state.putJob (mailJob ({ queuedAt: '2026-12-04T12:20:00.000Z' }));
    state.putJob (job ({ queuedAt: '2026-12-04T12:30:00.000Z', state: 'error', message: 'Backup operation failed; see log' }));
    setNow ('2026-12-04T13:20:00Z');
    notifier.evaluate ();
    state.putJob (job ({ queuedAt: '2026-12-04T13:21:00.000Z' }));
    setNow ('2026-12-04T13:22:00Z');
    notifier.evaluate ();
    release ();
    await notifier.idle ();
    assert.deepEqual (received.slice (3).map (item => [item.body.event, item.body.subject.id]), [['recovery', 'mail-local']]);
});
