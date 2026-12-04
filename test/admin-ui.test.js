const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs');
const { JSDOM } = require ('jsdom');
const { backupSchema } = require ('../dist/management-schema');
const { exclusionTemplates } = require ('../dist/exclusion-templates');
const script = fs.readFileSync (require.resolve ('../public/admin.js'), 'utf8');
const sessionScript = fs.readFileSync (require.resolve ('../public/session.js'), 'utf8');
const { installEventSource } = require ('./fake-event-source');
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise (resolve => { setImmediate (resolve); }); };
async function page (t, name) {
    const dom = new JSDOM (fs.readFileSync (require.resolve ('../public/admin-' + name + '.html'), 'utf8'), { url: 'http://localhost/admin-' + name + '.html', runScripts: 'outside-only', pretendToBeVisual: true });
    t.after (() => dom.window.close ());
    const events = installEventSource (dom.window);
    const config = { revision: 0, backups: [], users: [{ id: 'admin', enabled: true, admin: true, grants: [] }], credentials: [{ id: 'key', name: 'Repository', hasPassphrase: true }], templates: exclusionTemplates, nextRuns: {}, runs: [], serverTimezone: 'Europe/Berlin', legacyBackups: ['legacy'] };
    const requests = [];
    const audit = [];
    const olderRuns = [];
    let poll;
    const intervals = [];
    dom.window.setInterval = (callback, ms) => { poll = callback; intervals.push (ms); };
    dom.window.confirm = () => true;
    dom.window.fetch = async (url, options) => {
        const body = options.body === undefined ? undefined : JSON.parse (options.body);
        requests.push ({ url, options, body });
        if (['PUT', 'DELETE'].includes (options.method) && body.revision !== config.revision) return { ok: false, json: async () => ({ error: 'Configuration changed; reload before saving' }) };
        let value = {};
        if (url.endsWith ('/configuration')) value = config;
        else if (url.endsWith ('/runs')) value = config.runs;
        else if (url.includes ('/runs?')) value = olderRuns.filter (run => run.queuedAt < new URL (url, 'http://localhost').searchParams.get ('before'));
        else if (url.includes ('/audit?')) {
            const query = new URL (url, 'http://localhost').searchParams;
            value = audit.filter (entry => !query.has ('before') || entry.at < query.get ('before')).slice (-Number (query.get ('limit')));
        }
        else if (url.endsWith ('/run')) {
            value = { id: 'live', backupId: url.split ('/').at (-2), action: 'backup', origin: 'manual', archive: 'live-archive', state: 'running', message: 'Running' };
            config.runs.push (value);
        }
        else if (url.endsWith ('/preview-exclusions')) value = ['template-pattern', ...body.backup.exclusions];
        else if (options.method === 'PUT') {
            if (body.revision !== config.revision) return { ok: false, json: async () => ({ error: 'Configuration changed; reload before saving' }) };
            if (body.destinations) {
                const id = url.split ('/').at (-1);
                config.backups = [...config.backups.filter (backup => (backup.sourceId ?? backup.id) !== id), ...body.destinations.map (backup => backupSchema.parse (backup))];
            }
            if (body.user) config.users.push ({ ...body.user, password: undefined });
            if (body.credential) config.credentials = [{ ...body.credential, passphrase: undefined, hasPassphrase: true }];
            config.revision++; value = { revision: config.revision };
        } else if (options.method === 'DELETE') { config.backups = []; config.revision++; }
        return { ok: true, json: async () => JSON.parse (JSON.stringify (value)) };
    };
    dom.window.eval (sessionScript); dom.window.eval (script); await settle ();
    assert.equal (dom.window.document.getElementById ('admin-content').hidden, false);
    return { window: dom.window, doc: dom.window.document, requests, config, poll, audit, olderRuns, events, intervals };
}

test ('backup admin edits schedules/exclusions and saves local or pull configurations', async t => {
    const { window, doc, requests } = await page (t, 'backups');
    const form = doc.getElementById ('backup-form'); const field = name => form.elements.namedItem (name);
    field ('sourceName').value = 'Server files'; field ('id').value = 'host-root'; field ('name').value = 'Root'; field ('repository').value = '/backup/repo'; field ('sources').value = '/\n/home';
    field ('times').value = '03:00, 15:45'; field ('frequency').value = 'weekly'; field ('frequency').dispatchEvent (new window.Event ('change'));
    assert.equal (doc.getElementById ('weekdays').hidden, false);
    field ('exclusions').value = '/custom/cache';
    doc.getElementById ('preview-exclusions').click (); await settle ();
    assert.ok (doc.getElementById ('exclusion-preview').value.includes ('/custom/cache'));
    doc.getElementById ('add-destination').click ();
    field ('id').value = 'host-offsite'; field ('name').value = 'Offsite'; field ('repository').value = '/backup/offsite';
    field ('times').value = '05:45'; field ('enabled').checked = true;
    doc.getElementById ('destination-tabs').firstElementChild.click ();
    assert.equal (field ('times').value, '03:00, 15:45');
    form.dispatchEvent (new window.Event ('submit', { cancelable: true })); await settle ();
    const destinations = requests.find (item => item.options.method === 'PUT').body.destinations;
    let saved = destinations[0];
    assert.equal (destinations.length, 2);
    assert.equal (destinations[1].sourceId, saved.sourceId);
    assert.deepEqual (destinations[1].schedule.times, ['05:45']);
    assert.equal (destinations[1].enabled, true);
    assert.deepEqual (destinations[1].sources, ['/','/home']);
    assert.match (doc.getElementById ('backup-list').textContent, /Server files.*2 destinations/);
    assert.deepEqual (saved.sources, ['/', '/home']); assert.deepEqual (saved.schedule.times, ['03:00', '15:45']);
    assert.equal (saved.schedule.timezone, 'Europe/Berlin'); assert.equal (field ('id').readOnly, true);
    field ('mode').value = 'pull'; field ('mode').dispatchEvent (new window.Event ('change'));
    assert.equal (doc.getElementById ('remote-fields').hidden, false);
    field ('host').value = 'client.example'; field ('user').value = 'root';
    form.dispatchEvent (new window.Event ('submit', { cancelable: true })); await settle ();
    const updated = requests.filter (item => item.options.method === 'PUT').at (-1).body.destinations;
    saved = updated[0];
    assert.deepEqual (updated[1].remote, saved.remote);
    assert.deepEqual (saved.remote, { host: 'client.example', user: 'root', port: 22 });
    doc.getElementById ('delete-backup').click (); await settle ();
    assert.ok (requests.some (item => item.options.method === 'DELETE'));
    assert.equal (field ('id').readOnly, false);
});

test ('access admin saves user grants and write-only credentials', async t => {
    const { window, doc, requests } = await page (t, 'access');
    const form = doc.getElementById ('user-form');
    form.elements.namedItem ('id').value = 'reader'; form.elements.namedItem ('password').value = 'long-test-password';
    const row = [...doc.querySelectorAll ('.grant')].find (item => item.dataset.backup === 'legacy');
    row.querySelector ('input[data-right=browse]').checked = true;
    form.dispatchEvent (new window.Event ('submit', { cancelable: true })); await settle ();
    const user = requests.find (item => item.url.endsWith ('/users/reader')).body.user;
    assert.deepEqual (user.grants, [{ backup: 'legacy', browse: true, restore: false, run: false }]);
    assert.equal (form.elements.namedItem ('password').value, '');
    const credentials = doc.getElementById ('credential-form');
    credentials.elements.namedItem ('id').value = 'key'; credentials.elements.namedItem ('name').value = 'Repository';
    credentials.elements.namedItem ('passphrase').value = 'repository-secret'; credentials.elements.namedItem ('sshIdentityFile').value = '/home/borg/.ssh/key';
    credentials.dispatchEvent (new window.Event ('submit', { cancelable: true })); await settle ();
    const credential = requests.find (item => item.url.endsWith ('/credentials/key')).body.credential;
    assert.equal (credential.passphrase, 'repository-secret');
    assert.equal (credentials.elements.namedItem ('passphrase').value, '');
    assert.ok (requests.every (item => item.options.headers['X-Requested-With'] === 'borg-webgui'));
    assert.equal (doc.body.textContent.includes ('repository-secret'), false);
});

test ('refreshing lists does not advance an edited backup form revision', async t => {
    const { window, doc, requests, config } = await page (t, 'backups');
    const form = doc.getElementById ('backup-form');
    for (const [name, value] of Object.entries ({ id: 'job', name: 'Original', sourceName: 'A source', repository: '/repo', sources: '/home' })) form.elements.namedItem (name).value = value;
    form.dispatchEvent (new window.Event ('submit', { cancelable: true })); await settle ();
    const editingRevision = Number (form.dataset.revision);
    config.revision++; config.backups[0].name = 'Another administrator changed this';
    doc.getElementById ('refresh').click (); await settle ();
    form.elements.namedItem ('name').value = 'Stale draft';
    form.dispatchEvent (new window.Event ('submit', { cancelable: true })); await settle ();
    assert.equal (requests.filter (item => item.options.method === 'PUT').at (-1).body.revision, editingRevision);
    assert.equal (config.backups[0].name, 'Another administrator changed this');
    assert.ok (doc.getElementById ('notice').textContent.includes ('reload'));
});

for (const kind of ['user', 'credential']) test ('stale ' + kind + ' deletion keeps its editing revision', async t => {
    const { doc, requests, config } = await page (t, 'access');
    if (kind === 'user') config.users.push ({ id: 'reader', enabled: true, admin: false, grants: [] });
    doc.getElementById ('refresh').click (); await settle ();
    const root = doc.getElementById (kind + '-list');
    const edit = kind === 'user' ? [...root.querySelectorAll ('tr')].find (row => row.textContent.includes ('reader')).querySelector ('button') : root.querySelector ('button');
    edit.click (); const form = doc.getElementById (kind + '-form'); const editingRevision = Number (form.dataset.revision);
    config.revision++;
    doc.getElementById ('refresh').click (); await settle ();
    doc.getElementById ('delete-' + kind).click (); await settle ();
    assert.equal (requests.filter (item => item.options.method === 'DELETE').at (-1).body.revision, editingRevision);
    assert.ok (doc.getElementById ('notice').textContent.includes ('reload'));
});

test ('main-page Run users can cancel queued or running backups without admin access', async t => {
    const dom = new JSDOM (fs.readFileSync (require.resolve ('../public/index.html'), 'utf8'), { url: 'http://localhost/', runScripts: 'outside-only' });
    t.after (() => dom.window.close ());
    installEventSource (dom.window);
    const requests = [];
    dom.window.fetch = async (url, options) => {
        requests.push ({ url, options });
        return { ok: true, json: async () => url.includes ('/cancel') ? { cancelled: true } : { admin: false, backups: {}, state: [], scheduled: [], backupRuns: [{ id: 'run-id', backupId: 'job', state: 'running', message: 'Running' }] } };
    };
    dom.window.eval (sessionScript); dom.window.eval (fs.readFileSync (require.resolve ('../public/index.js'), 'utf8'));
    dom.window.fetch_status (); await settle ();
    assert.equal (dom.window.document.getElementById ('admin-nav').hidden, true);
    const cancel = dom.window.document.querySelector ('#backup-runs button'); assert.ok (cancel);
    cancel.click (); await settle ();
    const request = requests.find (item => item.url === '/api/admin/runs/run-id/cancel');
    assert.equal (request.options.method, 'POST');
    assert.equal (request.options.headers['X-Requested-With'], 'borg-webgui');
});

test ('backup console starts a specific destination, follows live output and filters completed statistics', async t => {
    const { window, doc, requests, config, events } = await page (t, 'backups');
    config.backups.push (backupSchema.parse ({ id: 'local', name: 'Local disk', sourceId: 'files', sourceName: 'Files', mode: 'local', repository: '/repo', sources: ['/home'] }));
    config.runs.push (
        { id: 'old-1', backupId: 'local', destinationName: 'Local disk', sourceName: 'Files', archive: 'local-2026-10-30-030000',
            startedAt: '2026-10-30T03:00:00Z', finishedAt: '2026-10-30T03:02:22Z', action: 'backup', origin: 'scheduled',
            state: 'done', message: 'Finished', statistics: { files: 13, originalBytes: 2048, compressedBytes: 128, deduplicatedBytes: 64 } },
        { id: 'old-2', backupId: 'removed', action: 'backup', origin: 'manual', state: 'warning', message: 'Finished with warnings' }
    );
    doc.getElementById ('refresh').click (); await settle ();
    doc.querySelector ('.source-card').click ();
    [...doc.querySelectorAll ('#destination-actions button')].find (button => button.textContent === 'Run now').click ();
    await settle ();
    assert.ok (requests.some (request => request.url.endsWith ('/backups/local/run')));
    assert.equal (doc.getElementById ('history-view').hidden, false);
    const stream = events.instances.find (source => source.url === '/api/runs/live/log/stream');
    const log = doc.getElementById ('log-text');
    assert.equal (log.textContent, 'Loading output…');
    stream.open ();
    stream.emit ('output', { text: 'Reading /home\rPacking files <b>sample</b>', truncated: true, available: true });
    assert.match (log.textContent, /^Reading \/home\nPacking files <b>sample<\/b>$/);
    assert.equal (log.querySelector ('b'), null);
    assert.match (doc.getElementById ('output-status').textContent, /^Running · Showing the last 64 KiB$/);
    stream.emit ('append', { text: '\nFinished create' });
    // The run record comes from the main event stream.
    const main = events.instances.find (source => source.url === '/api/events');
    main.emit ('job', { kind: 'backup', run: { ...config.runs.find (run => run.id === 'live'), state: 'done', message: 'Finished' } });
    stream.emit ('end', { state: 'done' });
    assert.equal (stream.readyState, events.CLOSED);
    assert.match (log.textContent, /^Reading \/home\nPacking files <b>sample<\/b>\nFinished create$/);
    assert.match (doc.getElementById ('output-status').textContent, /Succeeded · Finished.*last 64 KiB/);
    assert.match (doc.getElementById ('download-log').href, /runs\/live\/log$/);
    const filter = doc.getElementById ('history-filter');
    filter.value = 'local'; filter.dispatchEvent (new window.Event ('change'));
    const history = doc.getElementById ('run-list').textContent;
    assert.match (history, /2m 22s.*2 KiB.*13 files.*128 B compressed.*64 B deduplicated/);
    assert.doesNotMatch (history, /removed/);
    assert.match (doc.getElementById ('history-metrics').textContent, /Completed backups2Succeeded2Warnings or failures0Deduplicated data written64 B/);
    assert.equal (doc.getElementById ('download-log').hidden, false);
    // Another run's output replaces the stream; closing the panel closes it.
    [...doc.querySelectorAll ('#run-list tr')].find (row => row.textContent.includes ('2m 22s')).querySelector ('button').click (); await settle ();
    const second = events.instances.at (-1);
    assert.equal (second.url, '/api/runs/old-1/log/stream');
    second.emit ('output', { text: '', truncated: false, available: false });
    assert.equal (log.textContent, 'Waiting for output…');
    second.emit ('end', { state: 'done' });
    assert.equal (log.textContent, 'No log has been written for this run.');
    assert.equal (doc.getElementById ('download-log').hidden, true);
    doc.getElementById ('close-output').click ();
    assert.equal (doc.getElementById ('run-output').hidden, true);
});

test ('delayed restores and backups say why they wait, on the main page and in the run history', async t => {
    const dom = new JSDOM (fs.readFileSync (require.resolve ('../public/index.html'), 'utf8'), { url: 'http://localhost/', runScripts: 'outside-only' });
    t.after (() => dom.window.close ());
    installEventSource (dom.window);
    const since = Date.parse ('2026-12-03T02:05:00Z');
    dom.window.fetch = async () => ({ ok: true, json: async () => ({ admin: true, backups: {}, scheduled: [],
        state: [{ handle: 'a1b2c3d4', state: 'wait', archive: '2026-12-01-030000', short: 'thesis...', info: 'Waiting for the repository; in use by backup Web to Local array (create archive)', tschedule: since, texecute: null, tfinish: null, twait: since, tretry: null }],
        backupRuns: [
            { id: 'r1', backupId: 'web', sourceName: 'Web', destinationName: 'Local array', state: 'waiting', message: 'Waiting for the repository; in use by restore for jmeyer (a1b2c3d4)', waitingSince: '2026-12-03T02:00:00Z' },
            { id: 'r2', backupId: 'mail', sourceName: 'Mail', destinationName: 'Local array', state: 'queued', message: 'Queued until Local array (waiting) has finished' }] }) });
    dom.window.eval (sessionScript); dom.window.eval (fs.readFileSync (require.resolve ('../public/index.js'), 'utf8'));
    dom.window.fetch_status (); await settle ();
    const doc = dom.window.document;
    const restore = doc.querySelector ('#state .entry');
    assert.equal (restore.className, 'entry waiting');
    assert.match (restore.textContent, /in use by backup Web to Local array \(create archive\) - Waiting since /);
    const runs = [...doc.querySelectorAll ('#backup-runs p')].map (row => row.textContent);
    assert.match (runs[0], /^Mail to Local array: Queued — Queued until Local array \(waiting\) has finished/);
    assert.match (runs[1], /^Web to Local array: Waiting — Waiting for the repository; in use by restore for jmeyer \(a1b2c3d4\) \(since /);
    assert.equal (doc.querySelectorAll ('#backup-runs button').length, 2);
});

test ('run history shows the waiting reason of a delayed run', async t => {
    const { window, doc, config } = await page (t, 'backups');
    config.runs.push ({ id: 'wait-1', backupId: 'web', destinationName: 'Local array', sourceName: 'Web', archive: 'web-2026-12-03-010000', action: 'backup', origin: 'scheduled',
        state: 'waiting', queuedAt: '2026-12-03T01:00:00Z', startedAt: '2026-12-03T01:00:00Z', waitingSince: '2026-12-03T01:00:05Z', message: 'Waiting for the repository; in use by restore for jmeyer (a1b2c3d4)' });
    doc.getElementById ('refresh').click (); await settle ();
    [...doc.querySelectorAll ('[data-view]')].find (button => button.dataset.view === 'history').click (); await settle ();
    const cell = doc.querySelector ('#run-list tbody td:nth-child(3)');
    assert.match (cell.textContent, /^Waiting/);
    assert.match (cell.querySelector ('small.reason').textContent, /in use by restore for jmeyer \(a1b2c3d4\), since /);
    assert.ok ([...doc.querySelectorAll ('#run-list button')].some (button => button.textContent === 'Cancel'));
    assert.match (doc.getElementById ('overview-metrics').textContent, /Active runs1/);
    void window;
});

async function mainPage (t, status, requests = []) {
    const dom = new JSDOM (fs.readFileSync (require.resolve ('../public/index.html'), 'utf8'), { url: 'http://localhost/', runScripts: 'outside-only' });
    t.after (() => dom.window.close ());
    installEventSource (dom.window);
    dom.window.confirm = () => true;
    dom.window.fetch = async (url, options) => {
        requests.push ({ url, options });
        return { ok: true, json: async () => url.includes ('/cancel') ? { cancelled: true } : structuredClone (status) };
    };
    dom.window.eval (sessionScript); dom.window.eval (fs.readFileSync (require.resolve ('../public/index.js'), 'utf8'));
    dom.window.fetch_status (); await settle ();
    return dom.window.document;
}

test ('main page cancels restores the user may cancel and shows missed, skipped and catch-up runs', async t => {
    const requests = [];
    const restore = (id, handle, state, cancellable) => ({ id, handle, state, cancellable, archive: '2026-12-01-030000', short: 'etc/...', info: state, tschedule: 1, texecute: null, tfinish: null });
    const doc = await mainPage (t, { admin: false, backups: {}, scheduled: [], state: [restore ('r-1', 'aaaa0001', 'run', true), restore ('r-2', 'aaaa0002', 'wait', false), restore ('r-3', 'aaaa0003', 'cancelled', false)],
        backupRuns: [
            { id: 'm', backupId: 'web', destinationName: 'Local', state: 'skipped', origin: 'scheduled', message: 'Missed: the server was not running at 03:00 (UTC)' },
            { id: 'c', backupId: 'web', destinationName: 'Local', archive: 'web-2026-12-04-050000', state: 'done', origin: 'catch-up', message: 'Backup operation finished' }] }, requests);
    const entries = [...doc.querySelectorAll ('#state li')];
    assert.equal (entries[0].querySelector ('.entry').className, 'entry cancelled');
    assert.deepEqual (entries.map (entry => entry.querySelectorAll ('button').length), [0, 0, 1]);
    entries[2].querySelector ('button').click (); await settle ();
    const cancel = requests.find (request => request.url === '/api/restores/r-1/cancel');
    assert.equal (cancel.options.method, 'POST');
    assert.equal (cancel.options.headers['Content-Type'], 'application/json');
    const runs = [...doc.querySelectorAll ('#backup-runs p')];
    assert.match (runs[0].textContent, /^Local \(catch-up\): Succeeded/);
    assert.match (runs[1].textContent, /^Local: Skipped — Missed: the server was not running at 03:00 \(UTC\)/);
    assert.deepEqual (runs.map (row => row.querySelectorAll ('a').length), [1, 0]);
});

test ('run history labels catch-up runs, explains missed slots and loads older pages from the server', async t => {
    const { window, doc, config, olderRuns, requests } = await page (t, 'backups');
    const run = (index, extra) => ({ id: 'run-' + index, backupId: 'web', destinationName: 'Local', sourceName: 'Web', archive: 'web-' + index, action: 'backup', origin: 'scheduled',
        state: 'done', message: 'Backup operation finished', queuedAt: new Date (Date.parse ('2026-11-01T03:00:00Z') + index * 3600000).toISOString (), ...extra });
    for (let index = 100; index < 200; index++) config.runs.push (run (index));
    config.runs.push (run (200, { origin: 'catch-up', message: 'Catch-up for 03:00' }), run (201, { state: 'skipped', archive: undefined, message: 'Missed: the server was not running at 03:00 (UTC)' }));
    for (let index = 90; index < 100; index++) olderRuns.push (run (index));
    doc.getElementById ('refresh').click (); await settle ();
    [...doc.querySelectorAll ('[data-view]')].find (button => button.dataset.view === 'history').click (); await settle ();
    const rows = [...doc.querySelectorAll ('#run-list tbody tr')];
    assert.match (rows[0].textContent, /Scheduled.*Skipped.*Missed: the server was not running at 03:00 \(UTC\)/);
    assert.equal (rows[0].querySelectorAll ('button').length, 0);
    assert.match (rows[1].querySelector ('td:nth-child(2) small').textContent, /^Catch-up$/);
    assert.match (doc.getElementById ('history-metrics').textContent, /Completed backups101/);
    const older = doc.getElementById ('older-runs');
    for (let page = 1; page < 9; page++) { older.click (); await settle (); }
    assert.equal (requests.some (request => request.url.includes ('/runs?')), false);
    older.click (); await settle ();
    const fetched = requests.find (request => request.url.includes ('/runs?'));
    assert.match (fetched.url, /limit=100&before=2026-11-05T07%3A00%3A00.000Z$/);
    assert.match (doc.getElementById ('run-page').textContent, /Page 10 of 10/);
    const last = [...doc.querySelectorAll ('#run-list tbody tr')];
    assert.equal (last.length, 112 - 9 * 12);
    assert.match (last.at (-1).textContent, new RegExp ('^LocalWeb' + new Date ('2026-11-04T21:00:00Z').toLocaleString ().replace (/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal (older.disabled, true);
    void window;
});

test ('destination schedules keep their catch-up window', async t => {
    const { window, doc, requests, config } = await page (t, 'backups');
    config.backups.push (backupSchema.parse ({ id: 'web', name: 'Local', sourceId: 'files', sourceName: 'Files', mode: 'local', repository: '/repo', sources: ['/srv'],
        schedule: { timezone: 'UTC', times: ['03:00'], catchUpHours: 6 } }));
    doc.getElementById ('refresh').click (); await settle ();
    doc.querySelector ('.source-card').click ();
    const form = doc.getElementById ('backup-form');
    assert.equal (form.elements.namedItem ('catchUpHours').value, '6');
    form.elements.namedItem ('catchUpHours').value = '12';
    form.dispatchEvent (new window.Event ('submit', { cancelable: true })); await settle ();
    assert.equal (requests.filter (item => item.options.method === 'PUT').at (-1).body.destinations[0].schedule.catchUpHours, 12);
});

test ('access page lists the newest audit entries first and loads older ones', async t => {
    const { doc, audit, requests } = await page (t, 'access');
    audit.push ({ id: 1, at: '2026-12-01T10:00:00.000Z', user: 'admin', action: 'user.save', target: 'alice', detail: { created: true, passwordChanged: true, grantsAdded: ['web: browse'], grantsRemoved: [] } });
    for (let id = 2; id <= 100; id++) audit.push ({ id, at: new Date (Date.parse ('2026-12-02T00:00:00Z') + id * 60000).toISOString (), user: 'alice', action: 'restore.request', target: 'web', detail: { paths: 3, firstPath: 'etc/hosts' } });
    audit.push ({ id: 101, at: '2026-12-03T10:00:00.000Z', user: 'admin', action: 'credential.save', target: 'key', detail: { passphraseChanged: false, sshIdentityFile: null } });
    doc.getElementById ('refresh').click (); await settle ();
    const rows = () => [...doc.querySelectorAll ('#audit-list tbody tr')].map (row => [...row.children].slice (1).map (cell => cell.textContent));
    assert.equal (rows ().length, 100);
    assert.deepEqual (rows ().slice (0, 2), [['admin', 'credential.save', 'key', 'passphraseChanged: no'], ['alice', 'restore.request', 'web', 'paths: 3; firstPath: etc/hosts']]);
    const more = doc.getElementById ('older-audit');
    assert.equal (more.hidden, false);
    more.click (); await settle ();
    assert.match (requests.at (-1).url, /\/audit\?limit=100&before=2026-12-02T00%3A02%3A00.000Z$/);
    assert.equal (rows ().length, 101);
    assert.deepEqual (rows ().at (-1), ['admin', 'user.save', 'alice', 'created: yes; passwordChanged: yes; grantsAdded: web: browse; grantsRemoved: —']);
    assert.equal (more.hidden, true);
});

test ('backup console applies run, schedule and configuration events instead of polling', async t => {
    const { doc, config, events, requests, intervals } = await page (t, 'backups');
    // Only the five-minute safety refresh remains.
    assert.deepEqual (intervals, [300000]);
    config.backups.push (backupSchema.parse ({ id: 'web', name: 'Local', sourceId: 'files', sourceName: 'Files', mode: 'local', repository: '/repo', sources: ['/srv'] }));
    config.nextRuns = { web: '2026-12-05T03:00:00.000Z' };
    doc.getElementById ('refresh').click (); await settle ();
    doc.querySelector ('.source-card').click ();
    const main = events.instances.find (source => source.url === '/api/events');
    main.emit ('job', { kind: 'backup', run: { id: 'r1', backupId: 'web', destinationName: 'Local', sourceName: 'Files', archive: 'web-1', action: 'backup', origin: 'manual',
        state: 'running', message: 'Running', queuedAt: '2026-12-04T03:00:00Z' } });
    assert.match (doc.getElementById ('overview-metrics').textContent, /Active runs1/);
    assert.ok ([...doc.querySelectorAll ('#destination-actions button')].some (button => button.textContent === 'Watch run'));
    main.emit ('job', { kind: 'restore', restore: { id: 'x', handle: 'abcd0001', state: 'run' } });
    main.emit ('job', { kind: 'backup', run: { id: 'r1', backupId: 'web', destinationName: 'Local', sourceName: 'Files', archive: 'web-1', action: 'backup', origin: 'manual',
        state: 'done', message: 'Backup operation finished', queuedAt: '2026-12-04T03:00:00Z' } });
    assert.match (doc.getElementById ('overview-metrics').textContent, /Active runs0/);
    main.emit ('schedule', { nextRuns: { web: '2026-12-06T03:00:00.000Z' } });
    assert.ok (doc.getElementById ('destination-actions').textContent.includes ('Next scheduled run ' + new Date ('2026-12-06T03:00:00.000Z').toLocaleString ()));
    const loads = () => requests.filter (request => request.url.endsWith ('/configuration')).length;
    const before = loads ();
    main.emit ('config', { revision: config.revision });
    main.emit ('config', { revision: config.revision + 1 });
    await settle ();
    assert.equal (loads (), before + 1);
});

test ('running backups show live progress; finished ones show their stages', async t => {
    const { doc, config, events } = await page (t, 'backups');
    config.backups.push (backupSchema.parse ({ id: 'local', name: 'Local disk', sourceId: 'files', sourceName: 'Files', mode: 'local', repository: '/repo', sources: ['/home'] }));
    const live = { id: 'p-1', backupId: 'local', destinationName: 'Local disk', sourceName: 'Files', archive: 'local-2026-12-04-030000', action: 'backup', origin: 'scheduled',
        state: 'running', message: 'Running: create archive', queuedAt: '2026-12-04T03:00:00Z', startedAt: '2026-12-04T03:00:00Z',
        stages: [{ name: 'create', startedAt: '2026-12-04T03:00:00Z' }] };
    config.runs.push (live);
    doc.getElementById ('refresh').click (); await settle ();
    [...doc.querySelectorAll ('[data-view]')].find (button => button.dataset.view === 'history').click (); await settle ();
    [...doc.querySelectorAll ('#run-list button')].find (button => button.textContent === 'Watch').click (); await settle ();
    const panel = doc.getElementById ('output-progress');
    assert.equal (panel.hidden, true, 'no progress before Borg reports any');
    const main = events.instances.find (source => source.url === '/api/events');
    main.emit ('progress', { id: 'p-1', progress: { files: 1250, originalBytes: 3 * 1024 ** 3, compressedBytes: 1, deduplicatedBytes: 200 * 1024 ** 2, path: '/home/alice/thesis.tex', updatedAt: '2026-12-04T03:01:00Z', expectedFiles: 5000, percent: 25 } });
    assert.equal (panel.hidden, false);
    assert.equal (doc.getElementById ('progress-bar').value, 25);
    assert.equal (doc.getElementById ('progress-numbers').textContent, '25% · 1,250 of ~5,000 files · 3 GiB read · 200 MiB new');
    assert.equal (doc.getElementById ('progress-path').textContent, '/home/alice/thesis.tex');
    // Without an estimate the bar is indeterminate.
    main.emit ('progress', { id: 'p-1', progress: { files: 7, originalBytes: 0, compressedBytes: 0, deduplicatedBytes: 0, path: '/home', updatedAt: '2026-12-04T03:01:01Z' } });
    assert.equal (doc.getElementById ('progress-bar').hasAttribute ('value'), false);
    assert.equal (doc.getElementById ('progress-numbers').textContent, '7 files · 0 B read · 0 B new');
    assert.equal (doc.getElementById ('output-stages').hidden, true);
    main.emit ('job', { kind: 'backup', run: { ...live, state: 'warning', message: 'Backup operation finished', finishedAt: '2026-12-04T03:04:30Z',
        stages: [{ name: 'create', startedAt: '2026-12-04T03:00:00Z', finishedAt: '2026-12-04T03:04:12Z', exitCode: 0 },
            { name: 'prune', startedAt: '2026-12-04T03:04:12Z', finishedAt: '2026-12-04T03:04:15Z', exitCode: 1 },
            { name: 'index', startedAt: '2026-12-04T03:04:15Z', finishedAt: '2026-12-04T03:04:27Z', exitCode: 0 }] } });
    assert.equal (panel.hidden, true);
    assert.equal (doc.getElementById ('output-stages').textContent, 'create 4m 12s · prune 3s (exit 1) · index 12s');
});

test ('the main page shows how far a running backup is', async t => {
    const doc = await mainPage (t, { admin: false, backups: {}, scheduled: [], state: [], backupRuns: [
        { id: 'a', backupId: 'web', destinationName: 'Local', state: 'running', message: 'Running: create archive', progress: { files: 120, percent: 42 } },
        { id: 'b', backupId: 'mail', destinationName: 'Offsite', state: 'running', message: 'Running: create archive', progress: { files: 1234 } }] });
    const runs = [...doc.querySelectorAll ('#backup-runs p')].map (row => row.textContent);
    assert.match (runs.find (text => text.startsWith ('Local')), /Running: create archive — 42%/);
    assert.match (runs.find (text => text.startsWith ('Offsite')), /Running: create archive — 1,234 files/);
});
