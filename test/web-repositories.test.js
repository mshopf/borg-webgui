// Repositories and credentials in jsdom: lists, inline editors, Initialize, write-only passphrases and conflicts.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const { webDom, settle, reply, texts, button } = require ('./web-dom');
const { admin, emptyStatus, emptyOverview } = require ('./web-fixtures');

const BORG_ID = '5d17'.repeat (16);
const configuration = () => ({
    sources: [{ id: 'files', name: 'File server', revision: 1, origin: { type: 'local' }, paths: ['/srv'], exclude: { templates: [], patterns: [] }, options: { oneFileSystem: true, excludeCaches: true },
        restore: { directory: './restore', extractArgs: [] }, destinations: [{ id: 'files-local', name: 'Local array', repository: 'local', enabled: true, schedule: {}, timeoutMinutes: 720, index: true, extraPatterns: [] }] },
    { id: 'mail', name: 'Mail', revision: 1, origin: { type: 'ssh-pull', host: 'mail', user: 'root', port: 22, credential: 'mail-ssh' }, paths: ['/var/vmail'], exclude: { templates: [], patterns: [] },
        options: { oneFileSystem: true, excludeCaches: true }, restore: { directory: './restore', extractArgs: [] }, destinations: [] }],
    repositories: [
        { id: 'local', name: 'Local array', revision: 2, location: '/backup/borg', credential: 'local-key', borgId: BORG_ID, maintenance: { compact: 'never', checkEveryDays: 0, verifyData: false }, keyExportedAt: null },
        { id: 'spare', name: 'Spare disk', revision: 1, location: '/mnt/spare', maintenance: { compact: 'after-prune', checkEveryDays: 0, verifyData: false }, keyExportedAt: null }],
    credentials: [{ id: 'local-key', name: 'Local array key', revision: 4, hasPassphrase: true },
        { id: 'mail-ssh', name: 'Mail SSH key', revision: 1, sshIdentityFile: '/root/.ssh/id_mail', hasPassphrase: false }],
    users: [admin], templates: [], serverTimezone: 'UTC'
});

const DAY = 86400000;
const local = () => ({ id: 'local', name: 'Local array', location: '/backup/borg', destinations: [], lock: { holders: ['backup File server to Local array (create archive)'], waiting: [] },
    maintenance: { compact: 'never', checkEveryDays: 0, verifyData: false }, keyExportedAt: null, sizeBytes: 2540000000000, freeBytes: 2900000000000, totalBytes: 12600000000000,
    lastCheckAt: new Date (Date.now () - 6 * DAY).toISOString (), lastCheckResult: 'ok', lastCheckJob: 'chk-1' });

async function open (t, api) {
    const state = { config: configuration (), repositories: [local ()], attention: [] };
    const page = await webDom (t, 'http://localhost/#/repositories', async (url, options, body) => {
        if (url === '/api/session') return admin;
        if (url === '/api/status') return emptyStatus;
        if (url === '/api/overview') return { ...emptyOverview, attention: state.attention, repositories: state.repositories };
        if (url.startsWith ('/api/jobs?')) return [];
        if (url === '/api/admin/config') return structuredClone (state.config);
        const answer = await api (url, options, body, state);
        if (answer !== undefined) return answer;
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
    const control = label => page.document.querySelector ('[aria-label="' + label + '"]');
    const panel = index => page.document.querySelectorAll ('section.panel')[index];
    return { ...page, state, input, control, panel };
}

test ('repositories: list, a new repository, Borg ID, Initialize and delete', async t => {
    const puts = [], deletes = [];
    const page = await open (t, (url, options, body, state) => {
        if (url.startsWith ('/api/admin/repositories/') && options.method === 'PUT') {
            puts.push ({ url, body });
            const repository = { ...body.repository, revision: (body.revision ?? 0) + 1 };
            if (repository.borgId === null) delete repository.borgId;
            state.config.repositories = [...state.config.repositories.filter (item => item.id !== repository.id), repository];
            return { revision: repository.revision, repository, changes: [] };
        }
        if (url === '/api/admin/repositories/local/initialize') return reply ({ id: 'job-init', kind: 'initialize', repositoryId: 'local', state: 'queued', queuedAt: '2026-12-05T10:00:00Z', origin: 'manual', message: 'Queued', canOperate: true }, 202);
        if (url === '/api/admin/repositories/spare' && options.method === 'DELETE') { deletes.push (body); return { deleted: true, changes: [] }; }
        return undefined;
    });
    const { document, input, control, panel } = page;
    assert.deepEqual (texts (document, '.bar nav a'), ['Overview', 'Restore', 'Sources', 'Repositories', 'Jobs', 'Access']);
    const rows = [...panel (0).querySelectorAll ('tbody tr')].map (row => [...row.cells].map (cell => cell.textContent));
    assert.deepEqual (rows, [
        ['Local arraylocal', '/backup/borg', 'Local array key Passphrase', 'File server to Local array', '2.54 TB', '2.9 TB', '6 days ago', 'In use', 'Edit'],
        ['Spare diskspare', '/mnt/spare', 'None', 'Unused', 'Unknown', 'Not reported', 'Never', 'Idle', 'Edit']]);
    // A new repository: the ID follows the name until it is edited.
    button (panel (0), 'Add repository').click (); await settle ();
    await input (control ('Repository name'), 'Offsite copy');
    assert.equal (control ('Repository ID').value, 'offsite-copy');
    await input (control ('Location'), ' ssh://borg@dc2/./copy ');
    await input (control ('Credential'), 'local-key', 'change');
    button (document, 'Save repository').click (); await settle ();
    assert.deepEqual (puts[0], { url: '/api/admin/repositories/offsite-copy', body: { revision: null, repository: { id: 'offsite-copy', name: 'Offsite copy', location: 'ssh://borg@dc2/./copy',
        credential: 'local-key', maintenance: { compact: 'never', checkEveryDays: 0, verifyData: false }, keyExportedAt: null } } });
    assert.ok (texts (panel (0), 'tbody .nm div').includes ('Offsite copy'));
    button (document, 'Close').click (); await settle ();
    // The recorded Borg ID is sent back unchanged, or null to forget it.
    button (panel (0).querySelector ('tbody tr'), 'Edit').click (); await settle ();
    assert.match (panel (0).querySelector ('.edg').textContent, new RegExp (BORG_ID));
    await input (control ('Location'), '/backup/borg2');
    assert.match (panel (0).querySelector ('.edg').textContent, /A new location forgets the recorded Borg ID/);
    await input (control ('Location'), '/backup/borg');
    // Initialize needs a credential with a passphrase and no unsaved changes.
    button (document, 'Initialize').click (); await settle ();
    assert.equal ([...document.querySelectorAll ('.edg a')].find (link => link.textContent === 'Initialization queued').getAttribute ('href'), '#/jobs/job-init');
    [...panel (0).querySelectorAll ('.edg input[type=checkbox]')].find (box => box.parentElement.textContent === 'Forget it').click (); await settle ();
    assert.equal (button (document, 'Initialize').disabled, true);
    button (document, 'Save repository').click (); await settle ();
    assert.equal (puts[1].body.revision, 2);
    assert.equal (puts[1].body.repository.borgId, null);
    // Repositories in use cannot be deleted; others after a confirmation.
    assert.equal (button (document, 'Delete repository').disabled, true);
    button (document, 'Close').click (); await settle ();
    const spare = [...panel (0).querySelectorAll ('tbody tr')].find (row => row.textContent.startsWith ('Spare disk'));
    button (spare, 'Edit').click (); await settle ();
    assert.equal (button (document, 'Initialize').disabled, true);
    assert.equal (button (document, 'Initialize').title, 'Needs a credential with a passphrase');
    button (document, 'Delete repository').click (); await settle ();
    assert.match (panel (0).querySelector ('.edg').textContent, /Delete Spare disk\? The repository itself stays\./);
    panel (0).querySelector ('.edg .btn.danger:not(.ghost)').click (); await settle ();
    assert.deepEqual (deletes, [{ revision: 1 }]);
    assert.equal (texts (panel (0), 'tbody .nm div').includes ('Spare disk'), false);
});

test ('credentials: passphrases are write-only, removable, and conflicts keep the draft', async t => {
    const puts = [];
    const page = await open (t, (url, options, body, state) => {
        if (url.startsWith ('/api/admin/credentials/') && options.method === 'PUT') {
            puts.push (body);
            const { passphrase, clearPassphrase, ...rest } = body.credential;
            const previous = state.config.credentials.find (item => item.id === rest.id);
            if (previous && previous.revision !== body.revision) return reply ({ error: 'Credential local-key was changed meanwhile; reload before saving' }, 409);
            const credential = { ...rest, revision: (body.revision ?? 0) + 1, hasPassphrase: passphrase !== undefined || (previous?.hasPassphrase === true && !clearPassphrase) };
            state.config.credentials = [...state.config.credentials.filter (item => item.id !== credential.id), credential];
            return { revision: credential.revision, credential, changes: [] };
        }
        return undefined;
    });
    const { document, input, control, panel, state, EventSource } = page;
    const rows = () => [...panel (1).querySelectorAll ('tbody tr')].map (row => [...row.cells].map (cell => cell.textContent));
    assert.deepEqual (rows (), [['Local array keylocal-key', 'Set', 'Default', 'Local array', 'Edit'], ['Mail SSH keymail-ssh', 'None', '/root/.ssh/id_mail', 'Mail (SSH pull)', 'Edit']]);
    button (panel (1).querySelector ('tbody tr'), 'Edit').click (); await settle ();
    assert.equal (control ('Passphrase').value, '');
    assert.equal (control ('Passphrase').placeholder, 'Unchanged');
    assert.equal (button (document, 'Save credential').disabled, true);
    await input (control ('Passphrase'), 'correct horse battery');
    button (document, 'Save credential').click (); await settle ();
    assert.deepEqual (puts.at (-1), { revision: 4, credential: { id: 'local-key', name: 'Local array key', passphrase: 'correct horse battery' } });
    // The passphrase never comes back; the field is empty again.
    assert.equal (control ('Passphrase').value, '');
    assert.equal (document.body.innerHTML.includes ('correct horse battery'), false);
    // Removing it disables the field and sends only the request to remove it.
    [...panel (1).querySelectorAll ('.edg input[type=checkbox]')][0].click (); await settle ();
    assert.equal (control ('Passphrase').disabled, true);
    // Someone else changes the credential meanwhile; the save is refused before the change event arrives.
    state.config.credentials = state.config.credentials.map (item => item.id === 'local-key' ? { ...item, name: 'Renamed', revision: 9 } : item);
    button (document, 'Save credential').click (); await settle ();
    assert.deepEqual (puts.at (-1), { revision: 5, credential: { id: 'local-key', name: 'Local array key', clearPassphrase: true } });
    assert.match (panel (1).querySelector ('[role=alert]').textContent, /Not saved: Credential local-key was changed meanwhile/);
    assert.match (panel (1).querySelector ('.notice.warn').textContent, /^Changed by someone else/);
    assert.equal (button (document, 'Save credential').disabled, true);
    // Reload reads the stored credential, not the outdated copy of the page.
    button (panel (1), 'Reload').click (); await settle ();
    assert.equal (control ('Credential name').value, 'Renamed');
    assert.equal (control ('Passphrase').disabled, false);
    await input (control ('Credential name'), 'Local key');
    button (document, 'Save credential').click (); await settle ();
    assert.deepEqual (puts.at (-1), { revision: 9, credential: { id: 'local-key', name: 'Local key' } });
    EventSource.instances[0].emit ('config', { changes: [{ collection: 'credentials', id: 'local-key', revision: 10 }] });
    await settle ();
    // Deleting a credential in use is not offered.
    assert.equal (button (document, 'Delete credential').disabled, true);
    // A new credential with only an SSH key.
    button (document, 'Close').click (); await settle ();
    button (panel (1), 'Add credential').click (); await settle ();
    await input (control ('Credential name'), 'Web SSH key');
    await input (control ('SSH key file'), '/root/.ssh/id_web');
    button (document, 'Save credential').click (); await settle ();
    assert.deepEqual (puts.at (-1), { revision: null, credential: { id: 'web-ssh-key', name: 'Web SSH key', sshIdentityFile: '/root/.ssh/id_web' } });
});

test ('repositories: maintenance, Run check, Export key, and checks or disk space that need attention', async t => {
    const puts = [];
    let keyAnswer = () => new Response ('BORG_KEY 5d17\n', { status: 200, headers: { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="local.key"' } });
    const page = await open (t, (url, options, body, state) => {
        if (url === '/api/admin/repositories/local' && options.method === 'PUT') {
            puts.push (body);
            const repository = { ...body.repository, revision: body.revision + 1 };
            state.config.repositories = state.config.repositories.map (item => item.id === 'local' ? repository : item);
            return { revision: repository.revision, repository, changes: [] };
        }
        if (url === '/api/admin/repositories/local/check') {
            assert.deepEqual (body, {});
            return reply ({ id: 'chk-2', kind: 'check', repositoryId: 'local', state: 'queued', queuedAt: new Date ().toISOString (), origin: 'manual', message: 'Queued', canOperate: true }, 202);
        }
        if (url === '/api/admin/repositories/local/key-export') return keyAnswer ();
        return undefined;
    });
    const { document, window, input, control, panel, state, EventSource } = page;
    const saved = [];
    window.HTMLAnchorElement.prototype.click = function () { saved.push ({ href: this.href, name: this.download }); };
    button (panel (0).querySelector ('tbody tr'), 'Edit').click (); await settle ();
    const editor = () => panel (0).querySelector ('.edg');
    // Maintenance: compaction, scheduled checks and data verification.
    button (editor (), 'Weekly').click (); await settle ();
    assert.match (editor ().textContent, /Sundays at the maintenance time/);
    await input (control ('Check every so many days'), '30');
    [...editor ().querySelectorAll ('input[type=checkbox]')].find (box => box.parentElement.textContent === 'Verify data').click (); await settle ();
    assert.equal (button (editor (), 'Export key').disabled, true);
    button (document, 'Save repository').click (); await settle ();
    assert.deepEqual (puts[0].repository.maintenance, { compact: 'weekly', checkEveryDays: 30, verifyData: true });
    // The last check and its log; a new check links to its job and shows while it runs.
    assert.match (editor ().textContent, /Last check6 days ago/);
    assert.equal ([...editor ().querySelectorAll ('a')].find (link => link.textContent === 'Open log').getAttribute ('href'), '#/jobs/chk-1');
    button (editor (), 'Run check').click (); await settle ();
    assert.equal ([...editor ().querySelectorAll ('a')].find (link => link.textContent === 'Show check in Jobs').getAttribute ('href'), '#/jobs/chk-2');
    EventSource.instances[0].emit ('job', { kind: 'check', job: { id: 'chk-2', kind: 'check', repositoryId: 'local', state: 'running', queuedAt: new Date ().toISOString (), startedAt: new Date ().toISOString (), origin: 'manual', message: 'Running' } });
    await settle ();
    assert.equal (button (editor (), 'Run check').disabled, true);
    assert.deepEqual (texts (panel (0), 'tbody tr:first-child td:nth-child(7)'), ['Checking']);
    // Export key saves Borg's output as a file and the export time comes back with the configuration.
    assert.match (editor ().textContent, /KeyNever exported/);
    button (editor (), 'Export key').click (); await settle ();
    assert.equal (saved.length, 1);
    assert.equal (saved[0].name, 'local.key');
    assert.match (saved[0].href, /^blob:/);
    state.config.repositories = state.config.repositories.map (item => item.id === 'local' ? { ...item, keyExportedAt: new Date ().toISOString (), revision: item.revision + 1 } : item);
    EventSource.instances[0].emit ('config', { changes: [{ collection: 'repositories', id: 'local', revision: 4 }] });
    await settle ();
    assert.match (editor ().textContent, /KeyExported today \d\d:\d\d/);
    keyAnswer = () => reply ({ error: 'Borg cannot export the key: repository not encrypted' }, 409);
    button (editor (), 'Export key').click (); await settle ();
    assert.equal (editor ().querySelector ('[role=alert]').textContent, 'Key not exported: Borg cannot export the key: repository not encrypted');
    assert.equal (saved.length, 1);
    // Overdue checks and low disk space show in the list.
    state.attention = [{ level: 'warning', kind: 'check-overdue', message: 'm', detail: 'd', target: { repositoryId: 'local' }, actions: ['check'] },
        { level: 'warning', kind: 'low-disk', message: 'm', detail: 'd', target: { repositoryId: 'local' }, actions: [] }];
    state.repositories = [{ ...local (), lock: { holders: [], waiting: [] } }];
    EventSource.instances[0].emit ('job', { kind: 'check', job: { id: 'chk-2', kind: 'check', repositoryId: 'local', state: 'done', queuedAt: new Date ().toISOString (), origin: 'manual', message: 'Done' } });
    await new Promise (resolve => { setTimeout (resolve, 1100); });
    await settle ();
    const row = panel (0).querySelector ('tbody tr');
    assert.equal (row.querySelector ('.st.warn').textContent, '6 days ago');
    assert.equal (row.querySelector ('.disk').className, 'disk low');
    assert.equal (row.querySelector ('.disk').title, '2.9 TB of 12.6 TB free');
    // A check that timed out or was interrupted shows like a failed one.
    state.repositories = [{ ...local (), lock: { holders: [], waiting: [] }, lastCheckResult: 'incomplete' }];
    EventSource.instances[0].emit ('job', { kind: 'check', job: { id: 'chk-3', kind: 'check', repositoryId: 'local', state: 'interrupted', queuedAt: new Date ().toISOString (), origin: 'manual', message: 'Stopped' } });
    await new Promise (resolve => { setTimeout (resolve, 1100); });
    await settle ();
    assert.equal (panel (0).querySelector ('tbody tr .st.fail').textContent, 'Incomplete 6 days ago');
});
