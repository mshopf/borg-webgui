// The application shell in jsdom: sign-in and sign-out, the event stream, the jobs and overview views.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const { webDom, settle, reply, texts, button } = require ('./web-dom');

const admin = { id: 'admin', revision: 1, enabled: true, admin: true, access: {} };
const emptyStatus = { backups: {}, state: [], config: { max_restore_entries_trivial: 1000, max_restore_size_trivial: 1e8 }, admin: true, scheduled: [], backupRuns: [] };
const emptyOverview = { user: { id: 'admin', admin: true }, serverTimezone: 'UTC', sources: [], attention: [], restores: [], repositories: [] };
const days = (statuses = '') => Array.from ({ length: 30 }, (_, index) => ({ date: '2026-11-' + String (index + 1).padStart (2, '0'),
    status: { o: 'ok', w: 'warning', f: 'failed', m: 'missed', r: 'running' }[statuses[index - 30 + statuses.length]] ?? 'none' }));
const webDestination = (fields = {}) => ({ id: 'web-local', name: 'Local array', kind: 'backup', repository: { id: 'local', name: 'Local array', location: '/backup/web' },
    enabled: true, schedule: { frequency: 'daily', timezone: 'UTC', times: ['02:00'], weekdays: [1, 2, 3, 4, 5, 6, 7], monthdays: [1], catchUpHours: 0, summary: 'daily 02:00 (UTC)' },
    nextRun: '2026-12-05T02:00:00Z', lastJob: null, lastSuccessAt: null, days: days (), archives: 4, lastArchiveBytes: null, canRun: true, ...fields });
const webSource = (destinations = [webDestination ()]) => ({ id: 'web', name: 'Web', origin: { type: 'ssh-pull', host: 'web01' }, access: 'operate', destinations });

test ('sign-in: UI header, lockout and wrong-password messages, landing page by rights, sign-out', async t => {
    let session = null;
    let signIn = () => reply ({ error: 'Invalid user name or password' }, 401);
    const page = await webDom (t, 'http://localhost/', (url, options) => {
        if (url === '/api/session' && options.method === 'POST') return signIn ();
        if (url === '/api/session' && options.method === 'DELETE') { session = null; return reply (undefined, 204); }
        if (url === '/api/session') return session ? session : reply ({ error: 'Authentication required' }, 401);
        if (url === '/api/status') return { ...emptyStatus, backups: { 'web-local': 3 }, admin: false };
        if (url === '/api/overview') return { ...emptyOverview, user: { id: 'jmeyer', admin: false }, sources: [{ ...webSource (), access: 'restore' }] };
        if (url.startsWith ('/api/jobs?')) return [];
        if (url === '/api/archives/web-local') return [null, '2026-12-01-020000'];
        if (url.startsWith ('/api/data/web-local/')) return { c: {} };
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
    // A user who may not run backups lands on Restore and sees no administration.
    session = { id: 'jmeyer', revision: 3, enabled: true, admin: false, access: { web: 'restore' } };
    signIn = () => session;
    await submit ('jmeyer', 'secret-value');
    const post = requests.filter (request => request.url === '/api/session' && request.method === 'POST').at (-1);
    assert.deepEqual (post.body, { user: 'jmeyer', password: 'secret-value' });
    assert.equal (post.headers['X-Requested-With'], 'borg-webgui');
    assert.deepEqual (texts (document, '.bar nav a'), ['Overview', 'Restore', 'Jobs']);
    page.EventSource.instances[0].open ();
    await settle ();
    assert.match (window.location.hash, /^#\/restore\/web-local/);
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
        if (url === '/api/overview') return emptyOverview;
        return [];
    });
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, {});
    page.EventSource.instances[0].open ();
    await settle ();
    assert.deepEqual (texts (page.document, '.bar nav a'), ['Overview', 'Restore', 'Jobs']);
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
    const page = await webDom (t, 'http://localhost/', () => new Promise (resolve => { respond.push (value => { resolve (reply (structuredClone (value))); }); }));
    const timers = [], intervals = [];
    page.window.setTimeout = (callback, ms) => { timers.push ({ callback, ms }); return timers.length; };
    page.window.clearTimeout = () => {};
    page.window.setInterval = (_callback, ms) => { intervals.push (ms); return intervals.length; };
    const { LiveStore } = await import ('../public/app/store.js');
    const store = new LiveStore ({ id: 'op', revision: 1, enabled: true, admin: false, access: { web: 'operate' } });
    store.start ();
    const source = page.EventSource.instances[0];
    assert.equal (source.url, '/api/events');
    assert.deepEqual (page.requests, []);
    // No polling: only a slow safety refresh.
    assert.deepEqual (intervals, [300000]);
    source.open (); await settle ();
    assert.deepEqual (page.requests.map (request => request.url), ['/api/status', '/api/overview', '/api/jobs?limit=100']);
    const run = { id: 'r1', kind: 'backup', destinationId: 'web-local', sourceId: 'web', destinationName: 'Local', origin: 'manual', state: 'running', message: 'Running',
        queuedAt: '2026-12-04T03:00:00Z', archive: 'web-1', canOperate: true };
    // Arrives while the snapshot loads: applied after it, not overwritten by it.
    const { canOperate: _, ...event } = run;
    source.emit ('job', { kind: 'backup', job: { ...event, state: 'done', message: 'Backup operation finished' } });
    const answer = values => { const pending = respond; respond = []; pending.forEach ((resolve, index) => { resolve (values[index]); }); };
    answer ([emptyStatus, { ...emptyOverview, sources: [webSource ()] }, [run]]);
    await settle ();
    assert.equal (store.jobs.get ('r1').state, 'done');
    assert.equal (store.jobs.get ('r1').canOperate, true);
    // A finished job reloads the overview once changes rest.
    const overviewTimer = timers.find (timer => timer.ms === 1000);
    overviewTimer.callback ();
    assert.equal (page.requests.at (-1).url, '/api/overview');
    answer ([{ ...emptyOverview, sources: [webSource ()] }]);
    await settle ();
    source.emit ('progress', { id: 'r1', destinationId: 'web-local', progress: { files: 5, originalBytes: 1, compressedBytes: 1, deduplicatedBytes: 1, path: '/x', updatedAt: '2026-12-04T03:01:00Z' } });
    assert.equal (store.jobs.get ('r1').progress.files, 5);
    // Events carry no canOperate: it follows from the user's levels.
    source.emit ('job', { kind: 'restore', job: { id: 'x', kind: 'restore', destinationId: 'web-local', sourceId: 'web', origin: 'manual', requestedBy: 'jmeyer', state: 'running',
        queuedAt: '2026-12-04T04:00:00Z', message: 'running', restore: { handle: 'abcd0001', archive: 'a', paths: 1, firstPath: 'etc/hosts', directory: '/r' } }, restore: {} });
    source.emit ('job', { kind: 'backup', job: { ...event, id: 'other', sourceId: 'mail', destinationId: 'mail-local', queuedAt: '2026-12-04T05:00:00Z' } });
    assert.equal (store.restoreByHandle ('abcd0001').id, 'x');
    assert.equal (store.jobs.get ('x').canOperate, true);
    assert.equal (store.jobs.get ('other').canOperate, false);
    assert.deepEqual (store.activity (), { running: 2, queued: 0 });
    assert.deepEqual (store.names (store.jobs.get ('x')), { source: 'Web', destination: 'Local array' });
    source.emit ('schedule', { nextRuns: { 'web-local': '2026-12-06T03:00:00Z' } });
    assert.equal (store.overview.sources[0].destinations[0].nextRun, '2026-12-06T03:00:00Z');
    // A dropped connection reconnects by itself and reloads the snapshot on open.
    source.fail (false);
    source.open (); await settle ();
    assert.equal (page.requests.filter (request => request.url === '/api/status').length, 2);
    answer ([emptyStatus, emptyOverview, []]);
    await settle ();
    source.emit ('config', { changes: [{ collection: 'sources', id: 'web', revision: 4 }] });
    assert.equal (page.requests.filter (request => request.url === '/api/status').length, 3);
    answer ([emptyStatus, emptyOverview, []]);
    await settle ();
    // A change of the own account reloads the session first.
    source.emit ('config', { changes: [{ collection: 'users', id: 'op', revision: 2 }] });
    assert.equal (page.requests.at (-1).url, '/api/session');
    answer ([{ id: 'op', revision: 2, enabled: true, admin: false, access: { web: 'browse' } }]);
    await settle ();
    assert.equal (store.user.access.web, 'browse');
    answer ([emptyStatus, emptyOverview, []]);
    await settle ();
    // A refused stream (signed out): the session check leads to the sign-in view; reconnect later.
    const before = timers.length;
    source.fail ();
    assert.equal (page.requests.at (-1).url, '/api/session');
    assert.deepEqual (timers.slice (before).map (timer => timer.ms), [5000]);
    timers.at (-1).callback ();
    assert.equal (page.EventSource.instances.length, 2);
    store.stop ();
    assert.equal (page.EventSource.instances[1].readyState, page.EventSource.CLOSED);
});

const running = { id: 'r-run', kind: 'backup', destinationId: 'web-local', sourceId: 'web', sourceName: 'Web', destinationName: 'Local array', origin: 'scheduled', state: 'running',
    queuedAt: '2026-12-04T02:00:00Z', startedAt: '2026-12-04T02:00:00Z', archive: 'web-local-2026-12-04-020000', message: 'Running', canOperate: true,
    stages: [{ name: 'create', startedAt: '2026-12-04T02:00:02Z' }],
    progress: { files: 1214331, originalBytes: 38400000000, compressedBytes: 21000000000, deduplicatedBytes: 2100000000, path: '/var/www/img.jpg', updatedAt: '2026-12-04T02:18:00Z', expectedFiles: 1680000, percent: 72 } };
const finished = (id, state, day, minutes, extra = {}) => ({ id, kind: 'backup', destinationId: 'web-local', sourceId: 'web', sourceName: 'Web', destinationName: 'Local array', origin: 'scheduled', state,
    queuedAt: day + 'T02:00:00Z', startedAt: day + 'T02:00:00Z', finishedAt: new Date (Date.parse (day + 'T02:00:00Z') + minutes * 60000).toISOString (), canOperate: true,
    archive: 'web-local-' + day, message: state === 'error' ? 'Backup operation failed; see log' : 'Backup operation finished', statistics: { deduplicatedBytes: 1800000000 }, ...extra });
const restoreJob = (fields = {}) => ({ id: 'x1', kind: 'restore', destinationId: 'web-local', sourceId: 'web', origin: 'manual', requestedBy: 'jmeyer', state: 'done',
    queuedAt: '2026-12-03T10:00:00Z', startedAt: '2026-12-03T10:00:01Z', finishedAt: '2026-12-03T10:00:04Z', message: 'finished restoring 1 entries', canOperate: true,
    restore: { handle: 'abcd1234', archive: '2026-11-25-030000', paths: 2, firstPath: 'thesis/chapter-3.tex', directory: '/srv/restore/web-local/2026-11-25-030000/jmeyer-abcd1234' }, ...fields });

test ('jobs: grouped list, filters, details with stages, live progress and log, cancel, duration history', async t => {
    const jobs = [finished ('r-2', 'warning', '2026-12-01', 41), finished ('r-1', 'done', '2026-12-02', 24), finished ('r-err', 'error', '2026-12-03', 1), restoreJob (), running];
    const page = await webDom (t, 'http://localhost/#/jobs', url => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return emptyStatus;
        if (url === '/api/overview') return { ...emptyOverview, sources: [webSource ()] };
        if (url === '/api/jobs?limit=100') return jobs;
        if (url.endsWith ('/cancel')) return { cancelled: true };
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
    // Filters; restores are named after their source and destination, with the requester.
    button (document, 'Restores').click (); await settle ();
    assert.deepEqual (texts (document, '.job b'), ['Restore from Web, Local array']);
    assert.match (texts (document, '.job small')[0], /^thesis\/chapter-3\.tex \+1, 3 s, by jmeyer$/);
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
    const log = page.EventSource.instances.filter (source => source.url === '/api/jobs/r-run/log/stream').at (-1);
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
    assert.equal (document.querySelector ('.tabs a').getAttribute ('href'), '/api/jobs/r-run/log');
    // Progress arrives as events.
    page.EventSource.instances[0].emit ('progress', { id: 'r-run', destinationId: 'web-local', progress: { ...running.progress, files: 1300000, percent: 77 } });
    await settle ();
    assert.match (document.querySelector ('.kv').textContent, /Files1,300,000/);
    button (document, 'Cancel').click (); await settle ();
    assert.deepEqual (requests.at (-1), { url: '/api/jobs/r-run/cancel', method: 'POST', headers: requests.at (-1).headers, body: {} });
    // The last finished runs of this destination, coloured by result.
    assert.deepEqual ([...document.querySelectorAll ('.trend rect')].map (rect => rect.getAttribute ('class')), ['warn', 'ok', 'fail']);
    assert.match (document.querySelector ('.trend p').textContent, /Previous 3 runs.*Median 33 min, 1\.8 GB new/);
    // A restore: its requester, target folder, and its log streamed through the jobs routes.
    page.window.location.hash = '#/jobs/x1';
    await settle ();
    assert.equal (document.querySelector ('.dh h2').textContent, 'Restore from Web, Local array');
    assert.match (document.querySelector ('.dh').textContent, /Requested by jmeyer/);
    assert.match (document.querySelector ('.message').textContent, /Restored into \/srv\/restore\/web-local\/2026-11-25-030000\/jmeyer-abcd1234/);
    const restoreLog = page.EventSource.instances.filter (source => source.url === '/api/jobs/x1/log/stream').at (-1);
    restoreLog.emit ('output', { text: 'restored entry\n', truncated: false, available: true });
    await settle ();
    assert.equal (document.querySelector ('.log').textContent.trim (), 'restored entry');
    assert.equal (document.querySelector ('.job[aria-current]').getAttribute ('href'), '#/jobs/x1');
});

test ('jobs: older pages load on demand, restores included', async t => {
    const newest = Array.from ({ length: 100 }, (_, index) => finished ('n' + String (index), 'done', '2026-12-02', 1, { queuedAt: new Date (Date.parse ('2026-12-02T00:00:00Z') + index * 60000).toISOString () }));
    const page = await webDom (t, 'http://localhost/#/jobs', url => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return emptyStatus;
        if (url === '/api/overview') return { ...emptyOverview, sources: [webSource ()] };
        if (url === '/api/jobs?limit=100') return newest;
        if (url === '/api/jobs?limit=100&before=' + encodeURIComponent ('2026-12-02T00:00:00.000Z')) return [restoreJob ({ queuedAt: '2026-11-30T10:00:00Z', startedAt: '2026-11-30T10:00:01Z' })];
        throw Error ('Unexpected ' + url);
    });
    const { document } = page;
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, {});
    page.EventSource.instances[0].open ();
    await settle ();
    button (document, 'Load older').click ();
    await settle ();
    assert.equal (button (document, 'Load older'), undefined);
    button (document, 'Restores').click (); await settle ();
    assert.deepEqual (texts (document, '.job b'), ['Restore from Web, Local array']);
});

test ('overview: destinations with their last result, next run, Run now and Browse', async t => {
    const missed = { id: 'r-m', kind: 'backup', destinationId: 'web-local', destinationName: 'Local array', origin: 'scheduled', state: 'skipped',
        queuedAt: '2026-12-03T02:00:00Z', finishedAt: '2026-12-03T09:00:00Z', message: 'Missed: the server was not running at 02:00 (UTC)' };
    const page = await webDom (t, 'http://localhost/#/overview', (url, options) => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return emptyStatus;
        if (url === '/api/overview') return { ...emptyOverview, sources: [webSource ([webDestination ({ lastJob: missed, days: days ('oom') })]),
            { id: 'zuse2', name: 'zuse2', origin: { type: 'external' }, access: 'operate', destinations: [webDestination ({ id: 'legacy', name: 'Legacy', kind: 'index', canRun: false, nextRun: null, archives: 9 })] }] };
        if (url.startsWith ('/api/jobs?')) return [];
        if (url === '/api/destinations/web-local/run' && options.method === 'POST') return reply ({ error: 'This destination is already queued or running' }, 409);
        throw Error ('Unexpected ' + url);
    });
    const { document } = page;
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, {});
    page.EventSource.instances[0].open ();
    await settle ();
    const rows = [...document.querySelectorAll ('section:first-of-type tbody tr')];
    assert.deepEqual (rows.map (row => row.cells[0].textContent), ['WebLocal array', 'zuse2Legacy']);
    // The newest job counts, also a missed one.
    assert.match (rows[0].cells[1].textContent, /^Missed/);
    assert.deepEqual ([...rows[0].querySelectorAll ('.strip i')].slice (-3).map (cell => cell.className), ['o', 'o', 'm']);
    assert.equal (rows[1].querySelector ('button'), null);
    assert.equal (rows[1].querySelector ('a').getAttribute ('href'), '#/restore/legacy');
    button (document, 'Run now').click ();
    await settle ();
    assert.equal (document.querySelector ('[role=alert]').textContent, 'Not started: This destination is already queued or running');
});

test ('jobs say why they wait, label missed and catch-up runs, and let operators cancel without admin rights', async t => {
    const operator = { id: 'op', revision: 1, enabled: true, admin: false, access: { web: 'operate' } };
    const base = { kind: 'backup', destinationId: 'web', sourceId: 'web', destinationName: 'Local array', canOperate: true };
    const jobs = [
        { ...base, id: 'm', origin: 'scheduled', state: 'skipped', queuedAt: '2026-12-02T03:00:00Z', finishedAt: '2026-12-02T09:00:00Z',
            message: 'Missed: the server was not running at 03:00 (UTC)' },
        { ...base, id: 'c', origin: 'catch-up', state: 'done', queuedAt: '2026-12-02T09:00:00Z', startedAt: '2026-12-02T09:00:00Z',
            finishedAt: '2026-12-02T09:05:00Z', archive: 'web-2', message: 'Backup operation finished' },
        { ...base, id: 'p', destinationName: 'Offsite', origin: 'scheduled', state: 'running', queuedAt: '2026-12-03T01:00:00Z', startedAt: '2026-12-03T01:00:00Z',
            archive: 'web-0', message: 'Running', progress: { files: 1234, originalBytes: 1, compressedBytes: 1, deduplicatedBytes: 1, path: '', updatedAt: '2026-12-03T01:01:00Z' } },
        { ...base, id: 'w', sourceName: 'Web', origin: 'scheduled', state: 'waiting', queuedAt: '2026-12-03T02:00:00Z',
            startedAt: '2026-12-03T02:00:00Z', waitingSince: '2026-12-03T02:00:05Z', archive: 'web-1', message: 'Waiting for the repository; in use by restore for jmeyer (a1b2c3d4)' },
        { ...base, id: 'q', sourceName: 'Mail', origin: 'manual', requestedBy: 'op', state: 'queued', queuedAt: '2026-12-03T02:01:00Z',
            archive: 'mail-1', message: 'Queued until Local array (waiting) has finished' },
        restoreJob ({ id: 'rs', requestedBy: 'op', state: 'waiting', startedAt: undefined, finishedAt: undefined, queuedAt: '2026-12-03T02:05:00Z', waitingSince: '2026-12-03T02:05:00Z',
            message: 'Waiting for the repository; in use by backup Web to Local array (create archive)' })];
    const page = await webDom (t, 'http://localhost/#/jobs', url => {
        if (url === '/api/session') return operator;
        if (url === '/api/status') return { ...emptyStatus, admin: false };
        if (url === '/api/overview') return { ...emptyOverview, user: { id: 'op', admin: false } };
        if (url.startsWith ('/api/jobs?')) return jobs;
        if (url.endsWith ('/cancel')) return { cancelled: true };
        throw Error ('Unexpected ' + url);
    });
    const { document, requests, window } = page;
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, {});
    page.EventSource.instances[0].open ();
    await settle ();
    assert.deepEqual (texts (document, '.bar nav a'), ['Overview', 'Restore', 'Jobs']);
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
    button (document, 'Cancel').click (); await settle ();
    const cancel = requests.find (request => request.url === '/api/jobs/w/cancel');
    assert.equal (cancel.method, 'POST');
    assert.equal (cancel.headers['X-Requested-With'], 'borg-webgui');
    await show ('m');
    assert.match (document.querySelector ('.dh .st').textContent, /^Missed$/);
    // Missed slots never ran: no log, no cancel.
    assert.equal (document.querySelector ('.log'), null);
    assert.equal (button (document, 'Cancel'), undefined);
    await show ('c');
    assert.match (document.querySelector ('.dh').textContent, /Catch-up run/);
    await show ('rs');
    button (document, 'Cancel').click (); await settle ();
    assert.ok (requests.some (request => request.url === '/api/jobs/rs/cancel' && request.method === 'POST'));
    // Without canOperate there is neither a log nor a cancel button.
    page.EventSource.instances[0].emit ('job', { kind: 'backup', job: { ...jobs[2], id: 'foreign', sourceId: 'mail', canOperate: undefined } });
    await show ('foreign');
    assert.equal (button (document, 'Cancel'), undefined);
    assert.equal (document.querySelector ('.log'), null);
});
