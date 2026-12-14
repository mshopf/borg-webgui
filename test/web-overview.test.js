// The overview in jsdom: attention list, destinations grouped by source, live jobs, recent restores and repositories.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const { webDom, settle, reply, texts, button } = require ('./web-dom');
const { admin, emptyStatus, emptyOverview, days, webDestination, webSource, running, finished, restoreJob } = require ('./web-fixtures');

const NOW = Date.parse ('2026-12-04T12:00:00Z');
const failed = finished ('r-err', 'error', '2026-12-04', 0.15, { message: 'Remote: socket forwarding refused' });
const missed = { id: 'r-m', kind: 'backup', destinationId: 'lab-local', sourceId: 'lab', origin: 'scheduled', state: 'skipped', queuedAt: '2026-12-04T02:00:00Z',
    finishedAt: '2026-12-04T09:00:00Z', message: 'Missed: the server was not running at 02:00 (UTC)' };
const overview = {
    ...emptyOverview,
    sources: [
        webSource ([webDestination ({ lastJob: failed, days: days ('ooof'), lastSuccessAt: '2026-12-03T02:24:00Z', lastArchiveBytes: 41234567890 }),
            webDestination ({ id: 'web-offsite', name: 'Offsite', repository: { id: 'off', name: 'Offsite', location: 'ssh://borg@dc2/./web' }, lastJob: running, days: days ('or'), canRun: true })]),
        { id: 'lab', name: 'Lab', origin: { type: 'ssh-pull', host: 'lab-ws07' }, access: 'operate',
            destinations: [webDestination ({ id: 'lab-local', name: 'Lab', lastJob: missed, days: days ('ommm'), lastSuccessAt: '2026-12-01T02:10:00Z', archives: null })] },
        { id: 'zuse2', name: 'zuse2', origin: { type: 'external' }, access: 'operate',
            destinations: [webDestination ({ id: 'legacy', name: 'Legacy', kind: 'index', nextRun: null, enabled: false, archives: 83,
                lastJob: finished ('r-i', 'done', '2026-12-03', 2, { kind: 'index', destinationId: 'legacy', archive: undefined }) })] }],
    attention: [
        { level: 'error', kind: 'failed', message: 'Web → Local array: the last run failed', detail: 'Remote: socket forwarding refused',
            target: { sourceId: 'web', destinationId: 'web-local', jobId: 'r-err' }, actions: ['run', 'log'] },
        { level: 'warning', kind: 'missed', message: 'Lab → Lab: a scheduled run did not take place', detail: 'Missed: the server was not running at 02:00 (UTC)',
            target: { sourceId: 'lab', destinationId: 'lab-local', jobId: 'r-m' }, actions: ['run'] },
        { level: 'warning', kind: 'stale', message: 'Lab → Lab: no successful run for 36 hours', detail: 'Last success 2026-12-01T02:10:00.000Z',
            target: { sourceId: 'lab', destinationId: 'lab-local' }, actions: [] }],
    restores: [restoreJob ({ queuedAt: '2026-12-04T01:12:00Z' })],
    repositories: [{ id: 'local', name: 'Local array', location: '/backup/web', credential: null, hasPassphrase: false, borgId: null, destinations: [{ id: 'web-local', sourceId: 'web' }],
        lock: { holders: ['backup Web to Offsite (create archive)'], waiting: [] } }]
};

async function open (t, user, answer, api = () => { throw Error ('Unexpected'); }) {
    const page = await webDom (t, 'http://localhost/#/overview', (url, options) => {
        if (url === '/api/session') return user;
        if (url === '/api/status') return { ...emptyStatus, backups: { 'web-local': 4, legacy: 83 } };
        if (url === '/api/overview') return answer;
        if (url.startsWith ('/api/jobs?')) return [running];
        return api (url, options);
    });
    page.window.Date.now = () => NOW;
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, {});
    page.EventSource.instances[0].open ();
    await settle ();
    return page;
}

test ('overview: attention in plain words, destinations by source, live jobs, restores and repositories', async t => {
    const page = await open (t, admin, overview, (url, options) => {
        if (url === '/api/destinations/web-local/run' && options.method === 'POST') return reply ({ error: 'This destination is already queued or running' }, 409);
        if (url === '/api/jobs/r-run/cancel') return { cancelled: true };
        throw Error ('Unexpected ' + url);
    });
    const { document, requests } = page;
    assert.match (document.querySelector ('.head .sub').textContent, /^4 destinations on 3 sources\. Next: Web to Local array at \d\d:\d\d \(in .+\)\.$/);
    // Attention: failures first, each with what can be done about it.
    const items = [...document.querySelectorAll ('.attn .a')];
    assert.deepEqual (items.map (item => item.className), ['a fail', 'a warn', 'a warn']);
    assert.match (items[0].querySelector ('b').textContent, /^Web to Local array failed (at|yesterday at|on) .*\d\d:\d\d\.$/);
    assert.equal (items[0].querySelector ('p').textContent, 'Remote: socket forwarding refused');
    assert.equal (items[0].querySelector ('a').getAttribute ('href'), '#/jobs/r-err');
    assert.equal (items[1].querySelector ('b').textContent, 'Lab missed 3 scheduled runs.');
    assert.match (items[2].querySelector ('b').textContent, /^Lab has not been backed up since .+\.$/);
    assert.equal (items[2].querySelector ('button'), null);
    // One header row per source, then its destinations.
    const rows = [...document.querySelectorAll ('.status tbody tr')];
    assert.deepEqual (rows.map (row => row.className), ['src', '', '', 'src', '', 'src', '']);
    assert.deepEqual (texts (document, '.status .src b'), ['Web', 'Lab', 'zuse2']);
    assert.deepEqual (texts (document, '.status .src .tag'), ['SSH pull', 'SSH pull', 'External']);
    const cells = row => [...rows[row].cells].map (cell => cell.textContent);
    assert.equal (cells (1)[0], 'Local array/backup/web');
    assert.match (cells (1)[1], /^Failed.*, after 9 s$/);
    assert.deepEqual ([...rows[1].querySelectorAll ('.strip i')].slice (-4).map (cell => cell.className), ['o', 'o', 'o', 'f']);
    assert.equal (rows[1].querySelectorAll ('.strip i').length, 30);
    assert.equal (cells (1)[5], '41.2 GB');
    // A running job: its progress, Watch and Cancel instead of Run now and Browse.
    assert.match (cells (2)[1], /^Running/);
    assert.equal (rows[2].querySelector ('.prog').getAttribute ('aria-valuenow'), '72');
    assert.deepEqual (texts (rows[2], '.acts a, .acts button'), ['Watch', 'Cancel']);
    assert.match (cells (4)[1], /^3 runs missedLast success /);
    assert.deepEqual (texts (rows[4], '.acts a, .acts button'), ['Run now']);
    assert.match (cells (6)[1], /^Indexed/);
    assert.equal (cells (6)[3], 'Manual only');
    assert.deepEqual (texts (rows[6], '.acts a, .acts button'), ['Refresh index', 'Browse']);
    assert.equal (rows[6].querySelector ('.acts a').getAttribute ('href'), '#/restore/legacy');
    // Progress events move the bar; a finished job replaces Watch with Run now.
    page.EventSource.instances[0].emit ('progress', { id: 'r-run', destinationId: 'web-local', progress: { ...running.progress, percent: 80 } });
    await settle ();
    assert.equal (document.querySelectorAll ('.status tbody tr')[2].querySelector ('.prog').getAttribute ('aria-valuenow'), '80');
    button (document.querySelectorAll ('.status tbody tr')[2], 'Cancel').click ();
    await settle ();
    assert.ok (requests.some (request => request.url === '/api/jobs/r-run/cancel' && request.method === 'POST'));
    const { canOperate: _, ...done } = { ...running, state: 'done', finishedAt: '2026-12-04T12:00:00Z' };
    page.EventSource.instances[0].emit ('job', { kind: 'backup', job: done });
    await settle ();
    assert.deepEqual (texts (document.querySelectorAll ('.status tbody tr')[2], '.acts a, .acts button'), ['Run now']);
    // Run now reports refusals.
    button (items[0], 'Run again').click ();
    await settle ();
    assert.equal (document.querySelector ('.notice').textContent, 'Not started: This destination is already queued or running');
    // Recent restores and repositories.
    const restore = [...document.querySelectorAll ('.two section:first-child tbody td')].map (cell => cell.textContent);
    assert.deepEqual (restore.slice (1), ['jmeyer', 'Web, 24 Nov', 'thesis/chapter-3.tex +1', 'Succeeded']);
    assert.equal (document.querySelector ('.two .ph a').getAttribute ('href'), '#/jobs?filter=restores');
    assert.deepEqual (texts (document, '.two section:last-child tbody td').slice (1), ['1', 'In use']);
});

test ('overview: users who may only browse see no run actions and no repositories', async t => {
    const viewer = { id: 'jmeyer', revision: 1, enabled: true, admin: false, access: { web: 'browse' } };
    const restricted = { ...emptyOverview, user: { id: 'jmeyer', admin: false }, repositories: undefined,
        sources: [{ ...webSource ([webDestination ({ canRun: false, lastJob: finished ('r-1', 'done', '2026-12-04', 24) })]), access: 'browse' }] };
    const page = await open (t, viewer, restricted);
    const { document } = page;
    assert.deepEqual (texts (document, '.status .acts a, .status .acts button'), ['Browse']);
    assert.match (texts (document, '.status td')[2], /^Succeeded.*, took 24 min$/);
    assert.equal (document.querySelector ('.two'), null);
    assert.equal (document.querySelector ('.attn'), null);
});
