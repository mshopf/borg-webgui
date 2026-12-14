// End to end: the real server serves the shell, and the compiled UI (in jsdom) signs in, follows the
// real event stream and uses the real API for the overview, sources, jobs, access and settings.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { spawn } = require ('node:child_process');
const { once } = require ('node:events');
const argon2 = require ('argon2');
const { webDom, settle, texts, button } = require ('./web-dom');

/** The browser's EventSource over fetch, sending the session cookie of `cookies ()`. */
function realEventSource (base, cookies, streams) {
    return class EventSource {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSED = 2;
        constructor (url) {
            this.url = url;
            this.readyState = EventSource.CONNECTING;
            this.listeners = {};
            this.controller = new AbortController ();
            streams.push (this);
            void this.run ();
        }
        addEventListener (type, listener) { (this.listeners[type] ??= []).push (listener); }
        close () { this.readyState = EventSource.CLOSED; this.controller.abort (); }
        emit (type, data) { for (const listener of this.listeners[type] ?? []) listener ({ type, data }); }
        async run () {
            try {
                const response = await fetch (base + this.url, { headers: { Accept: 'text/event-stream', Cookie: cookies () }, signal: this.controller.signal });
                if (response.status !== 200) { this.readyState = EventSource.CLOSED; this.emit ('error'); return; }
                this.readyState = EventSource.OPEN;
                this.emit ('open');
                const decoder = new TextDecoder ();
                let buffer = '';
                for await (const chunk of response.body) {
                    buffer += decoder.decode (chunk, { stream: true });
                    for (let end = buffer.indexOf ('\n\n'); end >= 0; end = buffer.indexOf ('\n\n')) {
                        let type = 'message', data;
                        for (const line of buffer.slice (0, end).split ('\n')) {
                            if (line.startsWith ('event: ')) type = line.slice (7);
                            else if (line.startsWith ('data: ')) data = line.slice (6);
                        }
                        buffer = buffer.slice (end + 2);
                        if (data !== undefined) this.emit (type, data);
                    }
                }
            } catch (error) {
                if (error.name !== 'AbortError') throw error;
            }
        }
    };
}

async function until (predicate, what) {
    for (const deadline = Date.now () + 10000; Date.now () < deadline; await settle (5)) if (await predicate ()) return;
    throw Error ('Timed out waiting for ' + what);
}

test ('the real server: shell, sign-in, overview, sources, jobs, access and settings through the UI', { timeout: 60000 }, async t => {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-e2e-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    await fs.mkdir (path.join (dir, 'etc'));
    await fs.writeFile (path.join (dir, 'etc/server.json'), JSON.stringify ({ httpPort: 0 }));
    await fs.writeFile (path.join (dir, 'etc/management.json'), JSON.stringify ({ version: 2,
        sources: [{ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv/www'],
            destinations: [{ id: 'web-local', name: 'Local array', repository: 'local', schedule: { timezone: 'UTC', times: ['03:00'] } }] }],
        repositories: [{ id: 'local', name: 'Local array', location: path.join (dir, 'repository') }], credentials: [],
        users: [{ id: 'admin', passwordHash: await argon2.hash ('admin-password'), enabled: true, admin: true, access: {} }] }));
    await fs.writeFile (path.join (dir, 'borg'), '#!/bin/sh\n[ "$1" = --version ] && echo "borg 1.4.5"\n', { mode: 0o755 });
    const child = spawn (process.execPath, [path.resolve (__dirname, '../dist/server.js')], { cwd: dir, env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after (async () => { child.kill (); if (child.exitCode === null) await once (child, 'exit'); });
    let output = '', errors = '';
    child.stderr.on ('data', chunk => { errors += chunk; });
    const port = await new Promise ((resolve, reject) => {
        child.on ('error', reject);
        child.on ('exit', code => reject (Error (`server exited ${code}: ${errors}`)));
        child.stdout.on ('data', chunk => {
            output += chunk;
            const match = output.match (/http server listening on port (\d+)/);
            if (match) resolve (Number (match[1]));
        });
    });
    const base = 'http://127.0.0.1:' + port;

    // The shell and everything its import map and stylesheets name, without signing in.
    const shell = await (await fetch (base + '/')).text ();
    const imports = JSON.parse (/<script type="importmap">([\s\S]*?)<\/script>/.exec (shell)[1]).imports;
    const files = [...Object.values (imports), ...[...shell.matchAll (/(?:href|src)="([^"]+\.(?:css|js))"/g)].map (match => match[1])];
    for (const file of files) {
        const response = await fetch (base + '/' + file.replace (/^\.\//, ''));
        assert.equal (response.status, 200, file);
        assert.match (response.headers.get ('content-type'), file.endsWith ('.css') ? /text\/css/ : /javascript/, file);
    }

    // The compiled UI, talking to the real server with the session cookie it receives.
    let cookie = '';
    const streams = [];
    const page = await webDom (t, 'http://localhost/', async (url, options) => {
        const response = await fetch (base + url, { ...options, headers: { ...options.headers, Cookie: cookie } });
        const set = response.headers.get ('set-cookie');
        if (set) cookie = set.split (';')[0];
        return response;
    });
    page.window.EventSource = realEventSource (base, () => cookie, streams);
    t.after (() => { for (const stream of streams) stream.close (); });
    const { document, window } = page;
    const { App } = await import ('../public/app/app.js');
    await page.mount (App, { host: 'backup01' });
    await until (() => document.querySelector ('.signin form'), 'the sign-in view');
    const form = document.querySelector ('.signin form');
    form.elements.namedItem ('user').value = 'admin';
    form.elements.namedItem ('password').value = 'admin-password';
    form.dispatchEvent (new window.Event ('submit', { cancelable: true }));
    await until (() => document.querySelector ('.status'), 'the overview');
    assert.match (cookie, /^borg_session=/);
    assert.deepEqual (texts (document, '.bar nav a'), ['Overview', 'Restore', 'Sources', 'Repositories', 'Jobs', 'Access']);
    assert.deepEqual (texts (document, '.status .src b'), ['Web']);
    const destination = [...document.querySelector ('.status tbody tr:nth-child(2)').cells].map (cell => cell.textContent);
    assert.equal (destination[0], 'Local array' + path.join (dir, 'repository'));
    assert.equal (destination[3], 'Manual only');
    assert.match (document.querySelector ('.head .sub').textContent, /^1 destination on 1 source\./);

    // Save a source; its change event arrives on the real stream without a conflict.
    window.location.hash = '#/sources/web';
    await until (() => document.querySelector ('.editor'), 'the source editor');
    const name = [...document.querySelectorAll ('label.f')].find (label => label.querySelector ('span').textContent === 'Name').querySelector ('input');
    name.value = 'Web server';
    name.dispatchEvent (new window.Event ('input', { bubbles: true }));
    await settle ();
    button (document, 'Save source').click ();
    await until (() => document.querySelector ('.head .hint')?.textContent === 'Saved', 'the saved source');
    const config = await (await fetch (base + '/api/admin/config', { headers: { Cookie: cookie } })).json ();
    assert.equal (config.sources[0].name, 'Web server');
    // The change event reloads the configuration once more.
    await until (() => page.requests.filter (request => request.url === '/api/admin/config').length >= 2, 'the configuration event');
    await settle ();
    assert.equal (document.querySelector ('.notice'), null);

    // Jobs and the audit log come from the real database.
    window.location.hash = '#/jobs';
    await until (() => document.querySelector ('.filters'), 'the jobs view');
    assert.equal (document.querySelector ('.empty').textContent, 'No jobs yet.');
    window.location.hash = '#/access';
    await until (() => document.querySelectorAll ('.audit tbody tr').length >= 2, 'the audit log');
    assert.deepEqual ([...document.querySelectorAll ('.audit tbody tr')].map (row => row.cells[2].textContent).slice (0, 2), ['Saved source', 'Signed in']);

    // The settings panel saves with the real revision; the metrics token it sets opens /metrics.
    const settings = [...document.querySelectorAll ('section.panel')].find (section => section.querySelector ('.ph')?.textContent === 'Notifications');
    const type = async (label, value) => {
        const field = settings.querySelector ('[aria-label="' + label + '"]');
        field.value = value;
        field.dispatchEvent (new window.Event ('input', { bubbles: true }));
        await settle ();
    };
    await type ('Stale after so many hours', '48');
    button (settings, 'Serve Prometheus metrics at /metrics').click ();
    await settle ();
    await type ('Metrics token', 'e2e-metrics-token-0123456789');
    button (settings, 'Save settings').click ();
    await until (() => settings.querySelector ('[aria-live]')?.textContent === 'Saved', 'the saved settings');
    const metrics = await fetch (base + '/metrics', { headers: { Authorization: 'Bearer e2e-metrics-token-0123456789' } });
    assert.equal (metrics.status, 200);
    assert.match (await metrics.text (), /^borg_webgui_jobs_running 0$/m);
    assert.equal ((await (await fetch (base + '/api/admin/config', { headers: { Cookie: cookie } })).json ()).settings.notifications.staleHours, 48);
    // Without a channel, the test message is refused with the reason.
    button (settings, 'Send test notification').click ();
    await until (() => settings.querySelector ('[role=alert]'), 'the refused test message');
    assert.equal (settings.querySelector ('[role=alert]').textContent, 'Not sent: No email recipient or webhook is configured');

    // Repositories show the health fields of the real overview.
    window.location.hash = '#/repositories';
    await until (() => document.querySelector ('.dests tbody tr .nm'), 'the repositories');
    const repository = [...document.querySelector ('.dests tbody tr').cells].map (cell => cell.textContent);
    assert.deepEqual ([repository[0], repository[4], repository[6]], ['Local arraylocal', 'Unknown', 'Never']);

    // Sign out ends the session on the server.
    document.querySelector ('.user > button').click ();
    await settle ();
    button (document, 'Sign out').click ();
    await until (() => document.querySelector ('.signin form'), 'the sign-in view after signing out');
    await until (async () => (await fetch (base + '/api/session', { headers: { Cookie: cookie, 'X-Requested-With': 'borg-webgui' } })).status === 401, 'the session to end');
});
