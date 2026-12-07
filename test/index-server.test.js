// Server integration of the SQLite restore index (VALIDATE_SQLITE_FOR_INDEX.md §4.7, phase V5): the reader
// switch behind the browse API, the opaque cursor, admin-only ?index=, configuration, and shadow mode in the
// index stage (with a fake Borg; test/index-server-real.test.js uses Borg itself).
process.env.TZ = 'UTC';
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const express = require ('express');
const argon2 = require ('argon2');
const { treeJs, writeLines } = require ('./index-helpers');
const { ManagementStore } = require ('../dist/management-store');
const { StateStore } = require ('../dist/state-store');
const { BackupService } = require ('../dist/backup-runtime');
const { createBackupExecutor } = require ('../dist/backup-engine');
const { AccessControl } = require ('../dist/access-control');
const { RestoreTrees, indexRevision } = require ('../dist/trees');
const { destinationPlans, destinationPlan, indexFormatsOf, servedIndexOf } = require ('../dist/destinations');
const { recordIndexRepository, indexMatchesRepository, sqliteFile, treeFile } = require ('../dist/backup-index');
const { managementSchema } = require ('../dist/management-schema');
const { managementRouter } = require ('../dist/management-api');
const { browseRoutes, BrowseTiming } = require ('../dist/http/browse');
const { metricsRoutes } = require ('../dist/metrics');
const { Maintenance } = require ('../dist/maintenance');
const { SqliteBuilder } = require ('../dist/index/sqlite-builder');
const { BotReader } = require ('../dist/index/bot-reader');
const { SqliteReader } = require ('../dist/index/sqlite-reader');
const { compareReaders } = require ('../dist/index/compare');

const password = 'index-server-password';
const names = ['2024-01-01-120000', '2024-01-02-120000', '2024-01-03-120000', '2024-01-04-120000'];
const iso = day => `2024-01-0${day}T12:00:00.000000`;

/** Archive `k` (1-based): a directory of 450 files (each missing from every third archive, some resized), nested and top-level entries. */
function listing (k) {
    const lines = [{ type: 'd', path: 'wide' }];
    for (let i = 0; i < 450; i++) {
        if (i % 3 === k % 3) continue;
        lines.push ({ type: '-', path: 'wide/f' + String (i).padStart (3, '0'), size: i % 7 === 0 ? i + k : i, isomtime: iso (i % 7 === 0 ? k : 1) });
    }
    lines.push ({ type: 'd', path: 'dir' }, { type: '-', path: 'dir/file', size: 5, isomtime: iso (1) }, { type: 'd', path: 'dir/sub' },
        { type: '-', path: 'dir/sub/deep', size: k, isomtime: iso (k) }, { type: 'l', path: 'dir/link', linktarget: '../top' });
    if (k === 2) lines.push ({ type: 'd', path: 'only2' }, { type: '-', path: 'only2/x', size: 1, isomtime: iso (2) });
    lines.push ({ type: '-', path: 'top', size: 10 * k, isomtime: iso (k) });
    return lines;
}

async function sandbox (t, prefix) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), prefix));
    const cwd = process.cwd (), env = { ...process.env };
    process.chdir (dir);
    const cleanups = [];
    t.after (async () => {
        for (const cleanup of cleanups.reverse ()) await cleanup ();
        process.chdir (cwd); process.env = env;
        await fs.rm (dir, { recursive: true, force: true });
    });
    return { dir, cleanups };
}

/** A server with one destination whose bOt (tree.js -i) and SQLite indexes hold the same three archives. */
async function browseFixture (t) {
    const { dir, cleanups } = await sandbox (t, 'index-server-');
    const hash = await argon2.hash (password);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update (draft => {
        draft.repositories.push ({ id: 'repo', name: 'Repository', location: '/repo/web' });
        draft.sources.push ({ id: 'web', name: 'Web', origin: { type: 'local' }, paths: ['/srv'],
            destinations: [{ id: 'web-local', name: 'Local', repository: 'repo', indexFormats: ['bot', 'sqlite'] }] });
        draft.users.push ({ id: 'admin', admin: true, passwordHash: hash }, { id: 'reader', passwordHash: hash, access: { web: 'browse' } });
        draft.settings.metrics.enabled = true;
    });
    await fs.mkdir ('data/managed', { recursive: true });
    const plan = () => destinationPlan (store.snapshot (), 'web-local');
    const builder = SqliteBuilder.open (sqliteFile (plan ()), { schema: 'v2' });
    cleanups.push (() => builder.close ());
    for (let k = 1; k <= 3; k++) {
        writeLines (names[k - 1] + '.json', listing (k));
        treeJs (dir, '-c', '-i', treeFile (plan ()), '+' + names[k - 1] + '.json');
        await builder.addArchive ({ name: names[k - 1] }, { kind: 'file', path: path.join (dir, names[k - 1] + '.json') });
    }
    await recordIndexRepository (plan ());
    await recordIndexRepository (plan (), sqliteFile (plan ()));
    const trees = new RestoreTrees (() => destinationPlans (store.snapshot ()), { maxCacheEntries: () => 10 });
    await trees.open ();
    cleanups.push (() => trees.close ());
    const state = await StateStore.open (path.join (dir, 'var'));
    const service = new BackupService (store, state, async () => 0);
    const access = new AccessControl (store, state);
    const timing = new BrowseTiming ();
    const app = express ();
    app.use (express.json ());
    app.use (metricsRoutes ({ access, config: () => ({ stale_hours: 36, low_disk_percent: 10 }), maintenance: new Maintenance (store, state, service, { config: () => ({ low_disk_percent: 10, maintenance_time: '05:00' }) }), state, store, browse: timing }));
    app.use ('/api', access.authenticate);
    app.use ('/api/admin', managementRouter ({ store, service, access, state, onChanged: () => trees.sync () }));
    app.use ('/api', browseRoutes ({ access, trees, timing }));
    app.use ((error, _req, res, _next) => { res.status (error.name === 'ZodError' ? 400 : error.status ?? 500).json ({ error: error.message }); });
    const server = app.listen (0);
    await new Promise (resolve => { server.once ('listening', resolve); });
    cleanups.push (async () => { await service.stop (); state.close (); server.closeAllConnections (); await new Promise (resolve => { server.close (resolve); }); });
    const url = 'http://127.0.0.1:' + server.address ().port;
    const call = async (user, route, options = {}) => {
        const response = await fetch (url + route, { ...options, headers: { Authorization: 'Basic ' + Buffer.from (user + ':' + password).toString ('base64'),
            'Content-Type': 'application/json', 'X-Requested-With': 'borg-webgui' } });
        const text = await response.text ();
        const json = text && response.headers.get ('content-type')?.startsWith ('application/json');
        return { status: response.status, revision: response.headers.get ('x-index-revision'), body: json ? JSON.parse (text) : null, text };
    };
    return { call, store, state, trees, builder, plan, dir };
}

/** Every page of a directory in one archive through the API; asserts the cursor shape of each page. */
async function pages (call, user, query, cursorPattern) {
    const children = {};
    let cursor = null, count = 0;
    do {
        const response = await call (user, '/api/data/web-local/wide?' + query + (cursor === null ? '' : '&cursor=' + cursor));
        assert.equal (response.status, 200, response.text);
        for (const [key, value] of Object.entries (response.body.c)) {
            assert.equal (children[key], undefined, 'listed twice: ' + key);
            children[key] = value;
        }
        cursor = response.body.next;
        if (cursor !== null) {
            assert.equal (typeof cursor, 'string');
            assert.match (cursor, cursorPattern);
        }
        count++;
    } while (cursor !== null);
    return { children, count };
}

test ('both readers answer the browse API identically; cursors are opaque strings; only administrators choose the reader', { timeout: 30000 }, async t => {
    const { call, store, trees, builder } = await browseFixture (t);
    const logged = [];
    t.mock.method (console, 'log', line => { logged.push (String (line)); });
    const bot = await call ('admin', '/api/archives/web-local');
    const sqlite = await call ('admin', '/api/archives/web-local?index=sqlite');
    assert.deepEqual (bot.body, [null, ...names.slice (0, 3)]);
    assert.deepEqual (sqlite.body, bot.body);
    // The served reader is bOt with its unchanged revision; SQLite's revision differs, so cursors never cross.
    assert.equal (bot.revision, indexRevision (bot.body));
    assert.match (sqlite.revision, /^[0-9a-f]{16}$/);
    assert.notEqual (sqlite.revision, bot.revision);
    assert.equal ((await call ('admin', '/api/archives/web-local?index=bot')).revision, bot.revision);

    // Files first: the same JSON from both readers, for every kind of directory.
    for (const directory of ['', 'wide', 'dir', 'dir/sub/', 'only2', 'missing']) {
        const a = await call ('admin', '/api/data/web-local/' + directory + '?revision=' + bot.revision);
        const b = await call ('admin', '/api/data/web-local/' + directory + '?index=sqlite&revision=' + sqlite.revision);
        assert.equal (a.status, b.status, directory);
        assert.equal (a.text, b.text, directory);
        assert.deepEqual ([a.revision, b.revision], [bot.revision, sqlite.revision]);
    }
    assert.equal ((await call ('admin', '/api/data/web-local/missing')).status, 404);

    // One backup: the same set of children after following every cursor (> 200 children: several pages).
    for (let archive = 1; archive <= 3; archive++) {
        const a = await pages (call, 'admin', 'archive=' + archive + '&revision=' + bot.revision, /^\d+$/);
        const b = await pages (call, 'admin', 'archive=' + archive + '&index=sqlite&revision=' + sqlite.revision, /^s[A-Za-z0-9_-]+$/);
        assert.equal (Object.keys (a.children).length, 300);
        assert.ok (a.count >= 2 && b.count >= 2);
        assert.deepEqual (Object.fromEntries (Object.entries (b.children).sort ()), Object.fromEntries (Object.entries (a.children).sort ()));
    }
    // "0" is every reader's first page; a cursor of the other reader is refused, as is any other junk.
    const first = await call ('admin', '/api/data/web-local/wide?archive=1&index=sqlite');
    assert.equal ((await call ('admin', '/api/data/web-local/wide?archive=1&index=sqlite&cursor=0')).text, first.text);
    const botFirst = await call ('admin', '/api/data/web-local/wide?archive=1');
    assert.equal (typeof botFirst.body.next, 'string');
    assert.equal ((await call ('admin', '/api/data/web-local/wide?archive=1&index=sqlite&cursor=' + botFirst.body.next)).status, 400);
    assert.equal ((await call ('admin', '/api/data/web-local/wide?archive=1&cursor=' + first.body.next)).status, 400);
    for (const cursor of ['-1', '1.2', 's', 'x'.repeat (513), 'a%20b']) assert.equal ((await call ('admin', '/api/data/web-local/wide?archive=1&cursor=' + cursor)).status, 400, cursor);
    assert.equal ((await call ('admin', '/api/data/web-local/wide?archive=1&index=other')).status, 400);
    // Revisions belong to one reader.
    assert.equal ((await call ('admin', '/api/data/web-local/wide?archive=1&index=sqlite&revision=' + bot.revision)).status, 409);
    assert.equal ((await call ('admin', '/api/data/web-local/wide?archive=1&revision=' + sqlite.revision)).status, 409);

    // Choosing a reader is for administrators; everybody gets the served one.
    assert.equal ((await call ('reader', '/api/data/web-local/wide?archive=1')).text, botFirst.text);
    for (const route of ['/api/archives/web-local?index=sqlite', '/api/data/web-local/?index=sqlite', '/api/data/web-local/?index=bot']) {
        assert.equal ((await call ('reader', route)).status, 403, route);
    }

    // Each browse request logs its reader and duration; /metrics counts them per reader and view.
    assert.ok (logged.some (line => /^\* api\/data web-local wide sqlite \d+\.\d ms$/.test (line)), logged.slice (0, 5).join ('\n'));
    assert.ok (logged.some (line => /^\* api\/data web-local wide bot \d+\.\d ms$/.test (line)));
    const metrics = (await call ('admin', '/metrics')).text;
    assert.match (metrics, /^# TYPE borg_webgui_browse_requests_total counter$/m);
    assert.match (metrics, /^borg_webgui_browse_requests_total\{index="sqlite",view="backup"\} \d+$/m);
    assert.match (metrics, /^borg_webgui_browse_requests_total\{index="bot",view="files"\} \d+$/m);
    assert.match (metrics, /^borg_webgui_browse_max_seconds\{index="sqlite",view="files"\} [\d.e-]+$/m);

    // An SQLite change shows at once, with a new revision: archive numbers of the old one are refused.
    await builder.removeArchive (names[0]);
    const changed = await call ('admin', '/api/archives/web-local?index=sqlite');
    assert.deepEqual (changed.body, [null, names[1], names[2]]);
    assert.notEqual (changed.revision, sqlite.revision);
    assert.equal ((await call ('admin', '/api/data/web-local/wide?archive=1&index=sqlite&revision=' + sqlite.revision)).status, 409);
    assert.equal ((await call ('admin', '/api/data/web-local/wide?archive=1&index=sqlite&revision=' + changed.revision)).status, 200);

    // Serving SQLite is a destination setting (validated, audited like other changes); requests without ?index= follow it.
    const source = () => store.snapshot ().sources.find (item => item.id === 'web');
    const save = (destination) => call ('admin', '/api/admin/sources/web', { method: 'PUT',
        body: JSON.stringify ({ revision: source ().revision, source: { ...source (), revision: undefined, destinations: [{ ...source ().destinations[0], ...destination }] } }) });
    const refused = await save ({ indexFormats: ['bot'], servedIndex: 'sqlite' });
    assert.equal (refused.status, 400, refused.text);
    assert.match (refused.text, /can only serve the SQLite index/);
    const before = source ().revision;
    assert.equal ((await save ({ servedIndex: 'sqlite' })).status, 200);
    assert.equal (source ().revision, before + 1);
    assert.equal (servedIndexOf (destinationPlan (store.snapshot (), 'web-local')), 'sqlite');
    const served = await call ('reader', '/api/archives/web-local');
    assert.deepEqual ([served.body, served.revision], [changed.body, changed.revision]);
    const servedPage = await call ('reader', '/api/data/web-local/wide?archive=1&revision=' + changed.revision);
    assert.match (servedPage.body.next, /^s/);
    assert.equal (trees.get ('web-local').served.format, 'sqlite');
    // Without SQLite in indexFormats, its reader is closed: ?index=sqlite is not available and bOt is served again.
    assert.equal ((await save ({ indexFormats: ['bot'], servedIndex: 'bot' })).status, 200);
    assert.equal (trees.get ('web-local').sqlite, undefined);
    assert.equal ((await call ('admin', '/api/data/web-local/?index=sqlite')).status, 404);
    assert.equal ((await call ('admin', '/api/archives/web-local?index=sqlite')).status, 404);
    assert.equal ((await call ('reader', '/api/archives/web-local')).revision, bot.revision);
});

test ('indexFormats and servedIndex are validated; without them nothing changes', () => {
    const document = destination => ({ version: 2, repositories: [{ id: 'repo', name: 'Repository', location: '/repo' }],
        sources: [{ id: 'src', name: 'Source', origin: { type: 'local' }, paths: ['/srv'], destinations: [{ id: 'dest', name: 'Destination', repository: 'repo', ...destination }] }] });
    const plain = managementSchema.parse (document ({}));
    assert.equal ('indexFormats' in plain.sources[0].destinations[0], false);
    assert.equal ('servedIndex' in plain.sources[0].destinations[0], false);
    const plan = destinationPlan (plain, 'dest');
    assert.equal ('indexFormats' in plan, false);
    assert.deepEqual ([indexFormatsOf (plan), servedIndexOf (plan)], [['bot'], 'bot']);
    const shadow = destinationPlan (managementSchema.parse (document ({ indexFormats: ['bot', 'sqlite'], servedIndex: 'sqlite' })), 'dest');
    assert.deepEqual ([shadow.indexFormats, shadow.servedIndex], [['bot', 'sqlite'], 'sqlite']);
    assert.deepEqual (indexFormatsOf (destinationPlan (managementSchema.parse (document ({ indexFormats: ['sqlite', 'bot'] })), 'dest')), ['sqlite', 'bot']);
    const problems = destination => {
        const result = managementSchema.safeParse (document (destination));
        return result.success ? [] : result.error.issues.map (issue => issue.message);
    };
    assert.match (problems ({ servedIndex: 'sqlite' }).join (), /dest can only serve the SQLite index when its indexFormats contain "sqlite"/);
    assert.match (problems ({ indexFormats: ['bot'], servedIndex: 'sqlite' }).join (), /can only serve the SQLite index/);
    for (const indexFormats of [['sqlite'], ['bot', 'bot'], [], ['bot', 'sqlite', 'sqlite'], ['bot', 'tree'], 'bot', null]) {
        assert.ok (problems ({ indexFormats }).length > 0, JSON.stringify (indexFormats));
    }
    assert.ok (problems ({ servedIndex: 'tree' }).length > 0);
    assert.deepEqual (problems ({ indexFormats: ['bot'], servedIndex: 'bot' }), []);
});

/** Borg for the index stage: archives from archives.json, listings from listings/NAME.jsonl. */
const fakeBorg = `#!/usr/bin/env node
const fs = require('node:fs');
const root = process.env.TEST_INDEX_ROOT;
const args = process.argv.slice(2);
fs.appendFileSync(root + '/commands.jsonl', JSON.stringify(args) + '\\n');
if (args[0] === 'list' && args.includes('--json-lines')) process.stdout.write(fs.readFileSync(root + '/listings/' + args.at(-1).split('::')[1] + '.jsonl'));
else if (args[0] === 'list') console.log(JSON.stringify({ archives: JSON.parse(fs.readFileSync(root + '/archives.json', 'utf8')).map(name => ({ name })) }));
else { console.log('Borg ' + args[0]); process.exitCode = 2; }
`;

/** A store with external destinations (index jobs only), a fake Borg, the backup service and restore trees. */
async function engineFixture (t) {
    const { dir, cleanups } = await sandbox (t, 'index-shadow-');
    await fs.mkdir ('bin'); await fs.mkdir ('listings');
    await fs.writeFile ('bin/borg', fakeBorg, { mode: 0o755 });
    process.env.PATH = path.join (dir, 'bin') + path.delimiter + process.env.PATH;
    process.env.TEST_INDEX_ROOT = dir;
    for (let k = 1; k <= 4; k++) writeLines ('listings/ext-' + names[k - 1] + '.jsonl', listing (k));
    writeLines ('listings/plain-' + names[0] + '.jsonl', listing (1));
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await store.update (draft => {
        draft.repositories.push ({ id: 'repo', name: 'Repository', location: path.join (dir, 'repo') }, { id: 'other', name: 'Other', location: path.join (dir, 'other') });
        draft.sources.push ({ id: 'ext', name: 'External', origin: { type: 'external' }, destinations: [
            { id: 'ext', name: 'Shadowed', repository: 'repo', indexFormats: ['bot', 'sqlite'] }] },
        { id: 'plain', name: 'Plain', origin: { type: 'external' }, destinations: [{ id: 'plain', name: 'Plain', repository: 'other' }] });
    });
    const state = await StateStore.open (path.join (dir, 'var'));
    const trees = new RestoreTrees (() => destinationPlans (store.snapshot ()));
    await trees.open ();
    const service = new BackupService (store, state, createBackupExecutor (() => trees.sync ()));
    cleanups.push (async () => { await service.stop (); state.close (); await trees.close (); });
    const archives = async (...list) => { await fs.writeFile ('archives.json', JSON.stringify (list)); };
    const run = async id => {
        const view = service.enqueue (id);
        await service.idle ();
        const job = state.job (view.id);
        return { job, log: await fs.readFile (path.join (dir, 'log/backups', job.id + '.log'), 'utf8') };
    };
    const compare = async id => {
        const plan = destinationPlan (store.snapshot (), id);
        const bot = await BotReader.open (treeFile (plan));
        const sqlite = SqliteReader.open (sqliteFile (plan));
        try {
            assert.deepEqual (sqlite.archives (), bot.archives ());
            const result = await compareReaders (bot, sqlite, { full: true, histories: Infinity });
            assert.deepEqual (result.differences, []);
            assert.ok (result.directories > 3);
            return bot.archives ();
        } finally { await bot.close (); await sqlite.close (); }
    };
    return { dir, store, state, trees, archives, run, compare };
}
const stagesOf = job => job.stages.map (stage => [stage.name, stage.exitCode]);

test ('shadow mode: bOt first, then the SQLite index is converted, synced, and agrees with bOt; plain destinations are unchanged', { timeout: 60000 }, async t => {
    const { store, trees, archives, run, compare } = await engineFixture (t);
    // Without indexFormats: tree.js as before, no SQLite file, no cost record.
    await archives ('plain-' + names[0]);
    const plain = await run ('plain');
    assert.equal (plain.job.state, 'done', plain.log);
    assert.deepEqual (stagesOf (plain.job), [['index', 0]]);
    assert.equal (plain.job.details.index, undefined);
    await assert.rejects (fs.access (sqliteFile (destinationPlan (store.snapshot (), 'plain'))));
    assert.equal (trees.get ('plain').sqlite, undefined);

    // First run: the SQLite index does not exist yet and is converted from the fresh bOt file.
    await archives ('ext-' + names[0], 'ext-' + names[1]);
    const first = await run ('ext');
    assert.equal (first.job.state, 'done', first.log);
    assert.deepEqual (stagesOf (first.job), [['index', 0], ['index-sqlite', 0]]);
    const { bot, sqlite } = first.job.details.index;
    assert.ok (Number.isInteger (bot.ms) && bot.ms >= 0);
    assert.ok (bot.writeBytes === null || bot.writeBytes >= 0);
    assert.equal (bot.fileSize, (await fs.stat (treeFile (destinationPlan (store.snapshot (), 'ext')))).size);
    assert.equal (sqlite.converted, true);
    assert.ok (sqlite.fileSize > 0);
    assert.equal (sqlite.error, undefined);
    assert.match (first.log, /Convert restore index to SQLite exit code: 0/);
    assert.deepEqual (await compare ('ext'), [null, names[0], names[1]]);
    const plan = destinationPlan (store.snapshot (), 'ext');
    assert.equal (await indexMatchesRepository (plan, sqliteFile (plan)), true);
    // The server opened it (onIndexed).
    assert.deepEqual (trees.get ('ext').reader ('sqlite').archives (), [null, names[0], names[1]]);

    // Next run: the same archive table as bOt before tree.js, so the SQLite index follows incrementally.
    await archives ('ext-' + names[1], 'ext-' + names[2], 'ext-' + names[3]);
    const second = await run ('ext');
    assert.equal (second.job.state, 'done', second.log);
    assert.deepEqual (stagesOf (second.job), [['index', 0], ['index-sqlite', 0]]);
    assert.deepEqual ([second.job.details.index.sqlite.added, second.job.details.index.sqlite.removed, second.job.details.index.sqlite.converted], [2, 1, undefined]);
    assert.match (second.log, /SQLite index exit code: 0/);
    assert.deepEqual (await compare ('ext'), [null, names[1], names[2], names[3]]);
    assert.deepEqual (trees.get ('ext').reader ('sqlite').archives (), [null, names[1], names[2], names[3]]);

    // Out of step (here: an SQLite index that lost an archive): rebuilt from bOt instead of synced.
    const builder = SqliteBuilder.open (sqliteFile (plan));
    await builder.removeArchive (names[3]);
    await builder.close ();
    const third = await run ('ext');
    assert.equal (third.job.details.index.sqlite.converted, true);
    assert.deepEqual (await compare ('ext'), [null, names[1], names[2], names[3]]);
    // The server reopened the rebuilt file.
    assert.deepEqual (trees.get ('ext').reader ('sqlite').archives (), [null, names[1], names[2], names[3]]);
});

test ('shadow mode: an SQLite failure is a warning stage with recorded costs; the run succeeds and bOt is current', { timeout: 60000 }, async t => {
    const { store, trees, archives, run } = await engineFixture (t);
    const plan = destinationPlan (store.snapshot (), 'ext');
    // Something in the way of the SQLite file.
    await fs.mkdir (sqliteFile (plan), { recursive: true });
    await archives ('ext-' + names[0], 'ext-' + names[1]);
    const failed = await run ('ext');
    assert.equal (failed.job.state, 'done', failed.log);
    assert.equal (failed.job.exitCode, 0);
    assert.equal (failed.job.message, 'Restore index refreshed');
    assert.deepEqual (stagesOf (failed.job), [['index', 0], ['index-sqlite', 1]]);
    assert.match (failed.log, /Warning: the SQLite restore index \(shadow mode\) was not updated: /);
    const { bot, sqlite } = failed.job.details.index;
    assert.ok (bot.fileSize > 0);
    assert.equal (bot.error, undefined);
    assert.match (sqlite.error, /directory/i);
    assert.equal (sqlite.fileSize, null);
    assert.equal (await indexMatchesRepository (plan, sqliteFile (plan)), false);
    // bOt is current and served.
    assert.deepEqual (trees.get ('ext').archives, [null, names[0], names[1]]);
    assert.equal (trees.get ('ext').sqlite, undefined);
    // The next run recovers by converting bOt again.
    await fs.rm (sqliteFile (plan), { recursive: true });
    const recovered = await run ('ext');
    assert.deepEqual (stagesOf (recovered.job), [['index', 0], ['index-sqlite', 0]]);
    assert.equal (recovered.job.details.index.sqlite.converted, true);
    assert.deepEqual (trees.get ('ext').reader ('sqlite').archives (), [null, names[0], names[1]]);
});
