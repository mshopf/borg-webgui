const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { scheduleSchema, managementSchema, sourceSchema, accessLevel, permits, publicCredential, publicUser } = require ('../dist/config/management-schema');
const { ManagementStore, expectRevision } = require ('../dist/config/management-store');
const { nextOccurrence, dueOccurrence } = require ('../dist/backup/backup-schedule');
const { BackupService } = require ('../dist/backup/backup-runtime');
const { StateStore } = require ('../dist/state/state-store');
const { effectiveExclusions } = require ('../dist/config/exclusion-templates');
const { scheduleSummary } = require ('../dist/config/destinations');
const { planOf, seed } = require ('./v2');
const hash = '$argon2id$test';
const definition = extra => ({ id: 'host-root', name: 'Root', mode: 'local', repository: '/backup/repo', sources: ['/'], ...extra });
const temporary = async t => { const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-managed-')); t.after (() => fs.rm (dir, { recursive: true, force: true })); return dir; };
const openState = async (t, dir) => { const state = await StateStore.open (path.join (dir, 'var')); t.after (() => state.close ()); return state; };

/** A valid document: one local source with one destination. */
const valid = () => ({ version: 2,
    sources: [{ id: 'files', name: 'Files', origin: { type: 'local' }, paths: ['/srv'], destinations: [{ id: 'files-local', name: 'Local', repository: 'local' }] }],
    repositories: [{ id: 'local', name: 'Local array', location: '/backup/files', credential: 'key' }],
    credentials: [{ id: 'key', name: 'Key' }],
    users: [{ id: 'admin', passwordHash: hash, admin: true }] });
const invalid = (change, message) => {
    const document = valid ();
    change (document);
    const result = managementSchema.safeParse (document);
    assert.equal (result.success, false, message.source);
    assert.match (result.error.issues.map (issue => issue.message).join ('; '), message);
};

test ('version 2 defaults are filled in and unsafe or inconsistent documents are rejected', () => {
    const document = managementSchema.parse (valid ());
    const [source] = document.sources;
    assert.deepEqual (source.exclude, { templates: ['linux', 'caches', 'trash', 'webgui'], patterns: [] });
    assert.deepEqual (source.restore, { directory: './restore', keepDays: 0, extractArgs: [] });
    assert.deepEqual (source.hooks, { before: null, after: null });
    assert.deepEqual (managementSchema.parse ({ ...valid (), sources: [{ ...valid ().sources[0], hooks: { after: { command: 'umount /mnt/snap' } } }] }).sources[0].hooks,
        { before: null, after: { command: 'umount /mnt/snap', timeoutMinutes: 10 } });
    const [destination] = source.destinations;
    assert.equal (destination.enabled, false);
    assert.deepEqual (destination.schedule.times, ['03:00']);
    assert.deepEqual (destination.retention, { enabled: true, daily: 14, weekly: 8, monthly: 24, yearly: 10 });
    assert.equal (destination.compression, 'lz4');
    assert.deepEqual (document.repositories[0].maintenance, { compact: 'never', checkEveryDays: 0, verifyData: false });
    assert.deepEqual (document.users[0].access, {});
    for (const [change, message] of [
        [doc => { doc.sources[0].id = '../x'; }, /Invalid string/],
        [doc => { doc.sources[0].paths = ['--foo']; }, /absolute path/],
        [doc => { doc.sources[0].paths = []; }, /needs at least one path/],
        [doc => { doc.sources[0].destinations[0].compression = ';touch pwned'; }, /Invalid option/],
        [doc => { doc.repositories[0].location = '-repo'; }, /Invalid repository location/],
        [doc => { doc.repositories[0].location = '/repo::archive'; }, /Invalid repository location/],
        [doc => { doc.sources[0].exclude = { patterns: ['foo\n+pp:bar'] }; }, /Control characters/],
        [doc => { doc.sources[0].destinations[0].schedule = { times: ['24:00'] }; }, /Invalid string/],
        [doc => { doc.sources[0].destinations[0].retention = { daily: 0, weekly: 0, monthly: 0, yearly: 0 }; }, /Keep at least one generation/],
        [doc => { doc.sources[0].hooks = { before: ['/bin/true'] }; }, /expected object/],
        [doc => { doc.sources[0].hooks = { before: { command: 'snap\nrm -rf /' } }; }, /Control characters/],
        [doc => { doc.sources[0].hooks = { after: { command: 'true', timeoutMinutes: 0 } }; }, /Too small/],
        [doc => { doc.sources[0].origin = { type: 'external' }; doc.sources[0].paths = []; doc.sources[0].hooks = { before: { command: 'true' } }; }, /External source files has no hooks/],
        [doc => { doc.sources.push ({ ...doc.sources[0], id: 'other', destinations: [] }); doc.sources.push ({ ...doc.sources[0], id: 'other', destinations: [] }); }, /Duplicate source ID: other/],
        [doc => { doc.sources.push ({ ...doc.sources[0], id: 'other' }); }, /Duplicate destination ID: files-local/],
        // A prune glob "files-*" would match the other destination's archives.
        [doc => { doc.sources[0].destinations[0].id = 'files'; doc.sources.push ({ ...doc.sources[0], id: 'other', destinations: [{ id: 'files-x', name: 'X', repository: 'local' }] }); }, /Archive prefixes must not overlap: files and files-x/],
        [doc => { doc.sources[0].destinations[0].repository = 'missing'; }, /Unknown repository missing/],
        [doc => { doc.repositories[0].credential = 'missing'; }, /Unknown credential missing in repository local/],
        [doc => { doc.sources[0].origin = { type: 'ssh-pull', host: 'h', user: 'root', credential: 'missing' }; }, /Unknown credential missing in source files/],
        [doc => { doc.sources[0].destinations.push ({ id: 'files-again', name: 'Again', repository: 'local' }); }, /Two destinations of source files use repository local/],
        // Another ID for the same location is the same repository.
        [doc => { doc.repositories.push ({ id: 'alias', name: 'Alias', location: '/backup/./files' }); doc.sources[0].destinations.push ({ id: 'files-again', name: 'Again', repository: 'alias' }); },
            /Two destinations of source files use repository alias \(\/backup\/files\)/],
        [doc => { doc.sources[0].restore = { extractArgs: ['--sparse', '--exclude-from', '/etc/shadow'] }; }, /Allowed extract arguments/],
        [doc => { doc.sources[0].origin = { type: 'external' }; }, /External source files has no paths/],
        [doc => { doc.sources[0].origin = { type: 'external' }; doc.sources[0].paths = []; doc.sources[0].destinations[0].retention = { daily: 1 }; }, /have no retention or compression/],
        [doc => { doc.sources[0].destinations[0].indexFile = 'data/other-data-tree.bin'; }, /must be named files-local-data-tree.bin/],
        [doc => { doc.users[0].access = { missing: 'browse' }; }, /Unknown source missing in access of user admin/],
        [doc => { doc.users[0].access = { files: 'everything' }; }, /Invalid option/]
    ]) invalid (change, message);
    // Allowed extract arguments, and an external source without retention.
    const external = valid ();
    external.sources[0] = { id: 'legacy', name: 'Legacy', origin: { type: 'external' }, restore: { extractArgs: ['--sparse', '--strip-components', '2', '--numeric-ids'] },
        destinations: [{ id: 'legacy', name: 'Legacy', repository: 'local', indexFile: 'data/legacy-data-tree.bin' }] };
    const parsed = managementSchema.parse (external);
    assert.equal (parsed.sources[0].destinations[0].retention, undefined);
    assert.equal (parsed.sources[0].destinations[0].compression, undefined);
});

test ('access levels are cumulative, per source with a "*" default, and administrators have every level', () => {
    const user = access => ({ id: 'u', revision: 1, passwordHash: hash, enabled: true, admin: false, access });
    const reader = user ({ '*': 'browse', files: 'restore', mail: 'none' });
    assert.equal (accessLevel (reader, 'files'), 'restore');
    assert.equal (accessLevel (reader, 'mail'), 'browse');
    assert.equal (accessLevel (reader, 'unknown'), 'browse');
    assert.equal (accessLevel (reader, undefined), 'browse');
    assert.equal (permits (reader, 'files', 'restore'), true);
    assert.equal (permits (reader, 'files', 'operate'), false);
    assert.equal (permits (reader, 'mail', 'restore'), false);
    // Source IDs that are also Object.prototype keys grant nothing by themselves.
    assert.equal (accessLevel (user ({}), 'constructor'), 'none');
    assert.equal (accessLevel ({ ...reader, enabled: false }, 'files'), 'none');
    assert.equal (permits ({ ...user ({}), admin: true }, 'anything', 'operate'), true);
    assert.equal ('passwordHash' in publicUser (reader), false);
    assert.deepEqual (publicCredential ({ id: 'k', name: 'K', revision: 1 }, true), { id: 'k', name: 'K', revision: 1, hasPassphrase: true });
});

test ('calendar schedules handle weekly/monthly selection and both DST transitions', () => {
    const weekly = scheduleSchema.parse ({ frequency: 'weekly', weekdays: [1], times: ['03:00'], timezone: 'Europe/Berlin' });
    assert.equal (nextOccurrence (weekly, new Date ('2026-10-30T00:00:00Z')).toISOString (), '2026-11-02T02:00:00.000Z');
    const monthly = scheduleSchema.parse ({ frequency: 'monthly', monthdays: [31], times: ['03:00'], timezone: 'UTC' });
    assert.equal (nextOccurrence (monthly, new Date ('2026-04-01T00:00:00Z')).toISOString (), '2026-05-31T03:00:00.000Z');
    const daily = scheduleSchema.parse ({ timezone: 'Europe/Berlin', times: ['02:30'] });
    assert.equal (nextOccurrence (daily, new Date ('2026-03-29T00:00:00Z')).toISOString (), '2026-03-30T00:30:00.000Z');
    assert.equal (dueOccurrence (daily, new Date ('2026-10-25T00:30:15Z')).toISOString (), '2026-10-25T00:30:00.000Z');
    assert.equal (dueOccurrence (daily, new Date ('2026-10-25T01:30:15Z')), null);
    assert.equal (scheduleSummary (daily), 'daily 02:30 (Europe/Berlin)');
    assert.equal (scheduleSummary (scheduleSchema.parse ({ frequency: 'weekly', weekdays: [4, 1], times: ['15:00', '03:00'], timezone: 'UTC' })), 'Mon, Thu 03:00, 15:00 (UTC)');
    assert.equal (scheduleSummary (monthly), 'monthly on 31 at 03:00 (UTC)');
});

test ('the store keeps revisions per object: unrelated edits never conflict, stale ones do', async t => {
    const dir = await temporary (t);
    const store = await ManagementStore.open (dir, { legacyUsers: { admin: { pwd: hash } } });
    assert.deepEqual (store.snapshot ().users.map (user => [user.id, user.revision, user.admin]), [['admin', 1, true]]);
    const changes = [];
    store.onChange (change => { changes.push (change); });
    // Two concurrent saves of different objects both succeed; the saves are serialized.
    await Promise.all ([seed (store, { backups: [definition ({})] }), store.update ((draft, secrets) => { draft.credentials.push ({ id: 'secret', name: 'Secret' }); secrets.set ('secret', 'hidden'); })]);
    const document = store.snapshot ();
    assert.deepEqual (document.sources.map (source => [source.id, source.revision]), [['host-root', 1]]);
    assert.deepEqual (document.credentials.map (credential => [credential.id, credential.revision]), [['secret', 1]]);
    assert.deepEqual (changes.flat ().map (change => change.collection + ':' + change.id + ':' + change.revision).sort (),
        ['credentials:secret:1', 'repositories:host-root:1', 'sources:host-root:1']);
    // Only the edited object gets a new revision.
    await store.update (draft => { draft.sources[0].name = 'Renamed'; });
    assert.equal (store.snapshot ().sources[0].revision, 2);
    assert.equal (store.snapshot ().repositories[0].revision, 1);
    // An unchanged save changes nothing.
    assert.deepEqual ((await store.update (() => {})).changes, []);
    // A stale revision conflicts; a missing object conflicts; creating an existing one conflicts.
    const sources = store.snapshot ().sources;
    assert.throws (() => expectRevision (sources, 'host-root', 1, 'Source'), error => error.status === 409 && /changed meanwhile/.test (error.message));
    assert.equal (expectRevision (sources, 'host-root', 2, 'Source').name, 'Renamed');
    assert.throws (() => expectRevision (sources, 'gone', 1, 'Source'), /no longer exists/);
    assert.throws (() => expectRevision (sources, 'host-root', null, 'Source'), /already exists/);
    // Passphrases live in etc/secrets, never in the document; a new passphrase is a change of its credential.
    assert.equal ((await fs.stat (store.filename)).mode & 0o777, 0o600);
    assert.equal ((await fs.stat (path.join (dir, 'secrets'))).mode & 0o777, 0o700);
    assert.equal ((await fs.stat (path.join (dir, 'secrets/credential-secret'))).mode & 0o777, 0o600);
    assert.equal (store.passphrase ('secret'), 'hidden');
    assert.equal ((await fs.readFile (store.filename, 'utf8')).includes ('hidden'), false);
    await store.update ((_draft, secrets) => { secrets.set ('secret', 'changed'); });
    assert.equal (store.snapshot ().credentials[0].revision, 2);
    assert.equal (store.passphrase ('secret'), 'changed');
    await store.update ((draft, secrets) => { draft.credentials = []; secrets.set ('secret', null); });
    assert.equal (store.hasPassphrase ('secret'), false);
    assert.deepEqual ((await fs.readdir (path.join (dir, 'secrets'))), []);
    // An invalid change and the last administrator are refused; nothing is saved.
    await assert.rejects (store.update (draft => { draft.sources[0].destinations[0].repository = 'missing'; }), /Unknown repository/);
    await assert.rejects (store.update (draft => { draft.users = []; }), /administrator/);
    const reopened = await ManagementStore.open (dir);
    assert.equal (reopened.snapshot ().sources[0].revision, 2);
    assert.equal (reopened.sourceOf ('host-root').id, 'host-root');
    assert.equal (reopened.sourceOf ('unknown'), undefined);
});

test ('scheduler persists claims, avoids duplicate runs and recovers interrupted state', async t => {
    const dir = await temporary (t);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await seed (store, { backups: [definition ({ enabled: true, schedule: { timezone: 'UTC', times: ['03:00'] } })] });
    let calls = 0;
    const service = new BackupService (store, await openState (t, dir), async () => { calls++; return 0; });
    const now = new Date ('2026-10-30T03:00:12Z');
    await Promise.all ([service.tick (now), service.tick (now)]);
    await service.idle ();
    assert.equal (calls, 1);
    const restarted = new BackupService (store, await openState (t, dir), async () => { calls++; return 0; });
    await restarted.tick (now); await restarted.idle ();
    assert.equal (calls, 1);
    await restarted.enqueue ('host-root'); await restarted.idle ();
    assert.equal (calls, 2);
});

test ('service serializes work, rejects overlapping runs and can cancel queued work', async t => {
    const dir = await temporary (t);
    const store = await ManagementStore.open (path.join (dir, 'etc'));
    await seed (store, { backups: [definition ({}), definition ({ id: 'other', repository: '/backup/other' })] });
    let release;
    const pending = new Promise (resolve => { release = resolve; });
    const calls = [];
    const service = new BackupService (store, await openState (t, dir), async plan => { calls.push (plan.destination.id); await pending; return 1; });
    const first = await service.enqueue ('host-root');
    assert.throws (() => service.enqueue ('host-root'), /already/);
    assert.throws (() => service.enqueue ('missing'), error => error.status === 404);
    const second = await service.enqueue ('other');
    await service.cancel (second.id);
    assert.equal (service.runs ().find (run => run.id === second.id).state, 'cancelled');
    assert.equal (service.busy ('other'), false);
    release ();
    await service.idle ();
    assert.deepEqual (calls, ['host-root']);
    assert.equal (service.runs ().find (run => run.id === first.id).state, 'warning');
    assert.equal (service.runs ().find (run => run.id === second.id).state, 'cancelled');
});

test ('local backups never include the configuration and state of this service, even without the webgui template', t => {
    const previous = process.env.BORG_WEBGUI_CONFIG_DIR;
    t.after (() => { if (previous === undefined) delete process.env.BORG_WEBGUI_CONFIG_DIR; else process.env.BORG_WEBGUI_CONFIG_DIR = previous; });
    delete process.env.BORG_WEBGUI_CONFIG_DIR;
    const plan = planOf (definition ({ templates: [] }));
    assert.deepEqual (effectiveExclusions (plan), ['pp:' + path.resolve ('etc'), 'pp:' + path.resolve ('var'), 'pp:/backup/repo']);
    process.env.BORG_WEBGUI_CONFIG_DIR = '/srv/borg-webgui-config';
    assert.ok (effectiveExclusions (plan).includes ('pp:/srv/borg-webgui-config'));
    // Paths of a pulled host are not this server's.
    const pulled = planOf (definition ({ mode: 'pull', remote: { host: 'h', user: 'root' }, templates: [] }));
    assert.deepEqual (effectiveExclusions (pulled), []);
});

test ('automatic exclusions use literal Borg path prefixes while user patterns stay patterns', () => {
    const plan = planOf (definition ({ repository: '/srv/repo[12]', restoreDirectory: '/srv/restores[12]', exclusions: ['*.cache'] }));
    const patterns = effectiveExclusions (plan, ['/srv/sibling', 'ssh://host/repo']);
    assert.ok (patterns.includes ('pp:/srv/repo[12]'));
    assert.ok (patterns.includes ('pp:/srv/restores[12]'));
    assert.ok (patterns.includes ('pp:/srv/sibling'));
    assert.equal (patterns.includes ('/srv/repo[12]'), false);
    assert.equal (patterns.some (pattern => pattern.includes ('ssh://')), false);
    assert.ok (patterns.includes ('*.cache'));
    assert.ok (patterns.includes ('/proc/*'));
    assert.equal (patterns.includes ('*/node_modules'), false);
    // Source patterns come first, then the destination's own.
    const source = sourceSchema.parse ({ id: 's', name: 'S', origin: { type: 'local' }, paths: ['/'], exclude: { templates: [], patterns: ['*.iso'] },
        destinations: [{ id: 'd', name: 'D', repository: 'r', extraPatterns: ['*.vdi'] }] });
    assert.deepEqual (source.destinations[0].extraPatterns, ['*.vdi']);
});

test ('remembered password verifications end with a password change or a disabled account', async t => {
    const argon2 = require ('argon2');
    const { AccessControl } = require ('../dist/auth/access-control');
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-access-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    const store = await ManagementStore.open (dir);
    // A second administrator lets the test disable alice.
    await store.update (draft => { draft.users.push ({ id: 'alice', enabled: true, admin: true, access: {}, passwordHash: '$argon2id$placeholder' },
        { id: 'root', enabled: true, admin: true, access: {}, passwordHash: '$argon2id$placeholder' }); });
    const setUser = async (fields) => store.update (draft => { Object.assign (draft.users[0], fields); });
    await setUser ({ passwordHash: await argon2.hash ('first-password') });
    const state = await StateStore.open (path.join (dir, 'var'));
    t.after (() => state.close ());
    const access = new AccessControl (store, state);
    const attempt = async password => {
        const req = { ip: '127.0.0.1', headers: { authorization: 'Basic ' + Buffer.from ('alice:' + password).toString ('base64') } };
        let status = 200;
        const res = { setHeader () {}, status (code) { status = code; return this; }, json () {} };
        await access.authenticate (req, res, () => {});
        return status;
    };
    assert.equal (await attempt ('first-password'), 200);
    assert.equal (await attempt ('first-password'), 200);
    assert.equal (await attempt ('wrong-password'), 401);
    await setUser ({ passwordHash: await argon2.hash ('second-password') });
    assert.equal (await attempt ('first-password'), 401);
    assert.equal (await attempt ('second-password'), 200);
    await setUser ({ enabled: false });
    assert.equal (await attempt ('second-password'), 401);
});

test ('a queued plan carries the repository passphrase only, never the SSH credential\'s', () => {
    const { withSecrets, destinationPlan } = require ('../dist/config/destinations');
    const { documentOf } = require ('./v2');
    const document = documentOf ([{ id: 'mail', name: 'Mail', mode: 'pull', remote: { host: 'mail', user: 'root' }, repository: '/repo/mail', sources: ['/var/mail'], credentialId: 'both' }],
        [{ id: 'both', name: 'Both', sshIdentityFile: '/root/.ssh/id' }]);
    const plan = withSecrets (destinationPlan (document, 'mail'), id => 'secret of ' + id);
    assert.equal (plan.repository.credential.passphrase, 'secret of both');
    assert.deepEqual (plan.originCredential, { id: 'both', name: 'Both', sshIdentityFile: '/root/.ssh/id' });
    // The scheduler's plans never contain secrets.
    assert.equal (destinationPlan (document, 'mail').repository.credential.passphrase, undefined);
});

test ('saving other objects never changes the revision of a source whose saved form differs only in key order', async t => {
    const store = await ManagementStore.open (path.join (await temporary (t), 'etc'));
    // Retention and compression are added by a transform after the other fields; parsing the saved source orders them differently.
    await store.update (draft => {
        draft.repositories.push ({ id: 'local', name: 'Local', location: '/backup/files' });
        draft.sources.push ({ id: 'files', name: 'Files', origin: { type: 'local' }, paths: ['/srv'], destinations: [{ id: 'files-local', name: 'Local', repository: 'local' }] });
    });
    const { changes } = await store.update (draft => { draft.repositories[0].name = 'Local array'; });
    assert.deepEqual (changes, [{ collection: 'repositories', id: 'local', revision: 2 }]);
    assert.equal (store.snapshot ().sources[0].revision, 1);
});
