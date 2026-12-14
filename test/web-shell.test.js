// The application shell in jsdom: sign-in and sign-out, the event stream, the jobs and overview views.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const { webDom, settle, reply, texts, button } = require ('./web-dom');

const admin = { id: 'admin', enabled: true, admin: true, grants: [] };
const emptyStatus = { backups: {}, state: [], config: { max_restore_entries_trivial: 1000, max_restore_size_trivial: 1e8 }, admin: true, scheduled: [], backupRuns: [] };

test ('sign-in: UI header, lockout and wrong-password messages, landing page by rights, sign-out', async t => {
    let session = null;
    let signIn = () => reply ({ error: 'Invalid user name or password' }, 401);
    const page = await webDom (t, 'http://localhost/', (url, options) => {
        if (url === '/api/session' && options.method === 'POST') return signIn ();
        if (url === '/api/session' && options.method === 'DELETE') { session = null; return reply (undefined, 204); }
        if (url === '/api/session') return session ? session : reply ({ error: 'Authentication required' }, 401);
        if (url === '/api/status') return { ...emptyStatus, backups: { web: 3 }, admin: false };
        if (url.startsWith ('/api/admin/runs')) return [];
        if (url === '/api/archives/web') return [null, '2026-12-01-020000'];
        if (url.startsWith ('/api/data/web/')) return { c: {} };
        throw Error ('Unexpected ' + url);
    });
    const { document, requests, window } = page;
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, { host: 'backup01' });
    const form = document.querySelector ('.signin form');
    assert.equal (document.querySelector ('.signin h1').textContent, 'backup01');
    const submit = async (user, password) => {
        form.elements.namedItem ('user').value = user;
        form.elements.namedItem ('password').value = password;
        form.dispatchEvent (new window.Event ('submit', { cancelable: true }));
        await settle ();
    };
    await submit ('jmeyer', 'wrong-password');
    assert.equal (document.querySelector ('.signin [role=alert]').textContent, 'Invalid user name or password');
    assert.equal (form.elements.namedItem ('password').value, '');
    signIn = () => reply ({ error: 'Too many failed sign-ins; try again later' }, 429, { 'Retry-After': '900' });
    await submit ('jmeyer', 'wrong-password');
    assert.equal (document.querySelector ('.signin [role=alert]').textContent, 'Too many failed attempts. Try again in 15 minutes.');
    // A user who may only browse lands on Restore and sees no administration.
    session = { id: 'jmeyer', enabled: true, admin: false, grants: [{ backup: 'web', browse: true, restore: true, run: false }] };
    signIn = () => session;
    await submit ('jmeyer', 'secret-value');
    const post = requests.filter (request => request.url === '/api/session' && request.method === 'POST').at (-1);
    assert.deepEqual (post.body, { user: 'jmeyer', password: 'secret-value' });
    assert.equal (post.headers['X-Requested-With'], 'borg-webgui');
    assert.deepEqual (texts (document, '.bar nav a'), ['Restore', 'Jobs']);
    page.EventSource.instances[0].open ();
    await settle ();
    assert.match (window.location.hash, /^#\/restore\/web/);
    // Sign out from the user menu.
    document.querySelector ('.user > button').click ();
    await settle ();
    button (document, 'Sign out').click ();
    await settle ();
    const signOut = requests.at (-1);
    assert.deepEqual ([signOut.url, signOut.method, signOut.headers['X-Requested-With']], ['/api/session', 'DELETE', 'borg-webgui']);
    assert.ok (document.querySelector ('.signin form'));
    assert.equal (page.EventSource.instances[0].readyState, page.EventSource.CLOSED);
});

test ('a session that ends while the page is open leads back to the sign-in view', async t => {
    let signedIn = true;
    const page = await webDom (t, 'http://localhost/#/jobs', url => {
        if (url === '/api/session') return signedIn ? admin : reply ({ error: 'Authentication required' }, 401);
        if (!signedIn) return reply ({ error: 'Authentication required' }, 401);
        if (url === '/api/status') return emptyStatus;
        return [];
    });
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, {});
    page.EventSource.instances[0].open ();
    await settle ();
    assert.deepEqual (texts (page.document, '.bar nav a'), ['Overview', 'Restore', 'Sources', 'Jobs', 'Access']);
    assert.equal (page.document.querySelector ('.signin'), null);
    // The server refuses the stream after the session ended: the session check finds out.
    signedIn = false;
    page.EventSource.instances[0].fail ();
    await settle ();
    assert.ok (page.document.querySelector ('.signin form'));
});

test ('only local next targets are followed after signing in', async () => {
    const { nextTarget } = await import ('../public/app/app.js');
    assert.equal (nextTarget ('?next=' + encodeURIComponent ('/admin-backups.html?x=1')), '/admin-backups.html?x=1');
    for (const next of ['//evil.example/', '/\\evil.example', 'https://evil.example/', '/', '/?next=/', '']) assert.equal (nextTarget ('?next=' + encodeURIComponent (next)), undefined, next);
    assert.equal (nextTarget (''), undefined);
});

test ('the store loads a snapshot on every (re)connect and applies events that arrive meanwhile afterwards', async t => {
    let respond = [];
    const page = await webDom (t, 'http://localhost/', url => {
        if (url === '/api/session') return reply ({}, 401);
        return new Promise (resolve => { respond.push (value => { resolve (reply (structuredClone (value))); }); });
    });
    const timers = [], intervals = [];
    page.window.setTimeout = (callback, ms) => { timers.push ({ callback, ms }); return timers.length; };
    page.window.setInterval = (_callback, ms) => { intervals.push (ms); return intervals.length; };
    const { LiveStore } = await import ('../public/app/store.js');
    const store = new LiveStore ();
    store.start ();
    const source = page.EventSource.instances[0];
    assert.equal (source.url, '/api/events');
    assert.deepEqual (page.requests, []);
    // No polling: only a slow safety refresh.
    assert.deepEqual (intervals, [300000]);
    source.open (); await settle ();
    assert.deepEqual (page.requests.map (request => request.url), ['/api/status', '/api/admin/runs?limit=100']);
    const run = { id: 'r1', backupId: 'web', destinationName: 'Local', action: 'backup', origin: 'manual', state: 'running', message: 'Running', queuedAt: '2026-12-04T03:00:00Z', archive: 'web-1' };
    // Arrives while the snapshot loads: applied after it, not overwritten by it.
    source.emit ('job', { kind: 'backup', run: { ...run, state: 'done', message: 'Backup operation finished' } });
    const [status, runs] = respond; respond = [];
    status ({ ...emptyStatus, scheduled: [{ id: 'web', name: 'Local', enabled: true, nextRun: '2026-12-05T03:00:00Z', canRun: true }], backupRuns: [run] });
    runs ([run]);
    await settle ();
    assert.equal (store.runs.get ('r1').state, 'done');
    source.emit ('progress', { id: 'r1', progress: { files: 5, originalBytes: 1, compressedBytes: 1, deduplicatedBytes: 1, path: '/x', updatedAt: '2026-12-04T03:01:00Z' } });
    assert.equal (store.runs.get ('r1').progress.files, 5);
    source.emit ('job', { kind: 'restore', restore: { id: 'x', handle: 'abcd0001', state: 'run', archive: 'a', short: 'etc/...', info: 'running', tschedule: 1, texecute: 2, tfinish: null } });
    source.emit ('legacy', { entry: { id: null, handle: null, state: 'backup', archive: 'system', short: 'backup done', info: 'legacy line', tschedule: null, texecute: null, tfinish: null } });
    assert.equal (store.restoreByHandle ('abcd0001').id, 'x');
    assert.deepEqual (store.legacy.map (entry => entry.info), ['legacy line']);
    assert.deepEqual (store.activity (), { running: 1, queued: 0 });
    source.emit ('schedule', { nextRuns: { web: '2026-12-06T03:00:00Z' } });
    assert.equal (store.status.scheduled[0].nextRun, '2026-12-06T03:00:00Z');
    // A dropped connection reconnects by itself and reloads the snapshot on open.
    source.fail (false);
    assert.equal (timers.length, 0);
    source.open (); await settle ();
    assert.equal (page.requests.filter (request => request.url === '/api/status').length, 2);
    respond.forEach (answer => { answer ([]); }); respond = [];
    await settle ();
    source.emit ('config', { revision: 4 });
    assert.equal (page.requests.filter (request => request.url === '/api/status').length, 3);
    respond.forEach (answer => { answer ([]); }); respond = [];
    // A refused stream (signed out): the session check leads to the sign-in view; reconnect later.
    source.fail ();
    assert.equal (page.requests.at (-1).url, '/api/session');
    assert.deepEqual (timers.map (timer => timer.ms), [5000]);
    timers[0].callback ();
    assert.equal (page.EventSource.instances.length, 2);
    store.stop ();
    assert.equal (page.EventSource.instances[1].readyState, page.EventSource.CLOSED);
});

const running = { id: 'r-run', backupId: 'web-local', sourceName: 'Web', destinationName: 'Local array', action: 'backup', origin: 'scheduled', state: 'running',
    queuedAt: '2026-12-04T02:00:00Z', startedAt: '2026-12-04T02:00:00Z', archive: 'web-local-2026-12-04-020000', message: 'Running',
    stages: [{ name: 'create', startedAt: '2026-12-04T02:00:02Z' }],
    progress: { files: 1214331, originalBytes: 38400000000, compressedBytes: 21000000000, deduplicatedBytes: 2100000000, path: '/var/www/img.jpg', updatedAt: '2026-12-04T02:18:00Z', expectedFiles: 1680000, percent: 72 } };
const finished = (id, state, day, minutes, extra = {}) => ({ id, backupId: 'web-local', sourceName: 'Web', destinationName: 'Local array', action: 'backup', origin: 'scheduled', state,
    queuedAt: day + 'T02:00:00Z', startedAt: day + 'T02:00:00Z', finishedAt: new Date (Date.parse (day + 'T02:00:00Z') + minutes * 60000).toISOString (),
    archive: 'web-local-' + day, message: state === 'error' ? 'Backup operation failed; see log' : 'Backup operation finished', statistics: { deduplicatedBytes: 1800000000 }, ...extra });

test ('jobs: grouped list, filters, details with stages, live progress and log, cancel, duration history', async t => {
    const runs = [running, finished ('r-err', 'error', '2026-12-03', 1), finished ('r-1', 'done', '2026-12-02', 24), finished ('r-2', 'warning', '2026-12-01', 41)];
    const restore = { id: 'x1', handle: 'abcd1234', state: 'done', archive: '2026-11-25-030000', short: 'thesis/chapter-3...', info: 'finished restoring 1 entries into /srv/restore/x/admin-abcd1234',
        tschedule: Date.parse ('2026-12-03T10:00:00Z'), texecute: Date.parse ('2026-12-03T10:00:01Z'), tfinish: Date.parse ('2026-12-03T10:00:04Z') };
    const page = await webDom (t, 'http://localhost/#/jobs', url => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return { ...emptyStatus, state: [restore], backupRuns: [] };
        if (url.startsWith ('/api/admin/runs?')) return runs;
        if (url.endsWith ('/cancel')) return { cancelled: true };
        if (url === '/log/abcd1234.log') return new Response ('restored entry\n');
        throw Error ('Unexpected ' + url);
    });
    const { document, requests } = page;
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, {});
    page.EventSource.instances[0].open ();
    await settle ();
    assert.equal (document.querySelector ('.bar .live').textContent, '1 running');
    // Active jobs first, then by day.
    assert.equal (texts (document, '.day')[0], 'Now');
    assert.equal (texts (document, '.day').length, 4);
    assert.equal (texts (document, '.job b').length, 5);
    assert.equal (texts (document, '.job b')[0], 'Web to Local array');
    // Filters.
    button (document, 'Restores').click (); await settle ();
    assert.deepEqual (texts (document, '.job b'), ['Restore abcd1234']);
    button (document, 'All').click (); await settle ();
    document.querySelector ('.filters input[type=checkbox]').click (); await settle ();
    assert.deepEqual (texts (document, '.job small').map (text => text.split (':')[0]), ['Backup failed after 1 min', 'Backup with warnings, 41 min, 1.8 GB new']);
    document.querySelector ('.filters input[type=checkbox]').click (); await settle ();
    // Without an ID the first job is shown: the running one, with its stages, progress and live log.
    assert.equal (document.querySelector ('.dh h2').textContent, 'Web to Local array');
    assert.deepEqual (texts (document, '.step').map (text => text.replace (/\d+ (s|min|h|d)( \d+ (min|h))?$/, '').trim ()), ['1Create archive']);
    assert.match (document.querySelector ('.stats').textContent, /About 72%, estimated from the previous backup: 1,680,000 files\./);
    assert.match (document.querySelector ('.kv').textContent, /Files1,214,331Read38\.4 GBCompressed21 GBNew after deduplication2\.1 GB/);
    // The newest stream: changing the filter showed another job in between.
    const log = page.EventSource.instances.filter (source => source.url === '/api/runs/r-run/log/stream').at (-1);
    assert.equal (log.readyState, page.EventSource.CONNECTING);
    log.emit ('output', { text: '02:00:02 Run started\n02:03:12 WARNING /var/www/shop/sess: file changed while we backed it up\n', truncated: false, available: true });
    await settle ();
    assert.deepEqual (document.querySelector ('.log').textContent.split ('\n').filter (Boolean), ['02:00:02 Run started', '02:03:12 WARNING /var/www/shop/sess: file changed while we backed it up']);
    log.emit ('append', { text: '02:04:00 1,000 files, 1 GB read, 0.1 GB new\n' });
    await settle ();
    assert.equal (document.querySelector ('.log').textContent.split ('\n').filter (Boolean).length, 3);
    button (document, 'Warnings (1)').click (); await settle ();
    assert.deepEqual (document.querySelector ('.log').textContent.split ('\n').filter (Boolean), ['02:03:12 WARNING /var/www/shop/sess: file changed while we backed it up']);
    log.emit ('end', { state: 'done' });
    assert.equal (log.readyState, page.EventSource.CLOSED);
    assert.equal (document.querySelector ('.tabs a').getAttribute ('href'), '/api/admin/runs/r-run/log');
    // Progress arrives as events.
    page.EventSource.instances[0].emit ('progress', { id: 'r-run', progress: { ...running.progress, files: 1300000, percent: 77 } });
    await settle ();
    assert.match (document.querySelector ('.kv').textContent, /Files1,300,000/);
    button (document, 'Cancel run').click (); await settle ();
    assert.deepEqual (requests.at (-1), { url: '/api/admin/runs/r-run/cancel', method: 'POST', headers: requests.at (-1).headers, body: {} });
    // The last finished runs of this destination, coloured by result.
    assert.deepEqual ([...document.querySelectorAll ('.trend rect')].map (rect => rect.getAttribute ('class')), ['warn', 'ok', 'fail']);
    assert.match (document.querySelector ('.trend p').textContent, /Previous 3 runs.*Median 33 min, 1\.8 GB new/);
    // A restore: its target folder, and its log loaded from the restore log.
    page.window.location.hash = '#/jobs/x1';
    await settle ();
    assert.equal (document.querySelector ('.dh h2').textContent, 'Restore abcd1234');
    assert.match (document.querySelector ('.message').textContent, /Restored into \/srv\/restore\/x\/admin-abcd1234/);
    assert.equal (document.querySelector ('.log').textContent.trim (), 'restored entry');
    assert.equal (document.querySelector ('.job[aria-current]').getAttribute ('href'), '#/jobs/x1');
});

test ('overview: destinations with their last result, next run, Run now and Browse', async t => {
    const page = await webDom (t, 'http://localhost/#/overview', (url, options) => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return { ...emptyStatus, backups: { 'web-local': 4, legacy: 9 }, scheduled: [{ id: 'web-local', name: 'Local array', enabled: true, nextRun: '2026-12-05T02:00:00Z', canRun: true }] };
        if (url.startsWith ('/api/admin/runs?')) return [finished ('r-1', 'done', '2026-12-02', 24), { id: 'r-m', backupId: 'web-local', destinationName: 'Local array', action: 'backup',
            origin: 'scheduled', state: 'skipped', queuedAt: '2026-12-03T02:00:00Z', finishedAt: '2026-12-03T09:00:00Z', message: 'Missed: the server was not running at 02:00 (UTC)' }];
        if (url === '/api/admin/backups/web-local/run' && options.method === 'POST') return reply ({ error: 'This backup is already queued or running' }, 409);
        throw Error ('Unexpected ' + url);
    });
    const { document } = page;
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, {});
    page.EventSource.instances[0].open ();
    await settle ();
    const rows = [...document.querySelectorAll ('section:first-of-type tbody tr')];
    assert.deepEqual (rows.map (row => row.cells[0].textContent), ['legacylegacy', 'Local arrayweb-local']);
    // The newest run counts, also a missed one.
    assert.match (rows[1].cells[1].textContent, /^Missed/);
    assert.equal (rows[1].querySelectorAll ('.strip i').length, 30);
    assert.equal (rows[0].querySelector ('button'), null);
    assert.equal (rows[0].querySelector ('a').getAttribute ('href'), '#/restore/legacy');
    button (document, 'Run now').click ();
    await settle ();
    assert.equal (document.querySelector ('[role=alert]').textContent, 'Not started: This backup is already queued or running');
});

test ('jobs say why they wait, label missed and catch-up runs, and let Run users cancel without admin rights', async t => {
    const operator = { id: 'op', enabled: true, admin: false, grants: [{ backup: 'web', browse: false, restore: false, run: true }] };
    const since = Date.parse ('2026-12-03T02:05:00Z');
    const runs = [
        { id: 'w', backupId: 'web', sourceName: 'Web', destinationName: 'Local array', action: 'backup', origin: 'scheduled', state: 'waiting', queuedAt: '2026-12-03T02:00:00Z',
            startedAt: '2026-12-03T02:00:00Z', waitingSince: '2026-12-03T02:00:05Z', archive: 'web-1', message: 'Waiting for the repository; in use by restore for jmeyer (a1b2c3d4)' },
        { id: 'q', backupId: 'web', sourceName: 'Mail', destinationName: 'Local array', action: 'backup', origin: 'manual', requestedBy: 'op', state: 'queued', queuedAt: '2026-12-03T02:01:00Z',
            archive: 'mail-1', message: 'Queued until Local array (waiting) has finished' },
        { id: 'p', backupId: 'web', destinationName: 'Offsite', action: 'backup', origin: 'scheduled', state: 'running', queuedAt: '2026-12-03T01:00:00Z', startedAt: '2026-12-03T01:00:00Z',
            archive: 'web-0', message: 'Running', progress: { files: 1234, originalBytes: 1, compressedBytes: 1, deduplicatedBytes: 1, path: '', updatedAt: '2026-12-03T01:01:00Z' } },
        { id: 'm', backupId: 'web', destinationName: 'Local array', action: 'backup', origin: 'scheduled', state: 'skipped', queuedAt: '2026-12-02T03:00:00Z', finishedAt: '2026-12-02T09:00:00Z',
            message: 'Missed: the server was not running at 03:00 (UTC)' },
        { id: 'c', backupId: 'web', destinationName: 'Local array', action: 'backup', origin: 'catch-up', state: 'done', queuedAt: '2026-12-02T09:00:00Z', startedAt: '2026-12-02T09:00:00Z',
            finishedAt: '2026-12-02T09:05:00Z', archive: 'web-2', message: 'Backup operation finished' }];
    const restore = { id: 'rs', handle: 'a1b2c3d4', state: 'wait', archive: '2026-12-01-030000', short: 'thesis...', info: 'Waiting for the repository; in use by backup Web to Local array (create archive)',
        tschedule: since, texecute: null, tfinish: null, twait: since, tretry: null, cancellable: true };
    const page = await webDom (t, 'http://localhost/#/jobs', url => {
        if (url === '/api/session') return operator;
        if (url === '/api/status') return { ...emptyStatus, admin: false, state: [restore] };
        if (url.startsWith ('/api/admin/runs?')) return runs;
        if (url.endsWith ('/cancel')) return { cancelled: true };
        if (url.startsWith ('/log/')) return new Response ('');
        throw Error ('Unexpected ' + url);
    });
    const { document, requests, window } = page;
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, {});
    page.EventSource.instances[0].open ();
    await settle ();
    assert.deepEqual (texts (document, '.bar nav a'), ['Overview', 'Jobs']);
    const summaries = Object.fromEntries ([...document.querySelectorAll ('.job')].map (job => [job.getAttribute ('href').split ('/').at (-1), job.querySelector ('small').textContent]));
    assert.equal (summaries.w, 'Waiting for the repository; in use by restore for jmeyer (a1b2c3d4)');
    assert.equal (summaries.q, 'Queued until Local array (waiting) has finished');
    assert.match (summaries.p, /^Backup, running .*, 1,234 files$/);
    assert.equal (summaries.m, 'Missed: the server was not running at 03:00 (UTC)');
    assert.equal (summaries.rs, 'Waiting for the repository; in use by backup Web to Local array (create archive)');
    const show = async id => { window.location.hash = '#/jobs/' + id; await settle (); };
    await show ('w');
    assert.match (document.querySelector ('.dh').textContent, /Waiting.*waiting since/);
    assert.equal (document.querySelector ('.message').textContent, 'Waiting for the repository; in use by restore for jmeyer (a1b2c3d4)');
    button (document, 'Cancel run').click (); await settle ();
    const cancel = requests.find (request => request.url === '/api/admin/runs/w/cancel');
    assert.equal (cancel.method, 'POST');
    assert.equal (cancel.headers['X-Requested-With'], 'borg-webgui');
    await show ('m');
    assert.match (document.querySelector ('.dh .st').textContent, /^Missed$/);
    // Missed slots never ran: no log, no cancel.
    assert.equal (document.querySelector ('.log'), null);
    assert.equal (button (document, 'Cancel run'), undefined);
    await show ('c');
    assert.match (document.querySelector ('.dh').textContent, /Catch-up run/);
    await show ('rs');
    button (document, 'Cancel restore').click (); await settle ();
    assert.ok (requests.some (request => request.url === '/api/restores/rs/cancel' && request.method === 'POST'));
});
