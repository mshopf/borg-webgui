// Sources in jsdom: the list, a new source with a destination, edits of a saved source, revision
// conflicts, external sources, effective patterns and deletion.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const { webDom, settle, reply, texts, button } = require ('./web-dom');
const { admin, emptyStatus, emptyOverview } = require ('./web-fixtures');
const { sourceSchema } = require ('../dist/config/management-schema');

const schedule = { frequency: 'daily', timezone: 'Europe/Berlin', times: ['03:00'], weekdays: [1, 2, 3, 4, 5, 6, 7], monthdays: [1], catchUpHours: 0 };
const fileserver = () => ({ id: 'fileserver', name: 'File server', revision: 3, origin: { type: 'local' }, paths: ['/srv/projects', '/home'],
    exclude: { templates: ['linux', 'webgui'], patterns: ['*/.snapshots'] }, options: { oneFileSystem: true, excludeCaches: true }, hooks: { before: null },
    restore: { directory: './restore', keepDays: 0, extractArgs: [] },
    // indexFile (migrated legacy trees) is a field of the schema that the editor does not show.
    destinations: [{ id: 'fileserver-local', name: 'Local array', repository: 'local', enabled: true, schedule, retention: { enabled: true, daily: 14, weekly: 8, monthly: 24, yearly: 10 },
        compression: 'lz4', timeoutMinutes: 720, index: true, extraPatterns: [], indexFile: 'data/legacy/fileserver-local-data-tree.bin' }] });
const configuration = () => ({
    sources: [fileserver ()],
    repositories: [{ id: 'local', name: 'Local array', revision: 1, location: '/backup/borg', maintenance: { compact: 'never', checkEveryDays: 0, verifyData: false }, keyExportedAt: null },
        { id: 'offsite', name: 'Offsite', revision: 1, location: 'ssh://borg@dc2/./borg', credential: 'offsite-key', maintenance: { compact: 'after-prune', checkEveryDays: 0, verifyData: false }, keyExportedAt: null }],
    credentials: [{ id: 'offsite-key', name: 'Offsite key', revision: 1, sshIdentityFile: '/root/.ssh/id_offsite', hasPassphrase: true }],
    users: [admin],
    templates: [{ id: 'linux', name: 'Linux system and temporary paths', description: 'Virtual filesystems', patterns: ['/dev/*', '/proc/*', '/sys/*', '/run/*', '/tmp/*', '/var/tmp/*', '*/lost+found'] },
        { id: 'trash', name: 'Trash folders', description: 'Deleted files', patterns: ['*/.Trash-*', '*/.Trash', '*/.recycle', '*/$RECYCLE.BIN'] },
        { id: 'webgui', name: 'This server\'s logs, indexes and restores', description: 'Outputs', patterns: [] }],
    serverTimezone: 'Europe/Berlin'
});

async function open (t, hash, api = () => undefined, user = admin) {
    const state = { config: configuration () };
    const page = await webDom (t, 'http://localhost/' + hash, async (url, options, body) => {
        if (url === '/api/session') return user;
        if (url === '/api/status') return emptyStatus;
        if (url === '/api/overview') return emptyOverview;
        if (url.startsWith ('/api/jobs?')) return [];
        const answer = await api (url, options, body, state);
        if (answer !== undefined) return answer;
        if (url === '/api/admin/config') return user.admin ? structuredClone (state.config) : reply ({ error: 'Access denied' }, 403);
        throw Error ('Unexpected ' + url);
    });
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, {});
    page.EventSource.instances[0].open ();
    await settle ();
    const input = async (element, value, type = 'input') => {
        element.value = value;
        element.dispatchEvent (new page.window.Event (type, { bubbles: true }));
        await settle ();
    };
    const field = label => [...page.document.querySelectorAll ('label.f')].find (element => element.querySelector (':scope > span').textContent === label)?.querySelector ('input, textarea, select');
    const changed = async () => { page.EventSource.instances[0].emit ('config', { changes: [{ collection: 'sources', id: 'fileserver', revision: 4 }] }); await settle (); };
    return { ...page, state, input, field, changed };
}

test ('sources: the list for administrators, nothing for others', async t => {
    const page = await open (t, '#/sources');
    const { document } = page;
    assert.deepEqual (texts (document, '.bar nav a'), ['Overview', 'Restore', 'Sources', 'Repositories', 'Jobs', 'Access']);
    assert.equal (document.querySelector ('.bar nav a[aria-current]').textContent, 'Sources');
    const cells = [...document.querySelectorAll ('tbody tr')[0].cells].map (cell => cell.textContent);
    assert.deepEqual (cells, ['File server fileserver', 'Local', '/srv/projects, /home', 'Local array', 'Edit']);
    assert.equal (document.querySelector ('.head .acts a').getAttribute ('href'), '#/sources/new');
});

test ('sources: only administrators may open them', async t => {
    const page = await open (t, '#/sources/fileserver', undefined, { id: 'op', revision: 1, enabled: true, admin: false, access: { '*': 'operate' } });
    assert.deepEqual (texts (page.document, '.bar nav a'), ['Overview', 'Restore', 'Jobs']);
    assert.equal (page.document.querySelector ('.notice').textContent, 'Only administrators can change the configuration.');
    assert.equal (page.requests.some (request => request.url === '/api/admin/config'), false);
});

test ('sources: a new source with an SSH host and a scheduled destination', async t => {
    let saved;
    const page = await open (t, '#/sources/new', (url, options, body, state) => {
        if (url === '/api/admin/sources/mail-server' && options.method === 'PUT') {
            saved = body;
            const source = { ...body.source, revision: 1 };
            state.config.sources.push (source);
            return { revision: 1, source, changes: [] };
        }
        return undefined;
    });
    const { document, window, input, field } = page;
    assert.equal (document.querySelector ('h1').textContent, 'New source');
    await input (field ('Name'), 'Mail server');
    assert.equal (field ('ID').value, 'mail-server');
    button (document, 'Another host (SSH pull)').click (); await settle ();
    await input (field ('Host'), 'mail.example.org');
    await input (field ('SSH key'), 'offsite-key', 'change');
    await input (field ('Paths, one per line'), '/var/vmail\n\n /etc \n');
    // Templates show their number of patterns; the server's own outputs have none listed.
    assert.deepEqual (texts (document, '.tpl .check').map (text => text.replace (/\s+/g, ' ')), ['Linux system and temporary paths7 patterns', 'Trash folders4', 'This server\'s logs, indexes and restores']);
    assert.deepEqual ([...document.querySelectorAll ('.tpl input')].map (box => box.checked), [true, true, true]);
    document.querySelectorAll ('.tpl input')[1].click (); await settle ();
    // A destination starts on the first repository, unscheduled, with the default retention.
    button (document, 'Add destination').click (); await settle ();
    const row = () => document.querySelector ('.dests tbody tr');
    assert.deepEqual ([...row ().cells].slice (1, 5).map (cell => cell.textContent), ['Local array/backup/borg', 'Manual only', '14 d, 8 w, 24 m, 10 y', 'Not saved']);
    assert.equal (document.querySelector ('input[aria-label="Archive prefix"]').value, 'mail-server-local');
    await input (document.querySelector ('select[aria-label="Repository"]'), 'offsite', 'change');
    assert.equal (document.querySelector ('input[aria-label="Archive prefix"]').value, 'mail-server-offsite');
    assert.equal (document.querySelector ('input[aria-label="Destination name"]').value, 'Offsite');
    row ().querySelector ('[role=switch]').click (); await settle ();
    // Weekly runs on chosen days, two times a day.
    button (document, 'On weekdays').click (); await settle ();
    for (const day of ['Tue', 'Wed', 'Thu', 'Fri', 'Sat']) button (document, day).click ();
    await settle ();
    button (document, 'Add time').click (); await settle ();
    assert.equal (row ().cells[2].textContent, 'Mon, Sun at 00:00, 03:00');
    // The retention preview: kept archives on a log axis, oldest left.
    assert.match (document.querySelector ('.edg').textContent, /Up to 56 archives, reaching back 12 years/);
    assert.ok (document.querySelectorAll ('svg.keep rect.daily').length === 14);
    assert.equal (document.querySelectorAll ('svg.keep rect.yearly').length, 10);
    await input (document.querySelector ('input[aria-label="Yearly"]'), '0');
    assert.match (document.querySelector ('.edg').textContent, /reaching back 2 years/);
    button (document, 'Save source').click (); await settle ();
    assert.equal (saved.revision, null);
    const source = saved.source;
    assert.deepEqual ([source.id, source.name, source.origin, source.paths, source.exclude.templates],
        ['mail-server', 'Mail server', { type: 'ssh-pull', host: 'mail.example.org', user: 'root', port: 22, credential: 'offsite-key' }, ['/var/vmail', '/etc'], ['linux', 'caches', 'webgui']]);
    const [destination] = source.destinations;
    assert.deepEqual ([destination.id, destination.repository, destination.enabled, destination.schedule.frequency, destination.schedule.weekdays, destination.schedule.times, destination.schedule.timezone, destination.retention.yearly, destination.compression],
        ['mail-server-offsite', 'offsite', true, 'weekly', [1, 7], ['03:00', '00:00'], 'Europe/Berlin', 0, 'lz4']);
    assert.equal (window.location.hash, '#/sources/mail-server');
    await settle ();
    assert.equal (document.querySelector ('h1').textContent, 'Mail server');
    assert.equal (field ('ID'), undefined);
});

test ('sources: edits count changed fields, conflicts keep the draft, external sources drop retention', async t => {
    const puts = [];
    let conflict = true;
    const page = await open (t, '#/sources/fileserver', (url, options, body, state) => {
        if (url === '/api/admin/sources/fileserver' && options.method === 'PUT') {
            puts.push (body);
            if (conflict) return reply ({ error: 'Source fileserver was changed meanwhile; reload before saving' }, 409);
            const source = { ...body.source, revision: 5 };
            state.config.sources = [source];
            return { revision: 5, source, changes: [] };
        }
        if (url === '/api/admin/preview-exclusions') return ['*/.snapshots', '/dev/*', 'pp:/srv/borg-webgui/log'];
        return undefined;
    });
    const { document, input, field, state, changed } = page;
    assert.equal (document.querySelector ('h1').textContent, 'File server');
    assert.equal (button (document, 'Save source').disabled, true);
    await input (field ('Name'), 'Files');
    await input (field ('Restore into'), '/srv/restore');
    assert.equal (document.querySelector ('.head .hint').textContent, 'Unsaved changes in 2 fields');
    button (document, 'Discard').click (); await settle ();
    assert.equal (field ('Name').value, 'File server');
    assert.equal (document.querySelector ('.head .hint').textContent, '');
    // Effective patterns come from the server for the source as edited.
    button (document, 'Show effective patterns').click (); await settle ();
    assert.equal (document.querySelector ('pre.patterns').textContent, '*/.snapshots\n/dev/*\npp:/srv/borg-webgui/log');
    assert.equal (page.requests.find (request => request.url === '/api/admin/preview-exclusions').body.source.id, 'fileserver');
    // Without own changes, a change by someone else is followed silently.
    state.config.sources[0] = { ...fileserver (), name: 'File server 2', revision: 4 };
    await changed ();
    assert.equal (field ('Name').value, 'File server 2');
    await input (field ('Name'), 'Files');
    state.config.sources[0] = { ...fileserver (), paths: ['/srv'], revision: 5 };
    await changed ();
    assert.match (document.querySelector ('.notice.warn').textContent, /^Changed by someone else/);
    assert.equal (field ('Name').value, 'Files');
    // The revision read is outdated: no saving until Reload; the draft stays until then.
    assert.equal (button (document, 'Save source').disabled, true);
    assert.equal (puts.length, 0);
    assert.equal (field ('Name').value, 'Files');
    button (document, 'Reload').click (); await settle ();
    assert.equal (field ('Name').value, 'File server');
    assert.equal (field ('Paths, one per line').value, '/srv');
    assert.equal (document.querySelector ('.notice'), null);
    // External writers: no paths, exclusions, retention or compression.
    button (document, 'External writer').click (); await settle ();
    assert.equal (field ('Paths, one per line'), undefined);
    assert.equal (document.querySelector ('.dests tbody tr').cells[3].textContent, 'Index only');
    button (document, 'Edit').click (); await settle ();
    assert.equal (document.querySelector ('select[aria-label="Compression"]'), null);
    assert.match (document.querySelector ('.edg').textContent, /Archive prefix fileserver-local, fixed after creation/);
    conflict = false;
    button (document, 'Save source').click (); await settle ();
    const external = puts.at (-1);
    assert.equal (external.revision, 5);
    assert.deepEqual (external.source.origin, { type: 'external' });
    assert.deepEqual (external.source.paths, []);
    assert.equal ('retention' in external.source.destinations[0], false);
    assert.equal ('compression' in external.source.destinations[0], false);
    // Fields the editor does not show or did not touch are sent back as read, in a form the server accepts.
    assert.deepEqual ([external.source.hooks, external.source.restore.keepDays, external.source.destinations[0].indexFile], [{ before: null }, 0, 'data/legacy/fileserver-local-data-tree.bin']);
    assert.equal (sourceSchema.parse (external.source).destinations[0].indexFile, 'data/legacy/fileserver-local-data-tree.bin');
    assert.equal (document.querySelector ('.head .hint').textContent, 'Saved');
});

test ('sources: Reload after a refused save reads the stored source; when that fails, the draft stays', async t => {
    const puts = [];
    let configDown = false;
    const page = await open (t, '#/sources/fileserver', (url, options, body, state) => {
        if (url === '/api/admin/sources/fileserver' && options.method === 'PUT') {
            puts.push (body);
            if (body.revision !== state.config.sources[0].revision) return reply ({ error: 'Source fileserver was changed meanwhile; reload before saving' }, 409);
            const source = { ...body.source, revision: body.revision + 1 };
            state.config.sources = [source];
            return { revision: source.revision, source, changes: [] };
        }
        if (url === '/api/admin/config' && configDown) return reply ({ error: 'The server is restarting' }, 503);
        return undefined;
    });
    const { document, input, field, state } = page;
    // Saved elsewhere; the change event has not arrived.
    state.config.sources[0] = { ...fileserver (), paths: ['/srv'], revision: 4 };
    await input (field ('Name'), 'Files');
    button (document, 'Save source').click (); await settle ();
    assert.match (document.querySelector ('[role=alert]').textContent, /Not saved: Source fileserver was changed meanwhile/);
    assert.match (document.querySelector ('.notice.warn').textContent, /^Changed by someone else/);
    assert.equal (button (document, 'Save source').disabled, true);
    configDown = true;
    button (document, 'Reload').click (); await settle ();
    assert.equal (document.querySelector ('[role=alert]').textContent, 'Not reloaded: The server is restarting');
    assert.equal (field ('Name').value, 'Files');
    assert.ok (document.querySelector ('.notice.warn'));
    configDown = false;
    button (document, 'Reload').click (); await settle ();
    assert.equal (field ('Paths, one per line').value, '/srv');
    assert.equal (field ('Name').value, 'File server');
    assert.equal (document.querySelector ('.notice'), null);
    await input (field ('Name'), 'Files');
    button (document, 'Save source').click (); await settle ();
    assert.deepEqual (puts.map (put => put.revision), [3, 4]);
    assert.equal (document.querySelector ('.head .hint').textContent, 'Saved');
});

test ('sources: deleting asks first and leaves for the list', async t => {
    let deleted;
    const page = await open (t, '#/sources/fileserver', (url, options, body) => {
        if (url === '/api/admin/sources/fileserver' && options.method === 'DELETE') { deleted = body; return { deleted: true, changes: [] }; }
        return undefined;
    });
    const { document, window } = page;
    button (document, 'Delete source').click (); await settle ();
    assert.match (document.querySelector ('.head .hint').textContent, /^Delete File server and its destination\? Archives stay/);
    assert.equal (deleted, undefined);
    document.querySelector ('.head .btn.danger').click (); await settle ();
    assert.deepEqual (deleted, { revision: 3 });
    assert.equal (window.location.hash, '#/sources');
});

test ('sources: typing survives live updates of the page', async t => {
    const page = await open (t, '#/sources/fileserver');
    const { document, input, field, EventSource } = page;
    const update = async () => {
        EventSource.instances[0].emit ('job', { kind: 'backup', job: { id: 'j' + String (Math.random ()), kind: 'backup', destinationId: 'fileserver-local', sourceId: 'fileserver',
            origin: 'scheduled', state: 'running', queuedAt: '2026-12-05T03:00:00Z', message: 'Running' } });
        await settle ();
    };
    button (document, 'Edit').click (); await settle ();
    const daily = () => document.querySelector ('input[aria-label="Daily"]');
    await input (daily (), '');
    await update ();
    assert.equal (daily ().value, '');
    await input (daily (), '21');
    await update ();
    assert.equal (daily ().value, '21');
    await input (field ('Extract options'), '--numeric-ids ');
    await update ();
    assert.equal (field ('Extract options').value, '--numeric-ids ');
    assert.equal (document.querySelector ('.head .hint').textContent, 'Unsaved changes in 2 fields');
});

test ('sources: hooks with time limits, removal of old restores, and no hooks for external sources', async t => {
    const puts = [];
    const page = await open (t, '#/sources/fileserver', (url, options, body, state) => {
        if (url === '/api/admin/sources/fileserver' && options.method === 'PUT') {
            puts.push (body);
            const source = { ...body.source, revision: body.revision + 1 };
            state.config.sources = [source];
            return { revision: source.revision, source, changes: [] };
        }
        return undefined;
    });
    const { document, input, field } = page;
    const control = label => document.querySelector ('[aria-label="' + label + '"]');
    const group = label => document.querySelector ('[role=group][aria-label="' + label + '"]');
    assert.equal (control ('Before backup command').value, '');
    assert.equal (control ('Before backup time limit in minutes'), null);
    assert.match (group ('Before backup').textContent, /Runs on this server before borg create; a failure stops the run\./);
    await input (control ('Before backup command'), 'lvcreate -s -n snap -L 5G vg/home && mount /dev/vg/snap /mnt/snap');
    assert.equal (control ('Before backup time limit in minutes').value, '10');
    await input (control ('Before backup time limit in minutes'), '15');
    await input (control ('After backup command'), 'umount /mnt/snap; lvremove -f vg/snap');
    await input (control ('Remove restores after so many days'), '14');
    assert.equal (document.querySelector ('.head .hint').textContent, 'Unsaved changes in 3 fields');
    button (document, 'Save source').click (); await settle ();
    assert.deepEqual (puts[0].source.hooks, { before: { command: 'lvcreate -s -n snap -L 5G vg/home && mount /dev/vg/snap /mnt/snap', timeoutMinutes: 15 },
        after: { command: 'umount /mnt/snap; lvremove -f vg/snap', timeoutMinutes: 10 } });
    assert.equal (puts[0].source.restore.keepDays, 14);
    assert.equal (puts[0].source.destinations[0].indexFile, 'data/legacy/fileserver-local-data-tree.bin');
    assert.equal (sourceSchema.safeParse (puts[0].source).success, true);
    // An empty command removes the hook; on another host the hook runs there.
    await input (control ('Before backup command'), ' ');
    assert.equal (control ('Before backup time limit in minutes'), null);
    button (document, 'Another host (SSH pull)').click (); await settle ();
    await input (field ('Host'), 'files.example.org');
    assert.match (group ('Before backup').textContent, /Runs on files\.example\.org before borg create/);
    // External sources have no hooks.
    button (document, 'External writer').click (); await settle ();
    assert.equal (control ('After backup command'), null);
    button (document, 'Save source').click (); await settle ();
    assert.deepEqual (puts[1].source.hooks, { before: null, after: null });
    assert.equal (puts[1].source.restore.keepDays, 14);
});
