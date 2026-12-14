const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { spawnSync } = require ('node:child_process');
const { parseConfigValue, convertLegacyConfig, initializeJsonSettings, requireJsonSettings } = require ('../dist/config/config');
const { BORG_TERMINATION_GRACE_MS } = require ('../dist/backup/backup-process');

async function inTemporaryDirectory (t) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-config-'));
    const previous = process.cwd (); process.chdir (dir);
    t.after (async () => { process.chdir (previous); await fs.rm (dir, { recursive: true, force: true }); });
    return dir;
}
const hash = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g';
const legacyConfig = hooks => `{
    httpPort: 9000,
    borg_repo: '/backup/borg',
    borg_backup_log: 'data/borg.log',
    data: [ { file: 'data/borg-backup-data-tree.bin', restore: '/restore', borg_args: ['--sparse'], enable: true } ],
    auth: { admin: { pwd: '${hash}' }, reader: { pwd: '${hash}' } },
    max_status_entries: 20,${hooks ? '\n    hook_poststartup (app, server) { console.log (server); },' : ''}
}`;

test ('server.json settings have defaults and the example is valid', async () => {
    const result = parseConfigValue ({});
    assert.equal (result.max_cache_entries, 5000);
    assert.deepEqual ([result.httpHost, result.trustProxy, result.hsts_max_age], ['127.0.0.1', 'loopback', 31536000]);
    assert.deepEqual ([result.max_restore_jobs, result.restore_timeout_ms, result.max_job_log_bytes], [100, 72 * 3600000, 256 * 1024 * 1024]);
    assert.equal (result.max_status_entries, 30);
    assert.equal (result.stale_hours, 36);
    assert.deepEqual ([result.maintenance_time, result.low_disk_percent, result.sendmail_path], ['05:00', 10, '/usr/sbin/sendmail']);
    assert.equal (result.client_config.max_restore_entries_trivial, 1000);
    assert.equal (parseConfigValue ({ httpPort: 0 }).httpPort, 0);
    assert.deepEqual ([result.download_max_bytes, parseConfigValue ({ download_max_bytes: 0 }).download_max_bytes], [undefined, 0]);
    const example = parseConfigValue (JSON.parse (await fs.readFile (require.resolve ('../etc/server.example.json'), 'utf8')));
    assert.equal (example.httpPort, 8080);
    assert.equal (example.stale_hours, 36);
});

test ('invalid settings are rejected at their untyped boundary', () => {
    for (const value of [null, [], { httpPort: '8080' }, { httpHost: '' }, { trustProxy: true }, { max_restore_jobs: 0 },
        { restore_timeout_ms: 2147483648 }, { restore_queue_timeout_ms: -1 }, { max_job_log_bytes: 0 }, { httpsPort: 65536 }, { max_cache_entries: -1 }, { max_status_entries: 1.5 },
        { stale_hours: 0 }, { client_config: [] }, { maintenance_time: '5:00' }, { maintenance_time: '24:00' }, { low_disk_percent: 101 }, { sendmail_path: 'sendmail' }, { download_max_bytes: -1 }]) {
        assert.throws (() => parseConfigValue (value));
    }
});

test ('config.js is never evaluated by the server: startup names the migration command', async t => {
    const dir = await inTemporaryDirectory (t);
    assert.throws (() => requireJsonSettings (), /server.json is missing\. Create it and the first administrator with: npm run setup -- admin/);
    await fs.writeFile ('config.js', legacyConfig (false));
    assert.throws (() => requireJsonSettings (), /config\.js is no longer read by the server\. Convert it once with: npm run setup -- migrate/);
    await assert.rejects (initializeJsonSettings (path.join (dir, 'etc')), /config\.js must be converted first: npm run setup -- migrate/);
    // The real server refuses to start, without touching config.js.
    const server = spawnSync (process.execPath, [path.resolve (__dirname, '../dist/server.js')], { cwd: dir, encoding: 'utf8', timeout: 20000 });
    assert.equal (server.status, 1);
    assert.match (server.stderr, /config\.js is no longer read by the server\. Convert it once with: npm run setup -- migrate/);
    await assert.rejects (fs.access (path.join (dir, 'etc/server.json')));
});

test ('converting config.js refuses hooks unless they are dropped and keeps hashes out of the settings', () => {
    assert.throws (() => convertLegacyConfig (legacyConfig (true), false), /config\.js contains hooks \(hook_poststartup\), which are no longer supported.*npm run setup -- migrate --drop-hooks/);
    assert.throws (() => convertLegacyConfig ('{ data: [], helper () {} }', true), /functions that are not hooks: helper/);
    assert.throws (() => convertLegacyConfig ('{ httpPort: "8080" }', false), /httpPort must be a nonnegative integer/);
    assert.throws (() => convertLegacyConfig ('invalid javascript (', false));
    const conversion = convertLegacyConfig (legacyConfig (true), true);
    assert.deepEqual (conversion.droppedHooks, ['hook_poststartup']);
    assert.deepEqual (Object.keys (conversion.users), ['admin', 'reader']);
    assert.equal (conversion.settings.auth, undefined);
    assert.equal (JSON.stringify (conversion.settings).includes ('argon2'), false);
    assert.equal (conversion.settings.httpPort, 9000);
    assert.equal (conversion.settings.data.length, 1);
});

test ('setup -- migrate converts config.js once: users, server.json and legacy trees as external sources', { timeout: 60000 }, async t => {
    const dir = await inTemporaryDirectory (t);
    await fs.writeFile ('config.js', legacyConfig (true));
    const setup = (...args) => spawnSync (process.execPath, [path.resolve (__dirname, '../dist/setup.js'), 'migrate', ...args], { cwd: dir, encoding: 'utf8', timeout: 30000 });
    const refused = setup ();
    assert.equal (refused.status, 1);
    assert.match (refused.stderr, /hooks \(hook_poststartup\).*--drop-hooks/);
    await assert.rejects (fs.access ('etc/server.json'));
    await assert.rejects (fs.access ('etc/management.json'));
    const migrated = setup ('--drop-hooks');
    assert.equal (migrated.status, 0, migrated.stderr);
    assert.match (migrated.stdout, /Left out hooks: hook_poststartup/);
    const settings = JSON.parse (await fs.readFile ('etc/server.json', 'utf8'));
    assert.deepEqual ([settings.httpPort, settings.max_status_entries, settings.data, settings.borg_repo, settings.borg_backup_log, settings.auth], [9000, 20, undefined, undefined, undefined, undefined]);
    assert.equal ((await fs.stat ('etc/server.json')).mode & 0o777, 0o600);
    const original = JSON.parse (await fs.readFile ('etc/server.v1.json', 'utf8'));
    assert.equal (original.data[0].file, 'data/borg-backup-data-tree.bin');
    const management = JSON.parse (await fs.readFile ('etc/management.json', 'utf8'));
    assert.equal (management.version, 2);
    assert.deepEqual (management.users.map (user => [user.id, user.admin, user.access]), [['admin', true, { '*': 'restore' }], ['reader', false, { '*': 'restore' }]]);
    const [source] = management.sources;
    assert.deepEqual ([source.id, source.origin.type, source.restore.directory, source.restore.extractArgs], ['borg-backup', 'external', '/restore', ['--sparse']]);
    assert.deepEqual (management.repositories.map (repository => [repository.id, repository.location]), [['borg-backup', '/backup/borg']]);
    // The migration is in the audit log; config.js itself stays for reference.
    const { StateStore } = require ('../dist/state/state-store');
    const state = await StateStore.open (path.join (dir, 'var'));
    try {
        const [entry] = state.auditEntries (undefined, 10);
        assert.deepEqual ([entry.user, entry.action, entry.detail.legacyTrees, entry.detail.legacyLogRemoved], ['system', 'config.migrate', ['borg-backup'], 'data/borg.log']);
    } finally { state.close (); }
    await fs.access ('config.js');
    // Running it again changes nothing.
    const again = setup ();
    assert.equal (again.status, 0, again.stderr);
    assert.deepEqual (JSON.parse (await fs.readFile ('etc/management.json', 'utf8')), management);
});

test ('setup -- migrate validates everything before writing, and a retry still imports the users of config.js', { timeout: 60000 }, async t => {
    const dir = await inTemporaryDirectory (t);
    const setup = () => spawnSync (process.execPath, [path.resolve (__dirname, '../dist/setup.js'), 'migrate'], { cwd: dir, encoding: 'utf8', timeout: 30000 });
    // A legacy tree with a forbidden extract argument fails the migration: nothing is written.
    await fs.writeFile ('config.js', legacyConfig (false).replace ("borg_args: ['--sparse']", "borg_args: ['--exclude-from', '/etc/shadow']"));
    const refused = setup ();
    assert.equal (refused.status, 1);
    assert.match (refused.stderr, /borg_args "--exclude-from" is not allowed/);
    await assert.rejects (fs.access ('etc/server.json'));
    await assert.rejects (fs.access ('etc/management.json'));
    await fs.writeFile ('config.js', legacyConfig (false));
    const fixed = setup ();
    assert.equal (fixed.status, 0, fixed.stderr);
    const users = async () => JSON.parse (await fs.readFile ('etc/management.json', 'utf8')).users.map (user => user.id);
    assert.deepEqual (await users (), ['admin', 'reader']);
    // An earlier attempt that stopped after writing server.json: the retry imports the users all the same.
    await fs.rm ('etc', { recursive: true });
    await fs.mkdir ('etc');
    await fs.writeFile ('etc/server.json', JSON.stringify ({ httpPort: 9000 }));
    const retried = setup ();
    assert.equal (retried.status, 0, retried.stderr);
    assert.deepEqual (await users (), ['admin', 'reader']);
});

test ('the systemd unit starts the built server and lets Borg release its locks on stop', async () => {
    const unit = await fs.readFile (path.resolve (__dirname, '../etc/borg-webgui.service'), 'utf8');
    const settings = {};
    for (const line of unit.split ('\n')) {
        const match = /^(\w+)=(.*)$/.exec (line);
        if (match) settings[match[1]] = match[2];
    }
    const [node, ...args] = settings.ExecStart.split (' ');
    assert.equal (node, 'node');
    assert.deepEqual (args, ['--enable-source-maps', 'dist/server.js']);
    await fs.access (path.resolve (__dirname, '..', args[1]));
    assert.equal (settings.Restart, 'on-failure');
    assert.equal (settings.StandardOutput, 'journal');
    assert.ok (settings.WorkingDirectory.startsWith ('/'));
    // The server, not systemd, stops Borg: with its grace period, inside the stop timeout.
    assert.equal (settings.KillMode, 'mixed');
    assert.ok (Number.parseInt (settings.TimeoutStopSec) * 1000 > BORG_TERMINATION_GRACE_MS);
    // Sources are read everywhere, restored modes and folders stay as they are.
    for (const key of ['ProtectHome', 'RestrictSUIDSGID', 'UMask', 'PrivateDevices', 'ProtectClock']) assert.equal (settings[key], undefined, key);
    assert.equal (settings.ProtectSystem, 'yes');
});
