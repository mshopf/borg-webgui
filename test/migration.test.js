const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { ManagementStore } = require ('../dist/config/management-store');
const { repositoryIdentity } = require ('../dist/backup/backup-repository');
const { exclusionTemplates } = require ('../dist/config/exclusion-templates');

const hash = '$argon2id$test';
async function sandbox (t) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-migrate-'));
    const previous = process.cwd (); process.chdir (dir);
    t.after (async () => { process.chdir (previous); await fs.rm (dir, { recursive: true, force: true }); });
    await fs.mkdir ('etc');
    const audit = [], reported = [];
    const open = () => ManagementStore.open (path.join (dir, 'etc'), { audit: (action, target, detail) => { audit.push ({ action, target, detail }); },
        report: lines => { reported.push (...lines); } });
    return { dir, audit, open, reported };
}
const write = (file, value) => fs.writeFile (file, JSON.stringify (value, null, 2));
const read = async file => JSON.parse (await fs.readFile (file, 'utf8'));
const backup = (id, extra) => ({ id, name: id + ' disk', mode: 'local', repository: '/repo/' + id, sources: ['/srv'], ...extra });
const user = (id, grants, admin = false) => ({ id, passwordHash: hash, enabled: true, admin, grants });

test ('a version 1 document becomes sources with destinations, shared repositories, access levels and secret files', async t => {
    const { audit, open, reported } = await sandbox (t);
    const v1 = { version: 1, revision: 17,
        backups: [
            backup ('web-local', { sourceId: 'web', sourceName: 'Web', repository: '/repo/web', credentialId: 'key', exclusions: ['*.tmp', '*.iso'], compact: true, enabled: true }),
            backup ('web-offsite', { sourceId: 'web', sourceName: 'Web', repository: '/repo/offsite', credentialId: 'key', exclusions: ['*.tmp'], templates: ['linux', 'webgui'],
                oneFileSystem: false, restoreDirectory: '/other', compression: 'zstd,3' }),
            { ...backup ('mail', { credentialId: 'ssh' }), mode: 'pull', remote: { host: 'mail.example.org', user: 'root', port: 2222 } },
            // Same repository and credential as web-local: one repository.
            backup ('db', { repository: '/repo/web/.', credentialId: 'key' })
        ],
        users: [user ('admin', [], true),
            user ('alice', [{ backup: 'web-local', browse: true, restore: false, run: false }, { backup: 'web-offsite', browse: true, restore: true, run: false }]),
            user ('bob', [{ backup: 'mail', browse: false, restore: false, run: true }]),
            user ('carol', [{ backup: '*', browse: true, restore: false, run: false }]),
            user ('dave', [{ backup: 'gone', browse: true, restore: true, run: true }])],
        credentials: [{ id: 'key', name: 'Repository key', passphrase: 'p@ss phrase' }, { id: 'ssh', name: 'Mail SSH', sshIdentityFile: '/root/.ssh/id_mail' }] };
    await write ('etc/management.json', v1);
    const store = await open ();
    const document = store.snapshot ();
    assert.deepEqual (document.sources.map (source => [source.id, source.name, source.origin.type, source.destinations.map (destination => destination.id)]),
        [['web', 'Web', 'local', ['web-local', 'web-offsite']], ['mail', 'mail disk', 'ssh-pull', ['mail']], ['db', 'db disk', 'local', ['db']]]);
    const web = document.sources[0];
    // Shared exclusions belong to the source, the differences to each destination.
    assert.deepEqual (web.exclude, { templates: ['linux', 'webgui'], patterns: ['*.tmp'] });
    const [local, offsite] = web.destinations;
    const templatePatterns = id => exclusionTemplates.find (template => template.id === id).patterns;
    assert.deepEqual (local.extraPatterns, ['*.iso', ...templatePatterns ('caches'), ...templatePatterns ('trash')]);
    assert.deepEqual (offsite.extraPatterns, []);
    assert.deepEqual ([local.enabled, local.compression, offsite.enabled, offsite.compression], [true, 'lz4', false, 'zstd,3']);
    // The first destination's options and restore directory win; the conflict is recorded.
    assert.deepEqual (web.options, { oneFileSystem: true, excludeCaches: true });
    assert.equal (web.restore.directory, './restore');
    assert.deepEqual (document.sources[1].origin, { type: 'ssh-pull', host: 'mail.example.org', user: 'root', port: 2222, credential: 'ssh' });
    assert.deepEqual (document.repositories.map (repository => [repository.id, repository.location, repository.credential ?? null, repository.maintenance.compact]), [
        ['web-local', '/repo/web', 'key', 'after-prune'], ['web-offsite', '/repo/offsite', 'key', 'never'], ['mail', '/repo/mail', 'ssh', 'never']]);
    assert.equal (document.sources[2].destinations[0].repository, 'web-local');
    // Grants become cumulative levels per source, the highest wins; unknown backups are dropped.
    assert.deepEqual (Object.fromEntries (document.users.map (item => [item.id, item.access])),
        { admin: {}, alice: { web: 'restore' }, bob: { mail: 'operate' }, carol: { '*': 'browse' }, dave: {} });
    assert.ok (document.sources.every (source => source.revision === 1));
    // The passphrase moved to a 0600 file; the document no longer has it.
    assert.deepEqual (document.credentials, [{ id: 'key', name: 'Repository key', revision: 1 }, { id: 'ssh', name: 'Mail SSH', revision: 1, sshIdentityFile: '/root/.ssh/id_mail' }]);
    assert.equal (store.passphrase ('key'), 'p@ss phrase');
    assert.equal ((await fs.stat ('etc/secrets/credential-key')).mode & 0o777, 0o600);
    assert.equal ((await fs.stat ('etc/secrets')).mode & 0o777, 0o700);
    assert.equal ((await fs.readFile ('etc/management.json', 'utf8')).includes ('p@ss phrase'), false);
    // The original is kept; the migration is audited without secrets.
    assert.deepEqual (await read ('etc/management.v1.json'), v1);
    assert.equal ((await fs.stat ('etc/management.v1.json')).mode & 0o777, 0o600);
    assert.equal (audit.length, 1);
    assert.deepEqual ([audit[0].action, audit[0].target, audit[0].detail.from, audit[0].detail.passphrasesMoved], ['config.migrate', 'management.json', 1, ['key']]);
    assert.match (audit[0].detail.conflicts.join ('\n'), /source web: one-file-system and exclude-caches options of web-local kept, web-offsite differed/);
    assert.match (audit[0].detail.conflicts.join ('\n'), /source web: restore directory of web-local kept, web-offsite differed/);
    assert.match (audit[0].detail.conflicts.join ('\n'), /user dave: grant for unknown backup gone dropped/);
    // Levels per source can widen access: each case is audited and reported.
    assert.deepEqual (audit[0].detail.accessExpansions, [
        { user: 'alice', source: 'web', level: 'restore', destinations: [{ id: 'web-local', before: ['browse'], added: ['restore'], reason: 'another destination of the source had a higher grant' }] },
        { user: 'bob', source: 'mail', level: 'operate', destinations: [{ id: 'mail', before: ['run'], added: ['browse', 'restore'], reason: 'run became operate, which includes browse and restore' }] }]);
    assert.deepEqual (reported, [
        'Access widened: user alice has restore on source web: web-local (was browse; another destination of the source had a higher grant)',
        'Access widened: user bob has operate on source mail: mail (was run; run became operate, which includes browse and restore)']);
    assert.equal (JSON.stringify (audit).includes ('p@ss'), false);
    // Opening again changes nothing.
    await open ();
    assert.equal (audit.length, 1);
});

test ('legacy trees of server.json become external sources bound to their repository; server.json loses data, borg_repo and borg_backup_log', async t => {
    const { audit, open } = await sandbox (t);
    await fs.mkdir ('data');
    await fs.writeFile ('data/borg-backup-data-tree.bin', 'tree');
    const server = { httpPort: 8080, borg_repo: '/backup/borg', borg_backup_log: 'data/borg.log', max_status_entries: 10,
        data: [{ file: 'data/borg-backup-data-tree.bin', restore: '/space/restore', borg_args: ['--sparse', '--strip-components', '2'], enable: true },
            { file: 'other/old-data-tree.bin', restore: '/space/old', borg_repo: '/backup/old', enable: false }] };
    await write ('etc/server.json', server);
    await write ('etc/management.json', { version: 1, backups: [backup ('host')], credentials: [],
        users: [user ('admin', [], true), user ('alice', [{ backup: 'borg-backup', browse: true, restore: true, run: false }])] });
    const document = (await open ()).snapshot ();
    const external = document.sources.filter (source => source.origin.type === 'external');
    assert.deepEqual (external.map (source => [source.id, source.paths, source.restore, source.destinations]), [
        ['borg-backup', [], { directory: '/space/restore', keepDays: 0, extractArgs: ['--sparse', '--strip-components', '2'] },
            [{ id: 'borg-backup', name: 'borg-backup', repository: 'borg-backup', enabled: false, schedule: external[0].destinations[0].schedule, timeoutMinutes: 720, index: true,
                extraPatterns: [], indexFile: 'data/borg-backup-data-tree.bin' }]],
        ['old', [], { directory: '/space/old', keepDays: 0, extractArgs: [] },
            [{ id: 'old', name: 'old', repository: 'old', enabled: false, schedule: external[1].destinations[0].schedule, timeoutMinutes: 720, index: false,
                extraPatterns: [], indexFile: 'other/old-data-tree.bin' }]]]);
    assert.deepEqual (document.repositories.filter (repository => repository.id !== 'host').map (repository => [repository.id, repository.location]),
        [['borg-backup', '/backup/borg'], ['old', '/backup/old']]);
    // Grants on a tree name follow it to its source.
    assert.deepEqual (document.users.find (item => item.id === 'alice').access, { 'borg-backup': 'restore' });
    // The existing tree stays valid for its repository; a missing one is built by its first index job.
    assert.deepEqual (await read ('data/borg-backup-data-tree.bin.repository.json'), { version: 1, repository: repositoryIdentity ('/backup/borg') });
    await assert.rejects (fs.access ('other'));
    assert.deepEqual (await read ('etc/server.json'), { httpPort: 8080, max_status_entries: 10 });
    assert.deepEqual (await read ('etc/server.v1.json'), server);
    assert.deepEqual ([audit[0].detail.legacyTrees, audit[0].detail.legacyLogRemoved], [['borg-backup', 'old'], 'data/borg.log']);
});

test ('disallowed borg_args abort the migration with a clear message and change nothing', async t => {
    const { open } = await sandbox (t);
    const server = { borg_repo: '/backup/borg', data: [{ file: 'data/web-data-tree.bin', restore: '/restore', borg_args: ['--sparse', '--exclude-from', '/etc/shadow'], enable: true }] };
    await write ('etc/server.json', server);
    await assert.rejects (open (), error => error.name === 'MigrationError' &&
        error.message === 'data[0] (data/web-data-tree.bin): borg_args "--exclude-from" is not allowed (allowed: --sparse, --numeric-ids, --strip-components N). Remove it and start again; nothing was changed.');
    assert.deepEqual (await read ('etc/server.json'), server);
    await assert.rejects (fs.access ('etc/management.json'));
    await assert.rejects (fs.access ('etc/server.v1.json'));
    // Trees without any repository and with unusable names are refused too.
    await write ('etc/server.json', { data: [{ file: 'data/web-data-tree.bin', restore: '/restore', enable: true }] });
    await assert.rejects (open (), /no repository; set borg_repo for this tree or globally/);
    await write ('etc/server.json', { borg_repo: '/r', data: [{ file: 'data/-data-tree.bin', restore: '/restore', enable: true }] });
    await assert.rejects (open (), /cannot be used as an ID/);
});

test ('a migration interrupted before server.json was rewritten does not add the trees twice', async t => {
    const { open } = await sandbox (t);
    const server = { borg_repo: '/backup/borg', data: [{ file: 'data/web-data-tree.bin', restore: '/restore', enable: true }] };
    await write ('etc/server.json', server);
    await open ();
    const migrated = await read ('etc/management.json');
    // Simulate the crash: server.json still has its trees.
    await write ('etc/server.json', server);
    const store = await open ();
    assert.deepEqual (store.snapshot ().sources.map (source => source.id), ['web']);
    assert.deepEqual (await read ('etc/management.json'), migrated);
    assert.deepEqual (await read ('etc/server.json'), {});
    // A tree name that is already taken by something else is a conflict.
    await write ('etc/server.json', { borg_repo: '/b', data: [{ file: 'data/web-data-tree.bin', restore: '/restore', enable: true }, { file: 'x/web-data-tree.bin', restore: '/r', enable: true }] });
    await store.update (draft => { draft.sources[0].origin = { type: 'local' }; draft.sources[0].paths = ['/srv']; delete draft.sources[0].destinations[0].indexFile; });
    await assert.rejects (open (), /a source named web already exists/);
});
