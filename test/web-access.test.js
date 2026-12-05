// Access in jsdom: the users × sources matrix, levels saved when chosen, the user editor and the audit log.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const { webDom, settle, reply, texts, button } = require ('./web-dom');
const { admin, emptyStatus, emptyOverview } = require ('./web-fixtures');

const source = (id, name) => ({ id, name, revision: 1, origin: { type: 'local' }, paths: ['/srv'], exclude: { templates: [], patterns: [] },
    options: { oneFileSystem: true, excludeCaches: true }, restore: { directory: './restore', extractArgs: [] }, destinations: [] });
const configuration = () => ({
    sources: [source ('mail', 'Mail'), source ('files', 'File server')], repositories: [], credentials: [], templates: [], serverTimezone: 'UTC',
    users: [admin, { id: 'jmeyer', revision: 2, enabled: true, admin: false, access: { files: 'restore' } },
        { id: 'ops', revision: 1, enabled: true, admin: false, access: { '*': 'operate', mail: 'browse' } },
        { id: 'viewer', revision: 1, enabled: false, admin: false, access: { '*': 'browse' } }]
});
const audit = Array.from ({ length: 100 }, (_, index) => ({ id: index + 2, at: new Date (Date.parse ('2026-12-05T08:00:00Z') + index * 60000).toISOString (), user: 'admin',
    action: index === 99 ? 'user.save' : 'session.login', target: index === 99 ? 'jmeyer' : 'admin',
    detail: index === 99 ? { created: false, admin: false, enabled: true, passwordChanged: true, accessAdded: ['mail: browse'], accessRemoved: [] } : { address: '127.0.0.1' } }));

async function open (t, api = () => undefined) {
    const state = { config: configuration () };
    const page = await webDom (t, 'http://localhost/#/access', async (url, options, body) => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return emptyStatus;
        if (url === '/api/overview') return emptyOverview;
        if (url.startsWith ('/api/jobs?')) return [];
        if (url === '/api/admin/config') return structuredClone (state.config);
        const answer = await api (url, options, body, state);
        if (answer !== undefined) return answer;
        if (url === '/api/admin/audit?limit=100') return audit;
        if (url.startsWith ('/api/admin/audit?limit=100&before=')) return [{ id: 1, at: '2026-12-01T10:00:00Z', user: 'system', action: 'config.migrate', target: 'management.json', detail: { from: 1, sources: ['mail'] } }];
        throw Error ('Unexpected ' + url);
    });
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, {});
    page.EventSource.instances[0].open ();
    await settle ();
    const row = id => [...page.document.querySelectorAll ('.mx tbody tr')].find (element => element.querySelector ('.u b')?.textContent === id);
    const cells = id => [...row (id).querySelectorAll ('td')].map (cell => cell.textContent);
    const input = async (element, value) => { element.value = value; element.dispatchEvent (new page.window.Event ('input', { bubbles: true })); await settle (); };
    return { ...page, state, row, cells, input };
}
const usersPut = (state, puts, refuse = () => false) => (url, options, body) => {
    if (!url.startsWith ('/api/admin/users/')) return undefined;
    if (options.method === 'DELETE') { puts.push ({ url, delete: body }); state.config.users = state.config.users.filter (user => '/api/admin/users/' + user.id !== url); return { deleted: true, changes: [] }; }
    puts.push (body);
    if (refuse (body)) return reply ({ error: 'User ops was changed meanwhile; reload before saving' }, 409);
    const { password: _, ...user } = { ...body.user, revision: (body.revision ?? 0) + 1 };
    state.config.users = [...state.config.users.filter (item => item.id !== user.id), user];
    return { revision: user.revision, user, changes: [] };
};

test ('access: one level per cell, inherited levels in italics, saved when chosen', async t => {
    const puts = [];
    let refuse = false;
    const page = await open (t, (url, options, body, state) => usersPut (state, puts, () => refuse) (url, options, body));
    const { document, window, row, cells } = page;
    assert.deepEqual (texts (document, '.bar nav a'), ['Overview', 'Restore', 'Sources', 'Repositories', 'Jobs', 'Access']);
    assert.deepEqual (texts (document, '.mx thead th'), ['User', 'All sources', 'File server', 'Mail', '']);
    assert.deepEqual (cells ('admin'), ['adminAdministrator', 'Full access to all sources, settings and users', 'Edit']);
    assert.deepEqual (cells ('jmeyer'), ['jmeyer', 'None', 'Restore', 'None', 'Edit']);
    // All sources gives ops operate everywhere: the lower own entry for Mail shows the inherited level in italics.
    assert.deepEqual (cells ('ops'), ['ops', 'Operate', 'Operate', 'Operate', 'Edit']);
    assert.deepEqual ([...row ('ops').querySelectorAll ('.lvl')].map (cell => cell.className), ['lvl o', 'lvl i', 'lvl i']);
    assert.match (row ('viewer').className, /off/);
    assert.equal (row ('viewer').querySelector ('small').textContent, 'Disabled');
    // Choosing a level saves it at once.
    const mail = () => row ('jmeyer').querySelectorAll ('.lvl')[2];
    mail ().click (); await settle ();
    assert.match (document.querySelector ('.pop p').textContent, /^jmeyer on Mail\. Saved when you choose\./);
    assert.equal (document.activeElement.textContent, 'None');
    button (document.querySelector ('.pop'), 'Browse').click (); await settle ();
    assert.deepEqual (puts.at (-1), { revision: 2, user: { id: 'jmeyer', enabled: true, admin: false, access: { files: 'restore', mail: 'browse' } } });
    assert.equal (document.querySelector ('.pop'), null);
    assert.deepEqual (cells ('jmeyer'), ['jmeyer', 'None', 'Restore', 'Browse', 'Edit']);
    // None removes the entry; Escape closes without saving.
    row ('jmeyer').querySelectorAll ('.lvl')[1].click (); await settle ();
    button (document.querySelector ('.pop'), 'None').click (); await settle ();
    assert.deepEqual (puts.at (-1).user.access, { mail: 'browse' });
    mail ().click (); await settle ();
    document.dispatchEvent (new window.KeyboardEvent ('keydown', { key: 'Escape' })); await settle ();
    assert.equal (document.querySelector ('.pop'), null);
    assert.equal (puts.length, 2);
    // A refused change says so and reloads the configuration.
    refuse = true;
    row ('ops').querySelectorAll ('.lvl')[0].click (); await settle ();
    const loads = page.requests.filter (request => request.url === '/api/admin/config').length;
    button (document.querySelector ('.pop'), 'Restore').click (); await settle ();
    assert.equal (document.querySelector ('.notice').textContent, 'Not saved: User ops was changed meanwhile; reload before saving');
    assert.equal (page.requests.filter (request => request.url === '/api/admin/config').length, loads + 1);
});

test ('access: add, edit and delete users; passwords are write-only', async t => {
    const puts = [];
    const page = await open (t, (url, options, body, state) => usersPut (state, puts) (url, options, body));
    const { document, row, input } = page;
    button (document, 'Add user').click (); await settle ();
    await input (document.querySelector ('[aria-label="User name"]'), 'hwagner');
    await input (document.querySelector ('[aria-label="Password"]'), 'short');
    assert.equal (button (document, 'Save user').disabled, true);
    assert.match (document.querySelector ('.edg').textContent, /At least 12 characters/);
    await input (document.querySelector ('[aria-label="Password"]'), 'a long enough secret');
    button (document, 'Save user').click (); await settle ();
    assert.deepEqual (puts.at (-1), { revision: null, user: { id: 'hwagner', enabled: true, admin: false, access: {}, password: 'a long enough secret' } });
    assert.equal (document.querySelector ('.mx tr.ed'), null);
    assert.ok (row ('hwagner'));
    assert.equal (document.body.innerHTML.includes ('a long enough secret'), false);
    // Editing: disabling sends no password unless one is typed.
    button (row ('jmeyer'), 'Edit').click (); await settle ();
    assert.equal (document.querySelector ('[aria-label="Password"]').placeholder, 'Unchanged');
    [...document.querySelectorAll ('.edg input[type=checkbox]')].find (box => box.parentElement.textContent === 'Can sign in').click (); await settle ();
    button (document, 'Save user').click (); await settle ();
    assert.deepEqual (puts.at (-1), { revision: 2, user: { id: 'jmeyer', enabled: false, admin: false, access: { files: 'restore' } } });
    assert.match (row ('jmeyer').className, /off/);
    button (document, 'Delete user').click (); await settle ();
    document.querySelector ('.edg .btn.danger:not(.ghost)').click (); await settle ();
    assert.deepEqual (puts.at (-1), { url: '/api/admin/users/jmeyer', delete: { revision: 3 } });
    assert.equal (row ('jmeyer'), undefined);
    // Administrators cannot delete themselves here.
    button (row ('admin'), 'Edit').click (); await settle ();
    assert.equal (button (document, 'Delete user'), undefined);
});

test ('access: the audit log, newest first, in words, with older pages on demand', async t => {
    const page = await open (t);
    const { document } = page;
    const rows = () => [...document.querySelectorAll ('.audit tbody tr')].map (row => [...row.cells].slice (1).map (cell => cell.textContent));
    assert.deepEqual (rows ()[0], ['admin', 'Saved user', 'jmeyer', 'enabled; password changed; access added: mail: browse']);
    assert.deepEqual (rows ()[1], ['admin', 'Signed in', 'admin', 'address: 127.0.0.1']);
    assert.equal (rows ().length, 100);
    button (document, 'Load older').click (); await settle ();
    assert.ok (page.requests.some (request => request.url === '/api/admin/audit?limit=100&before=' + encodeURIComponent ('2026-12-05T08:00:00.000Z')));
    assert.deepEqual (rows ().at (-1), ['system', 'Migrated the configuration', 'management.json', 'from: 1; sources: mail']);
    assert.equal (button (document, 'Load older'), undefined);
});
