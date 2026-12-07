// Shadow mode of the SQLite restore index (plan phase V5) against a real Borg 1 repository: the index stage
// converts, then syncs the SQLite index, and it serves the same answers as bOt after adds and a prune.
const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const path = require ('node:path');
const os = require ('node:os');
const { execFile, spawnSync } = require ('node:child_process');
const { promisify } = require ('node:util');
const { ManagementStore } = require ('../dist/management-store');
const { StateStore } = require ('../dist/state-store');
const { BackupService } = require ('../dist/backup-runtime');
const { createBackupExecutor } = require ('../dist/backup-engine');
const { RestoreTrees } = require ('../dist/trees');
const { destinationPlan, destinationPlans } = require ('../dist/destinations');
const { sqliteFile, treeFile } = require ('../dist/backup-index');
const { BotReader } = require ('../dist/index/bot-reader');
const { SqliteReader } = require ('../dist/index/sqlite-reader');
const { compareReaders } = require ('../dist/index/compare');

const borg = promisify (execFile);
const version = spawnSync ('borg', ['--version'], { encoding: 'utf8' });
const hasBorg1 = version.status === 0 && /^borg 1\./.test (version.stdout);

test ('Borg 1: shadow mode keeps an SQLite index that agrees with bOt after adds and a prune', {
    skip: hasBorg1 ? false : 'Borg 1 is required for the real repository test', timeout: 60000
}, async () => {
    const root = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-real-shadow-'));
    const cwd = process.cwd ();
    const previous = process.env;
    process.chdir (root);
    process.env = { ...previous, BORG_BASE_DIR: root, BORG_CACHE_DIR: path.join (root, 'cache') };
    const cleanups = [];
    try {
        const repository = path.join (root, 'repo');
        await borg ('borg', ['init', '--encryption=none', repository]);
        await fs.mkdir ('data/sub', { recursive: true });
        await fs.writeFile ('data/kept.txt', 'kept\n');
        await fs.writeFile ('data/changed.txt', 'one\n');
        await fs.writeFile ('data/sub/gone.txt', 'gone soon\n');
        await fs.symlink ('kept.txt', 'data/link');
        const create = async (day, utime) => {
            await fs.utimes ('data/changed.txt', utime, utime);
            await borg ('borg', ['create', repository + '::ext-2026-12-0' + day + '-030000', 'data']);
        };
        await create (1, 1700000000);
        await fs.writeFile ('data/changed.txt', 'two, longer\n');
        await fs.writeFile ('data/new.txt', 'new\n');
        await create (2, 1700086400);

        const store = await ManagementStore.open (path.join (root, 'etc'));
        await store.update (draft => {
            draft.repositories.push ({ id: 'repo', name: 'Repository', location: repository });
            draft.sources.push ({ id: 'ext', name: 'External', origin: { type: 'external' }, destinations: [
                { id: 'ext', name: 'Shadowed', repository: 'repo', indexFormats: ['bot', 'sqlite'], servedIndex: 'sqlite' }] });
        });
        const state = await StateStore.open (path.join (root, 'var'));
        const trees = new RestoreTrees (() => destinationPlans (store.snapshot ()));
        await trees.open ();
        const service = new BackupService (store, state, createBackupExecutor (() => trees.sync ()));
        cleanups.push (async () => { await service.stop (); state.close (); await trees.close (); });
        const run = async () => {
            const view = service.enqueue ('ext');
            await service.idle ();
            const job = state.job (view.id);
            assert.equal (job.state, 'done', await fs.readFile ('log/backups/' + job.id + '.log', 'utf8'));
            assert.deepEqual (job.stages.map (stage => [stage.name, stage.exitCode]), [['index', 0], ['index-sqlite', 0]]);
            return job.details.index;
        };
        const plan = destinationPlan (store.snapshot (), 'ext');
        const agree = async expected => {
            const bot = await BotReader.open (treeFile (plan));
            const sqlite = SqliteReader.open (sqliteFile (plan));
            try {
                assert.deepEqual (bot.archives (), [null, ...expected]);
                assert.deepEqual (sqlite.archives (), bot.archives ());
                assert.deepEqual ((await compareReaders (bot, sqlite, { full: true, archives: 0, histories: Infinity })).differences, []);
            } finally { await bot.close (); await sqlite.close (); }
        };

        const first = await run ();
        assert.equal (first.sqlite.converted, true);
        assert.ok (first.bot.fileSize > 0 && first.sqlite.fileSize > 0);
        await agree (['2026-12-01-030000', '2026-12-02-030000']);
        // Served from SQLite now.
        const index = trees.get ('ext');
        assert.equal (index.served.format, 'sqlite');
        const listing = await index.served.filesFirst ('data');
        assert.deepEqual (Object.keys (listing.c).sort (), ['/sub', 'changed.txt', 'kept.txt', 'link', 'new.txt']);
        assert.deepEqual (listing.c['changed.txt'].a, [-1, -2]);
        assert.deepEqual (listing.c['new.txt'].a, [-2]);

        await fs.rm ('data/sub/gone.txt');
        await fs.writeFile ('data/changed.txt', 'three\n');
        await create (3, 1700172800);
        await borg ('borg', ['delete', repository + '::ext-2026-12-01-030000']);
        const second = await run ();
        assert.deepEqual ([second.sqlite.added, second.sqlite.removed, second.sqlite.converted], [1, 1, undefined]);
        await agree (['2026-12-02-030000', '2026-12-03-030000']);
        assert.deepEqual ((await index.served.filesFirst ('data')).c['changed.txt'].a, [-1, -2]);
        assert.deepEqual (index.served.archives (), [null, '2026-12-02-030000', '2026-12-03-030000']);
    } finally {
        for (const cleanup of cleanups.reverse ()) await cleanup ();
        process.chdir (cwd);
        process.env = previous;
        await fs.rm (root, { recursive: true, force: true });
    }
});
