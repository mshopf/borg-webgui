// Access in jsdom: the users × sources matrix, levels saved when chosen, the user editor and the audit log.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const { webDom, settle, reply, texts, button } = require ('./web-dom');
const { admin, emptyStatus, emptyOverview } = require ('./web-fixtures');

const source = (id, name) => ({ id, name, revision: 1, origin: { type: 'local' }, paths: ['/srv'], exclude: { templates: [], patterns: [] },
    options: { oneFileSystem: true, excludeCaches: true }, restore: { directory: './restore', extractArgs: [] }, destinations: [] });
const configuration = () => ({
    sources: [source ('mail', 'Mail'), source ('files', 'File server')], repositories: [], credentials: [], templates: [], serverTimezone: 'UTC',
    settings: { revision: 1, notifications: { email: [], webhook: null, staleHours: null, warnings: false, hasWebhookToken: false }, metrics: { enabled: false, hasToken: false } },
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

test ('access: notifications and metrics with write-only tokens, a test message per channel, and conflicts', async t => {
    const puts = [];
    let testAnswer = () => ({ results: [{ channel: 'email', ok: true }, { channel: 'webhook', ok: false, error: 'The webhook answered 500' }] });
    const page = await open (t, (url, options, body, state) => {
        if (url === '/api/admin/settings' && options.method === 'PUT') {
            puts.push (body);
            if (body.revision !== state.config.settings.revision) return reply ({ error: 'Settings were changed meanwhile; reload before saving' }, 409);
            const { webhookToken, clearWebhookToken, ...notifications } = body.settings.notifications;
            const { token, clearToken, ...metrics } = body.settings.metrics;
            const previous = state.config.settings;
            const settings = { revision: previous.revision + 1,
                notifications: { ...notifications, hasWebhookToken: webhookToken !== undefined || (previous.notifications.hasWebhookToken && !clearWebhookToken) },
                metrics: { ...metrics, hasToken: token !== undefined || (previous.metrics.hasToken && !clearToken) } };
            state.config.settings = settings;
            return { revision: settings.revision, settings, changes: [] };
        }
        if (url === '/api/admin/notifications/test') return testAnswer ();
        return undefined;
    });
    const { document, input, state, EventSource } = page;
    const panel = [...document.querySelectorAll ('section.panel')].find (section => section.querySelector ('.ph')?.textContent === 'Notifications');
    const control = label => panel.querySelector ('[aria-label="' + label + '"]');
    const check = label => [...panel.querySelectorAll ('input[type=checkbox]')].find (box => box.parentElement.textContent === label);
    // Token fields appear with what they belong to.
    assert.equal (control ('Webhook token'), null);
    assert.equal (control ('Metrics token'), null);
    await input (control ('Email recipients'), 'ops@example.org, oncall@example.org');
    await input (control ('Webhook URL'), ' https://hooks.example.org/backup ');
    await input (control ('Webhook token'), 'a-webhook-token-0123456789');
    await input (control ('Stale after so many hours'), '48');
    check ('Also notify about runs that finished with warnings').click (); await settle ();
    button (panel, 'Serve Prometheus metrics at /metrics').click (); await settle ();
    await input (control ('Metrics token'), 'a-metrics-token-0123456789');
    assert.equal (button (panel, 'Send test notification').disabled, true);
    button (panel, 'Save settings').click (); await settle ();
    assert.deepEqual (puts[0], { revision: 1, settings: {
        notifications: { email: ['ops@example.org', 'oncall@example.org'], webhook: 'https://hooks.example.org/backup', staleHours: 48, warnings: true, webhookToken: 'a-webhook-token-0123456789' },
        metrics: { enabled: true, token: 'a-metrics-token-0123456789' } } });
    // Tokens never come back.
    assert.equal (control ('Webhook token').value, '');
    assert.equal (control ('Webhook token').placeholder, 'Unchanged');
    assert.equal (control ('Metrics token').placeholder, 'Unchanged');
    assert.equal (document.body.innerHTML.includes ('a-webhook-token'), false);
    assert.match (panel.textContent, /Saved/);
    assert.equal (button (panel, 'Save settings').disabled, true);
    // A test message reports each channel.
    button (panel, 'Send test notification').click (); await settle ();
    assert.deepEqual (texts (panel, '.st'), ['Email sent', 'Webhook failed']);
    assert.match (panel.textContent, /The webhook answered 500/);
    testAnswer = () => reply ({ error: 'No notification channel is configured' }, 409);
    button (panel, 'Send test notification').click (); await settle ();
    assert.equal (panel.querySelector ('[role=alert]').textContent, 'Not sent: No notification channel is configured');
    // Removing a token sends only the request to remove it; an empty stale time is the server's default.
    check ('Remove token').click (); await settle ();
    assert.equal (control ('Webhook token').disabled, true);
    await input (control ('Stale after so many hours'), '');
    button (panel, 'Save settings').click (); await settle ();
    assert.deepEqual (puts[1].settings.notifications, { email: ['ops@example.org', 'oncall@example.org'], webhook: 'https://hooks.example.org/backup', staleHours: null, warnings: true, clearWebhookToken: true });
    assert.deepEqual (puts[1].settings.metrics, { enabled: true });
    assert.equal (puts[1].revision, 2);
    // Someone else saves meanwhile: the save is refused, the draft stays until Reload.
    await input (control ('Email recipients'), 'me@example.org');
    state.config.settings = { ...state.config.settings, revision: 9, notifications: { ...state.config.settings.notifications, email: ['team@example.org'] } };
    button (panel, 'Save settings').click (); await settle ();
    assert.equal (puts[2].revision, 3);
    assert.match (panel.querySelector ('[role=alert]').textContent, /^Not saved: Settings were changed meanwhile/);
    assert.match (panel.querySelector ('.notice.warn').textContent, /^Changed by someone else/);
    assert.equal (button (panel, 'Save settings').disabled, true);
    assert.equal (control ('Email recipients').value, 'me@example.org');
    // Reload reads the stored settings; the change event may not have arrived yet.
    button (panel, 'Reload').click (); await settle ();
    assert.equal (control ('Email recipients').value, 'team@example.org');
    assert.equal (panel.querySelector ('.notice'), null);
    await input (control ('Email recipients'), 'me@example.org');
    button (panel, 'Save settings').click (); await settle ();
    assert.equal (puts[3].revision, 9);
    // A change event while editing: no saving with the outdated revision.
    await input (control ('Email recipients'), 'you@example.org');
    state.config.settings = { ...state.config.settings, revision: 11 };
    EventSource.instances[0].emit ('config', { changes: [{ collection: 'settings', id: 'settings', revision: 11 }] });
    await settle ();
    assert.match (panel.querySelector ('.notice.warn').textContent, /^Changed by someone else/);
    assert.equal (button (panel, 'Save settings').disabled, true);
});
