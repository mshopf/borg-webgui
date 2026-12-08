// The restore browser in jsdom against a fake API (ported from the tests of the former listing page).
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const { webDom, settle, reply, texts, button } = require ('./web-dom');

const admin = { id: 'admin', revision: 1, enabled: true, admin: true, access: {} };
const status = (config = { max_restore_entries_trivial: 1000, max_restore_size_trivial: 100000000 }) =>
    ({ backups: { test: 2, other: 1 }, state: [], config, admin: true, scheduled: [], backupRuns: [] });
const destination = (id, name) => ({ id, name, kind: 'backup', archives: 2, days: [], lastJob: null, nextRun: null, canRun: true });
const overview = { user: { id: 'admin', admin: true }, serverTimezone: 'UTC', attention: [], restores: [], repositories: [],
    sources: [{ id: 'files', name: 'File server', origin: { type: 'local' }, access: 'operate', destinations: [destination ('test', 'Local array'), destination ('other', 'Offsite')] },
        { id: 'mail', name: 'Mail', origin: { type: 'local' }, access: 'operate', destinations: [destination ('mail', 'Local array')] }] };
const archives = [null, '2024-01-01-120000', '2024-01-02-120000'];

/** Signs in, opens the event stream and waits for the tree. */
async function open (t, hash, api, config) {
    const page = await webDom (t, 'http://localhost/' + hash, (url, options, body) => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return status (config);
        if (url === '/api/overview') return overview;
        if (url.startsWith ('/api/jobs?')) return [];
        if (url === '/api/archives/test') return archives;
        return api (url, options, body);
    });
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, { host: 'backup01' });
    page.EventSource.instances[0].open ();
    await settle ();
    const row = name => [...page.document.querySelectorAll ('.tbody .row')].find (element => element.querySelector ('.label')?.textContent === name);
    const check = name => row (name).querySelector ('input[type=checkbox]');
    return { ...page, row, check };
}

test ('one backup: lazy folders, paging, special names, selection and restore', async t => {
    const page = await open (t, '#/restore/test?mode=one', (url, options) => {
        if (url.startsWith ('/api/restore/')) return 'handle01';
        if (url.includes ('/dir%20%23%3F/?archive=')) return { c: { inside: { s: 2 } }, next: null };
        if (url.includes ('cursor=7')) return { c: { other: { s: 3 } }, next: null };
        if (url.includes ('archive=')) return { c: { '/dir #?': { c: null, C: 2, S: 5 }, file: { s: 1 } }, next: 7 };
        // Complete folders of the backup get the histories, and entries of other backups.
        if (url === '/api/data/test/') return { c: { file: { a: [-1, 2], s: 1, t: Date.UTC (2024, 0, 1) }, history: { a: [-1], s: 3 } } };
        return { c: { inside: { a: [-1, 2], s: 2 } } };
    });
    const { document, requests } = page;
    assert.ok (requests.some (request => request.url === '/api/data/test/?archive=2&cursor=0'));
    assert.deepEqual (texts (document, '.tbody .row .label'), ['dir #?/', 'file']);
    assert.equal (texts (document, '.ruler .pinlab')[0], new Intl.DateTimeFormat ('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
        .formatToParts (new Date (Date.UTC (2024, 0, 2, 12))).filter (part => part.type !== 'literal').map (part => part.value).join (' ') + ', ' +
        new Intl.DateTimeFormat ('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format (new Date (Date.UTC (2024, 0, 2, 12))));
    page.row ('dir #?/').querySelector ('.twist').click ();
    await settle ();
    assert.ok (requests.some (request => request.url === '/api/data/test/dir%20%23%3F/?archive=2&cursor=0'));
    assert.deepEqual (texts (document, '.tbody .row .label'), ['dir #?/', 'inside', 'file']);
    page.check ('file').click ();
    await settle ();
    assert.equal (button (document, 'Restore').disabled, false);
    assert.match (document.querySelector ('.tray').textContent, /Restore file/);
    page.check ('file').click ();
    await settle ();
    assert.equal (button (document, 'Restore'), undefined);
    // The last page completes the folder; then its entries get their histories, and other backups' entries show as missing.
    button (document, 'Load more entries').click ();
    await settle ();
    assert.equal (button (document, 'Load more entries'), undefined);
    assert.deepEqual (texts (document, '.tbody .row .label'), ['dir #?/', 'inside', 'file', 'history', 'other']);
    assert.match (page.row ('history').className, /dim/);
    assert.equal (page.check ('history').disabled, true);
    assert.equal (page.row ('history').querySelector ('.tag').textContent, 'Not in this backup');
    // A partly selected folder: its other child loads selected when the folder is selected.
    page.check ('inside').click ();
    await settle ();
    assert.equal (page.check ('dir #?/').indeterminate, false);
    assert.equal (page.check ('dir #?/').checked, true);
    page.check ('inside').click ();
    page.check ('file').click ();
    await settle ();
    button (document, 'Restore').click ();
    await settle ();
    const restore = requests.find (request => request.url === '/api/restore/test');
    assert.equal (restore.method, 'POST');
    assert.equal (restore.headers['X-Requested-With'], 'borg-webgui');
    assert.deepEqual (restore.body, { archive: '2024-01-02-120000', list: ['file'] });
    assert.match (document.querySelector ('.tray').textContent, /Requested\s*handle01/);
    // The restore job appears through the event stream.
    const job = { id: 'job1', kind: 'restore', destinationId: 'test', sourceId: 'files', origin: 'manual', requestedBy: 'admin', state: 'waiting', queuedAt: '2026-12-04T10:00:00Z',
        message: 'Waiting for the repository; in use by backup Web (create archive)',
        restore: { handle: 'handle01', archive: '2024-01-02-120000', paths: 1, firstPath: 'file', directory: '/srv/restore/test/2024-01-02-120000/admin-handle01' } };
    page.EventSource.instances[0].emit ('job', { kind: 'restore', job, restore: {} });
    await settle ();
    assert.match (document.querySelector ('.tray').textContent, /Waiting.*Waiting for the repository/);
    assert.equal (document.querySelector ('.tray a').getAttribute ('href'), '#/jobs/job1');
    button (document, 'Cancel').click ();
    await settle ();
    assert.ok (requests.some (request => request.url === '/api/jobs/job1/cancel' && request.method === 'POST'));
    page.EventSource.instances[0].emit ('job', { kind: 'restore', job: { ...job, state: 'done', message: 'finished restoring 1 entries' } });
    await settle ();
    assert.match (document.querySelector ('.tray').textContent, /Succeeded.*into \/srv\/restore\/test\/2024-01-02-120000\/admin-handle01/);
    // Stepping back to the older backup loads it once the pin rests.
    button (document, 'Previous backup').click ();
    await new Promise (resolve => { setTimeout (resolve, 300); });
    await settle ();
    assert.match (page.window.location.hash, /archive=2024-01-01-120000/);
    assert.ok (requests.some (request => request.url === '/api/data/test/?archive=1&cursor=0'));
});

test ('all versions: the backup to restore from is a deliberate choice; refused requests are reported', async t => {
    const page = await open (t, '#/restore/test', url => {
        if (url.startsWith ('/api/restore/')) return reply ({ error: 'Access denied' }, 403);
        return { c: { history: { a: [-1, 2], s: 3 }, old: { a: [-1], s: 4 } } };
    });
    const { document, requests } = page;
    assert.equal (page.row ('old').querySelector ('.tag').textContent.startsWith ('Deleted after'), false);
    assert.match (page.row ('old').className, /dim/);
    // Entries missing from the pinned backup can be hidden.
    const hide = page.document.querySelector ('.tools input[type=checkbox]');
    hide.click ();
    await settle ();
    assert.deepEqual (texts (document, '.tbody .row .label'), ['history']);
    hide.click ();
    await settle ();
    page.check ('history').click ();
    await settle ();
    const select = document.querySelector ('.tray select');
    assert.equal (select.value, '');
    assert.deepEqual ([...select.options].map (option => option.value), ['', '1']);
    assert.equal (button (document, 'Restore').disabled, true);
    // Keyboard selection only fires "change".
    select.value = '1';
    select.dispatchEvent (new page.window.Event ('change', { bubbles: true }));
    await settle ();
    assert.equal (button (document, 'Restore').disabled, false);
    button (document, 'Restore').click ();
    await settle ();
    assert.deepEqual (requests.find (request => request.url === '/api/restore/test').body, { archive: '2024-01-01-120000', list: ['history'] });
    assert.match (document.querySelector ('.tray [role=alert]').textContent, /Restore not started: Access denied/);
    assert.equal (button (document, 'Restore').disabled, false);
    // The chosen backup is pinned.
    assert.match (page.window.location.hash, /archive=2024-01-01-120000/);
});

test ('switching between all versions and one backup keeps the selection where it exists', async t => {
    const page = await open (t, '#/restore/test', url => {
        if (url.includes ('archive=1')) return { c: { history: { s: 3 } }, next: null };
        if (url.includes ('archive=2')) return { c: { history: { s: 3 }, newer: { s: 1 } }, next: null };
        return { c: { history: { a: [-1, 2], s: 3 }, newer: { a: [-2], s: 1 } } };
    });
    const { document } = page;
    page.check ('history').click ();
    page.check ('newer').click ();
    await settle ();
    button (document, 'One backup').click ();
    await settle ();
    assert.match (page.window.location.hash, /mode=one/);
    assert.equal (page.check ('history').checked, true);
    assert.equal (page.check ('newer').checked, true);
    assert.match (document.querySelector ('.tray').textContent, /Restore history and newer/);
    // The older backup lacks one of them; the tray says so.
    button (document, 'Previous backup').click ();
    await new Promise (resolve => { setTimeout (resolve, 300); });
    await settle ();
    assert.equal (page.check ('history').checked, true);
    assert.match (document.querySelector ('.tray').textContent, /1 selected item is not in this backup/);
});

test ('sources and their destinations are chosen separately', async t => {
    const page = await open (t, '#/restore/test', () => ({ c: {} }));
    const { document, window } = page;
    const [source, target] = document.querySelectorAll ('.tools select');
    // Mail's index is not browsable here: only sources with one are offered.
    assert.deepEqual ([...source.options].map (option => option.textContent), ['File server']);
    assert.deepEqual ([...target.options].map (option => option.textContent), ['Local array', 'Offsite']);
    assert.equal (document.querySelector ('.crumb a').textContent, 'File server, Local array');
    target.value = 'other';
    target.dispatchEvent (new window.Event ('change', { bubbles: true }));
    await settle ();
    assert.match (window.location.hash, /^#\/restore\/other/);
    assert.equal (document.querySelector ('.crumb a').textContent, 'File server, Offsite');
});

test ('large restores need a confirmation', async t => {
    const page = await open (t, '#/restore/test?mode=one', url => {
        if (url.startsWith ('/api/restore/')) return 'handle02';
        if (url.includes ('archive=')) return { c: { '/big': { c: null, C: 5000, S: 9e9 } }, next: null };
        return { c: { '/big': { a: [-1, -2], C: 5000, S: 9e9 } } };
    }, { max_restore_entries_trivial: 1000, max_restore_size_trivial: 1e9 });
    const { document, requests } = page;
    page.check ('big/').click ();
    await settle ();
    assert.match (document.querySelector ('.tray').textContent, /up to 5,001 files, 9 GB/);
    button (document, 'Restore').click ();
    await settle ();
    assert.equal (requests.some (request => request.url === '/api/restore/test'), false);
    assert.match (document.querySelector ('.tray').textContent, /Large restore/);
    button (document, 'Restore anyway').click ();
    await settle ();
    assert.deepEqual (requests.find (request => request.url === '/api/restore/test').body, { archive: '2024-01-02-120000', list: ['big/'] });
});

test ('downloads: the selection as a tar file; a busy repository or a large selection suggests Restore', async t => {
    let answer;
    const page = await webDom (t, 'http://localhost/#/restore/test?mode=one', (url, options, body) => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return { ...status (), downloads: { enabled: true, maxBytes: 5e9 } };
        if (url === '/api/overview') return overview;
        if (url.startsWith ('/api/jobs?')) return [];
        if (url === '/api/archives/test') return archives;
        if (url === '/api/restore/test/tar') return answer (body);
        if (url === '/api/restore/test') return 'handle03';
        if (url.includes ('archive=')) return { c: { '/big': { c: null, C: 5000, S: 9e9 }, file: { s: 2048 } }, next: null };
        return { c: { '/big': { a: [-1, -2], C: 5000, S: 9e9 }, file: { a: [-1, 2], s: 2048 } } };
    });
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, { host: 'backup01' });
    page.EventSource.instances[0].open ();
    await settle ();
    const { document, window, requests } = page;
    const check = name => [...document.querySelectorAll ('.tbody .row')].find (element => element.querySelector ('.label')?.textContent === name).querySelector ('input[type=checkbox]');
    const saved = [];
    window.HTMLAnchorElement.prototype.click = function () { saved.push ({ name: this.download, href: this.href }); };
    check ('file').click (); await settle ();
    // The server answers a one-time link, which the browser opens and saves itself.
    const link = '/api/restore/tar/' + 'a'.repeat (43);
    answer = () => ({ url: link });
    button (document, 'Download as .tar').click (); await settle ();
    assert.deepEqual (requests.find (request => request.url === '/api/restore/test/tar').body, { archive: '2024-01-02-120000', list: ['file'], estimatedBytes: 2048 });
    assert.deepEqual (saved, [{ name: '', href: 'http://localhost' + link }]);
    // The selection stays, for a restore instead.
    assert.match (document.querySelector ('.tray').textContent, /Restore file/);
    // A busy repository: the reason, and Restore right there.
    answer = () => reply ({ error: 'The repository is in use by backup File server to Local array (create archive); request a restore instead' }, 409);
    button (document, 'Download as .tar').click (); await settle ();
    const notice = document.querySelector ('.tray .notice.warn');
    assert.match (notice.textContent, /^Not downloaded: The repository is in use by backup File server to Local array \(create archive\); request a restore instead/);
    button (notice, 'Restore').click (); await settle ();
    assert.deepEqual (requests.find (request => request.url === '/api/restore/test').body, { archive: '2024-01-02-120000', list: ['file'] });
    assert.match (document.querySelector ('.tray').textContent, /handle03/);
    assert.equal (saved.length, 1);
    // Larger than downloads may be: the server's limit, known before asking.
    check ('big/').click (); await settle ();
    assert.equal (button (document, 'Download as .tar').disabled, true);
    assert.equal (button (document, 'Download as .tar').title, 'Downloads may be up to 5 GB; restore instead');
    check ('big/').click (); check ('file').click (); await settle ();
    answer = () => reply ({ error: 'The selection is larger than downloads may be (5000000000 bytes); request a restore instead' }, 413);
    button (document, 'Download as .tar').click (); await settle ();
    assert.match (document.querySelector ('.tray .notice.warn').textContent, /^Not downloaded: The selection is larger than downloads may be/);
    // Other failures are errors.
    answer = () => reply ({ error: 'Downloads are disabled; request a restore instead' }, 403);
    button (document, 'Download as .tar').click (); await settle ();
    assert.equal (document.querySelector ('.tray [role=alert]').textContent, 'Not downloaded: Downloads are disabled; request a restore instead');
});

test ('downloads: no tar download where the server does not allow it', async t => {
    const page = await open (t, '#/restore/test?mode=one', url => {
        if (url.includes ('archive=')) return { c: { file: { s: 1 } }, next: null };
        return { c: { file: { a: [-1, 2], s: 1 } } };
    });
    page.check ('file').click (); await settle ();
    assert.ok (button (page.document, 'Restore'));
    assert.equal (button (page.document, 'Download as .tar'), undefined);
});

test ('a changed archive table loads the backups again and keeps the backup and the selection', async t => {
    const server = { revision: 'r1', names: archives };
    const page = await webDom (t, 'http://localhost/#/restore/test?mode=one&archive=2024-01-02-120000', url => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return status ();
        if (url === '/api/overview') return overview;
        if (url.startsWith ('/api/jobs?')) return [];
        if (url === '/api/archives/test') return reply (server.names, 200, { 'X-Index-Revision': server.revision });
        const query = new URL (url, 'http://localhost').searchParams;
        if (query.get ('revision') !== server.revision) return reply ({ error: 'The backups of this destination changed; load them again' }, 409);
        if (query.get ('cursor') === '7') return { c: { later: { s: 2 } }, next: null };
        if (query.has ('archive')) return { c: { file: { s: 1 }, other: { s: 1 } }, next: 7 };
        return { c: {} };
    });
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, { host: 'backup01' });
    page.EventSource.instances[0].open ();
    await settle ();
    const { document, requests, window } = page;
    assert.ok (requests.some (request => request.url === '/api/data/test/?archive=2&cursor=0&revision=r1'));
    const row = name => [...document.querySelectorAll ('.tbody .row')].find (element => element.querySelector ('.label')?.textContent === name);
    row ('file').querySelector ('input[type=checkbox]').click ();
    await settle ();
    // A prune and a new backup: the same number of backups, but the pinned one is number 1 now.
    server.revision = 'r2';
    server.names = [null, '2024-01-02-120000', '2024-01-03-120000'];
    button (document, 'Load more entries').click ();
    await settle ();
    assert.equal (requests.filter (request => request.url === '/api/archives/test').length, 2);
    assert.ok (requests.some (request => request.url === '/api/data/test/?archive=1&cursor=0&revision=r2'));
    assert.match (window.location.hash, /archive=2024-01-02-120000/);
    assert.equal (row ('file').querySelector ('input[type=checkbox]').checked, true);
    assert.match (document.querySelector ('.tree .notice').textContent, /The backups changed meanwhile/);
    assert.equal (document.querySelector ('.tree [role=alert]'), null);
    button (document, 'Load more entries').click ();
    await settle ();
    assert.ok (requests.some (request => request.url === '/api/data/test/?archive=1&cursor=7&revision=r2'));
    assert.ok (row ('later'));
});

test ('stepping through backups: the pin moves at once, Restore and Download wait for the tree of that backup', async t => {
    const names = [null, '2024-01-01-120000', '2024-01-02-120000', '2024-01-03-120000'];
    const page = await webDom (t, 'http://localhost/#/restore/test?mode=one', url => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return { ...status (), downloads: { enabled: true, maxBytes: null } };
        if (url === '/api/overview') return overview;
        if (url.startsWith ('/api/jobs?')) return [];
        if (url === '/api/archives/test') return names;
        if (url === '/api/restore/test') return 'handle04';
        if (url.includes ('archive=')) return { c: { file: { s: 1 } }, next: null };
        return { c: { file: { a: [-1, 2, 3], s: 1 } } };
    });
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, { host: 'backup01' });
    page.EventSource.instances[0].open ();
    await settle ();
    const { document, window, requests } = page;
    const check = () => [...document.querySelectorAll ('.tbody .row')].find (element => element.querySelector ('.label')?.textContent === 'file').querySelector ('input[type=checkbox]');
    check ().click ();
    await settle ();
    assert.equal (button (document, 'Restore').disabled, false);
    assert.equal (button (document, 'Download as .tar').disabled, false);
    // Two quick steps back: each starts from the backup asked for, not from the one still shown.
    const ruler = document.querySelector ('.ruler');
    ruler.dispatchEvent (new window.KeyboardEvent ('keydown', { key: 'ArrowLeft', bubbles: true }));
    await settle ();
    assert.match (window.location.hash, /archive=2024-01-02-120000/);
    assert.equal (button (document, 'Restore').disabled, true);
    assert.equal (button (document, 'Download as .tar').disabled, true);
    ruler.dispatchEvent (new window.KeyboardEvent ('keydown', { key: 'ArrowLeft', bubbles: true }));
    await settle ();
    assert.match (window.location.hash, /archive=2024-01-01-120000/);
    assert.equal (ruler.getAttribute ('aria-valuenow'), '1');
    assert.equal (button (document, 'Restore').disabled, true);
    // Only the backup the steps came to rest on is loaded; then the selection is there again.
    await new Promise (resolve => { setTimeout (resolve, 300); });
    await settle ();
    assert.deepEqual (requests.filter (request => request.url.includes ('archive=')).map (request => new URL (request.url, 'http://x').searchParams.get ('archive')), ['3', '1']);
    assert.equal (check ().checked, true);
    assert.equal (button (document, 'Restore').disabled, false);
    button (document, 'Restore').click ();
    await settle ();
    assert.deepEqual (requests.find (request => request.url === '/api/restore/test').body, { archive: '2024-01-01-120000', list: ['file'] });
});

/** A destination whose folder "big" has more pages than the browser searches through. */
async function large (t, hash) {
    const page = await webDom (t, 'http://localhost/' + hash, url => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return status ();
        if (url === '/api/overview') return overview;
        if (url.startsWith ('/api/jobs?')) return [];
        if (url === '/api/archives/test') return archives;
        if (url === '/api/restore/test') return 'handle05';
        const { pathname, searchParams } = new URL (url, 'http://localhost');
        const archive = searchParams.get ('archive'), cursor = Number (searchParams.get ('cursor'));
        if (pathname === '/api/data/test/') return archive ? { c: { '/big': { c: null, C: 30, S: 30 } }, next: null } : { c: { '/big': { a: [-1, -2], c: null } } };
        if (pathname === '/api/data/test/big/' && archive) return { c: { ['f' + String (cursor).padStart (2, '0')]: { s: 1 } }, next: cursor < 21 ? cursor + 1 : null };
        if (pathname === '/api/data/test/big/') return { a: [-1, -2], c: { zz: { a: [-2], s: 5 }, '/old': { a: [-1], c: null }, f00: { a: [-1, 2], s: 1 } } };
        // The index finds "old" in every backup; only its history says that backup 2 does not hold it.
        if (pathname === '/api/data/test/big/old/' && archive) return { c: {}, next: null };
        if (pathname === '/api/data/test/big/old/') return { a: [-1], c: { inside: { a: [-1], s: 1 } } };
        throw Error ('Unexpected ' + url);
    });
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, { host: 'backup01' });
    page.EventSource.instances[0].open ();
    await settle ();
    const row = name => [...page.document.querySelectorAll ('.tbody .row')].find (element => element.querySelector ('.label')?.textContent === name);
    return { ...page, row };
}

test ('a selected file beyond the searched pages stays selected, unchecked, until the last page', async t => {
    const page = await large (t, '#/restore/test?path=big%2F');
    const { document, row, requests } = page;
    row ('zz').querySelector ('input[type=checkbox]').click ();
    await settle ();
    button (document, 'One backup').click ();
    await settle ();
    assert.equal (row ('zz').querySelector ('.tag').textContent, 'Not checked');
    assert.equal (row ('zz').querySelector ('input[type=checkbox]').checked, true);
    assert.match (document.querySelector ('.tray').textContent, /Restore zz/);
    assert.match (document.querySelector ('.tray').textContent, /1 selected item is not checked in this backup yet/);
    assert.doesNotMatch (document.querySelector ('.tray').textContent, /not in this backup/);
    button (document, 'Restore').click (); await settle ();
    // Unchecked entries make the size unknown: the restore needs a confirmation.
    assert.equal (requests.some (request => request.url === '/api/restore/test'), false);
    button (document, 'Restore anyway').click (); await settle ();
    assert.deepEqual (requests.find (request => request.url === '/api/restore/test').body, { archive: '2024-01-02-120000', list: ['big/zz'] });
});

test ('the last page of a large folder settles unchecked entries', async t => {
    const page = await large (t, '#/restore/test?path=big%2F');
    const { document, row } = page;
    row ('zz').querySelector ('input[type=checkbox]').click ();
    await settle ();
    button (document, 'One backup').click ();
    await settle ();
    button (document, 'Load more entries').click ();
    await settle ();
    assert.match (document.querySelector ('.tray').textContent, /1 selected item is not in this backup/);
    assert.equal (row ('zz').querySelector ('input[type=checkbox]').disabled, true);
    assert.equal (row ('zz').querySelector ('.tag').textContent, 'Not in this backup');
});

test ('a folder of another backup in a large folder is not in this backup, not empty', async t => {
    const page = await large (t, '#/restore/test?mode=one&path=big%2Fold%2F');
    assert.match (page.document.querySelector ('.tree').textContent, /This folder is not in this backup/);
    assert.equal (page.document.querySelector ('.tbody .row.note'), null);
});

test ('a file chosen in all versions stays a file across a switch to one backup and back', async t => {
    const page = await open (t, '#/restore/test?path=docs%2F', url => {
        if (url.startsWith ('/api/restore/')) return 'handle06';
        if (url === '/api/data/test/?archive=2&cursor=0') return { c: { '/docs': { c: null, C: 1, S: 1 } }, next: null };
        if (url === '/api/data/test/docs/?archive=2&cursor=0') return { c: { a: { s: 1 } }, next: null };
        if (url === '/api/data/test/') return { c: { '/docs': { a: [-1, -2], c: null } } };
        if (url === '/api/data/test/docs/') return { a: [-1, -2], c: { a: { a: [-1, 2], s: 1 }, b: { a: [-1], s: 2 } } };
        throw Error ('Unexpected ' + url);
    });
    const { document } = page;
    page.check ('a').click (); await settle ();
    button (document, 'One backup').click (); await settle ();
    // Backup 2 holds only a: the folder counts as selected there.
    assert.equal (page.check ('a').checked, true);
    button (document, 'All versions').click (); await settle ();
    assert.equal (page.check ('a').checked, true);
    assert.equal (page.check ('b').checked, false);
    assert.match (document.querySelector ('.tray').textContent, /Restore a/);
});

test ('older versions have no known size: the tray says so and always asks', async t => {
    const page = await webDom (t, 'http://localhost/#/restore/test', url => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return { ...status (), downloads: { enabled: true, maxBytes: 1000 } };
        if (url === '/api/overview') return overview;
        if (url.startsWith ('/api/jobs?')) return [];
        if (url === '/api/archives/test') return archives;
        if (url === '/api/restore/test') return 'handle07';
        if (url === '/api/restore/test/tar') return { url: '/api/restore/tar/' + 'b'.repeat (43) };
        // Two versions; the index knows the size of the newer one only.
        return { c: { report: { a: [-1, -2], s: 2048, t: Date.UTC (2024, 0, 2) } } };
    });
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, { host: 'backup01' });
    page.EventSource.instances[0].open ();
    await settle ();
    const { document, window, requests } = page;
    [...document.querySelectorAll ('.tbody .row')][0].querySelector ('input[type=checkbox]').click ();
    await settle ();
    const from = value => { const select = document.querySelector ('.tray select'); select.value = value; select.dispatchEvent (new window.Event ('change', { bubbles: true })); return settle (); };
    await from ('2');
    assert.match (document.querySelector ('.tray .what').textContent, /1 file, 2\.05 kB/);
    // Larger than downloads may be: known before asking.
    assert.equal (button (document, 'Download as .tar').disabled, true);
    await from ('1');
    assert.match (document.querySelector ('.tray .what').textContent, /1 file, size unknown for older versions/);
    // An unknown size is no reason to refuse the download here; the server counts what it sends.
    assert.equal (button (document, 'Download as .tar').disabled, false);
    window.HTMLAnchorElement.prototype.click = () => {};
    button (document, 'Download as .tar').click (); await settle ();
    assert.deepEqual (requests.find (request => request.url === '/api/restore/test/tar').body, { archive: '2024-01-01-120000', list: ['report'] });
    button (document, 'Restore').click (); await settle ();
    assert.equal (requests.some (request => request.url === '/api/restore/test'), false);
    assert.match (document.querySelector ('.tray').textContent, /Size unknown: 1 file/);
    button (document, 'Restore anyway').click (); await settle ();
    assert.deepEqual (requests.find (request => request.url === '/api/restore/test').body, { archive: '2024-01-01-120000', list: ['report'] });
});

test ('users who may only browse a source get no selection and no restore tray', async t => {
    const reader = { id: 'reader', revision: 1, enabled: true, admin: false, access: { files: 'browse', mail: 'restore' } };
    const page = await webDom (t, 'http://localhost/#/restore/test', url => {
        if (url === '/api/session') return reader;
        if (url === '/api/status') return { ...status (), admin: false };
        if (url === '/api/overview') return { ...overview, user: { id: 'reader', admin: false }, sources: overview.sources.map (source => ({ ...source, access: source.id === 'files' ? 'browse' : 'restore' })) };
        if (url.startsWith ('/api/jobs?')) return [];
        if (url === '/api/archives/test') return archives;
        return { c: { history: { a: [-1, 2], s: 3 } } };
    });
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, { host: 'backup01' });
    page.EventSource.instances[0].open ();
    await settle ();
    const { document } = page;
    assert.deepEqual (texts (document, '.tbody .row .label'), ['history']);
    assert.equal (document.querySelector ('.tbody input[type=checkbox]'), null);
    assert.equal (document.querySelector ('.tray'), null);
    assert.equal (button (document, 'Restore'), undefined);
});
