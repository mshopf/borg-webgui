// The DOM-free modules of the web UI: formatting, archive dates, histories, selection, routes and jobs.
process.env.TZ = 'Europe/Berlin';
const { test } = require ('node:test');
const assert = require ('node:assert/strict');

const load = name => import ('../public/app/' + name + '.js');

test ('sizes, counts and durations', async () => {
    const format = await load ('format');
    assert.deepEqual ([0, 512, 48213, 8400000, 1940000000, 412000000000, 999600].map (format.bytes), ['0 B', '512 B', '48.2 kB', '8.4 MB', '1.94 GB', '412 GB', '1 MB']);
    assert.equal (format.count (1214331), '1,214,331');
    assert.deepEqual ([9000, 24 * 60000, 124 * 60000, 26 * 3600000].map (format.duration), ['9 s', '24 min', '2 h 4 min', '1 d 2 h']);
    const now = new Date (2026, 11, 4, 12);
    assert.equal (format.day (new Date (2026, 11, 4, 1), now), 'Today');
    assert.equal (format.day (new Date (2026, 11, 3, 23), now), 'Yesterday');
    assert.equal (format.day (new Date (2026, 10, 30, 3), now), 'Mon 30 Nov');
    assert.equal (format.day (new Date (2025, 0, 2, 3), now), '2 Jan 2025');
    assert.equal (format.dateTime (new Date (2026, 10, 25, 3)), 'Wed 25 Nov 2026, 03:00');
});

test ('archive names become dates; backups before 6 a.m. belong to the previous day', async () => {
    const { parseArchives, densityBands, rulerLabels, positionAt } = await load ('archives');
    const now = new Date (2026, 11, 4, 12);
    // 01:30 UTC is 02:30 in Berlin: the working day before.
    const key = '2026-11-25-013000@' + 'a'.repeat (64);
    const [snapshot] = parseArchives ([null, key], now);
    assert.equal (snapshot.name, key);
    assert.equal (snapshot.time, Date.parse ('2026-11-25T01:30:00Z'));
    assert.match (snapshot.title, /aaaaaaaa$/);
    const archives = parseArchives ([null, '2026-11-25-013000', 'web-2026-11-25-090000', 'odd-name'], now);
    assert.deepEqual (archives.map (archive => [archive.index, archive.day, archive.title]), [
        [1, '24 Nov', 'Wed 25 Nov 2026, 02:30'], [2, '25 Nov', 'Wed 25 Nov 2026, 10:00'], [3, 'odd-name', 'odd-name']]);
    // 06:00 on the clock, also on the days summer time starts (06:30 CEST) and ends (05:30 CET).
    assert.deepEqual (parseArchives ([null, '2026-03-29-043000', '2026-10-25-043000'], now).map (archive => [archive.day, archive.title]), [
        ['29 Mar', 'Sun 29 Mar 2026, 06:30'], ['24 Oct', 'Sun 25 Oct 2026, 05:30']]);
    // Monthly, then weekly, then daily backups form three bands; one missed day does not start a band.
    const names = [null];
    for (let month = 1; month <= 6; month++) names.push ('2026-0' + month + '-01-020000');
    for (const day of [7, 14, 21, 28]) names.push ('2026-07-' + String (day).padStart (2, '0') + '-020000');
    for (const day of [1, 2, 3, 5, 6, 7, 8, 9]) names.push ('2026-08-0' + day + '-020000');
    const ruler = parseArchives (names, now);
    const bands = densityBands (ruler);
    assert.deepEqual (bands.map (band => [band.density, band.from, band.to]), [['monthly', 0, 5], ['weekly', 6, 9], ['daily', 10, 17]]);
    const labels = rulerLabels (ruler, bands, 600, now);
    assert.deepEqual (labels.map (label => label.text), ['Jan 2026', 'Mar', 'May', 'Weekly', 'Daily', '8 Aug']);
    // A narrow ruler keeps the first and last backup, then band starts while they fit.
    assert.deepEqual (rulerLabels (ruler, bands, 200, now).map (label => label.text), ['Jan 2026', 'Weekly', '8 Aug']);
    assert.equal (positionAt (0, 18), 0);
    assert.equal (positionAt (0.5, 18), 9);
    assert.equal (positionAt (1, 18), 17);
});

test ('histories become version segments', async () => {
    const versions = await load ('versions');
    assert.deepEqual (versions.segments ([-1, 2, 3, -4, 5, -8, 9], false), [{ from: 1, to: 3, version: 0 }, { from: 4, to: 5, version: 1 }, { from: 8, to: 9, version: 2 }]);
    // Directories mark every archive as a new version; only gaps split them.
    assert.deepEqual (versions.segments ([-1, -2, -3, -6], true), [{ from: 1, to: 3, version: 0 }, { from: 6, to: 6, version: 3 }]);
    assert.equal (versions.versions ([-1, 2, -3]), 2);
    // A gap is absence, not a change: one version in two bars.
    assert.deepEqual (versions.segments ([-1, 3], false), [{ from: 1, to: 1, version: 0 }, { from: 3, to: 3, version: 0 }]);
    assert.equal (versions.versions ([-1, 3, -5, 7]), 2);
    assert.equal (versions.inLatestVersion ([-1, 3], 1), true);
    assert.equal (versions.present ([-1, 2, -5], 2), true);
    assert.equal (versions.present ([-1, 2, -5], 3), false);
    assert.equal (versions.lastArchive ([-1, 2, -5]), 5);
    assert.equal (versions.inLatestVersion ([-1, 2, -5, 6], 6), true);
    assert.equal (versions.inLatestVersion ([-1, 2, -5, 6], 2), false);
});

test ('selection: tri-state, directories, paging and the backups to restore from', async () => {
    const s = await load ('selection');
    const root = s.createRoot ();
    s.addChildren (root, { '/dir': { c: null, C: 3, S: 30, a: [-1, -2, -3] }, 'a.txt': { s: 1, a: [-1, 2, -3] }, 'b.txt': { s: 2, a: [-2, 3] } });
    const dir = root.children.get ('/dir');
    s.toggle (dir);
    // A selected directory counts all its entries, also those not loaded, and restores as a whole.
    assert.deepEqual (s.selectedPaths (root), ['dir/']);
    assert.deepEqual (s.summarize (root, true), { archives: [-1, -2, -3], count: 4, size: 30, sizeKnown: true });
    // The index keeps only the newest sizes: restoring an older version of the directory, they do not hold.
    assert.equal (s.summarize (root, true, 3, 3).sizeKnown, true);
    assert.equal (s.summarize (root, true, 2, 3).sizeKnown, false);
    // Children loaded later are selected too; unselecting one makes the directory partial.
    s.addChildren (dir, { 'x': { s: 10, a: [-1, 2, 3] }, 'y': { s: 20, a: [-2, 3] } });
    assert.equal (dir.children.get ('x').selected, true);
    s.toggle (dir.children.get ('y'));
    assert.equal (dir.selected, false);
    assert.deepEqual (s.selectedPaths (root), ['dir/x']);
    s.toggle (root.children.get ('a.txt'));
    assert.deepEqual (s.selectedPaths (root), ['a.txt', 'dir/x']);
    // Intersection: a.txt changed in archive 3, x is unchanged in 1–3 → archives 1, 2 and a new version at 3.
    const summary = s.summarize (root, true);
    assert.deepEqual (summary.archives, [-1, 2, -3]);
    assert.deepEqual (summary.count, 3);
    assert.deepEqual (s.fromOptions (summary.archives), [{ id: 1, count: 2, last: 2 }, { id: 3, count: 1, last: 3 }]);
    // Selecting every child selects the directory again.
    s.toggle (dir.children.get ('y'));
    assert.equal (dir.selected, true);
    // No common backup: nothing to offer.
    s.clear (root);
    s.toggle (root.children.get ('a.txt'));
    assert.deepEqual (s.fromOptions (s.summarize (root, true).archives), [{ id: 1, count: 2, last: 2 }, { id: 3, count: 1, last: 3 }]);
    assert.deepEqual (s.mergeArchives ([-1, 2], [-3, 4]), []);
    assert.deepEqual (s.fromOptions ([1, 2, 3, -4]), [{ id: 1, count: 3, last: 3 }, { id: 4, count: 1, last: 4 }]);

    // One backup: all loaded children selected only selects the directory once its last page is loaded.
    const paged = s.createRoot ();
    s.addChildren (paged, { '/big': { c: null } });
    const big = paged.children.get ('/big');
    s.addChildren (big, { 'p1': { s: 1 }, 'p2': { s: 1 } }, 2);
    s.toggle (big.children.get ('p1'));
    s.toggle (big.children.get ('p2'));
    assert.equal (big.selected, false);
    assert.deepEqual (s.selectedPaths (paged), ['big/p1', 'big/p2']);
    s.addChildren (big, { 'p3': { s: 1 } }, null);
    s.toggle (big.children.get ('p3'));
    assert.equal (big.selected, true);
    assert.deepEqual (s.selectedPaths (paged), ['big/']);
    assert.deepEqual (s.summarize (paged, false), { archives: null, count: 1, size: 0, sizeKnown: true });
    // Without histories (one page of a large directory) only the newest backup has the newest sizes.
    assert.equal (s.summarize (paged, false, 4, 4).sizeKnown, true);
    assert.equal (s.summarize (paged, false, 3, 4).sizeKnown, false);
    assert.equal (s.find (paged, 'big/p3'), big.children.get ('p3'));
    assert.equal (s.entryPath (big.children.get ('p3')), 'big/p3');
    // Selected because all its children are: restored whole here, carried over as the entries chosen.
    assert.deepEqual (s.selectedPaths (paged, true), ['big/p1', 'big/p2', 'big/p3']);
    s.toggle (big);
    s.toggle (big);
    assert.deepEqual ([s.selectedPaths (paged), s.selectedPaths (paged, true)], [['big/'], ['big/']]);
});

test ('selection: entries not listed yet stay selected until the last page of their directory', async () => {
    const s = await load ('selection');
    const root = s.createRoot ();
    s.addChildren (root, { '/big': { c: null } });
    const big = root.children.get ('/big');
    s.addChildren (big, { a: { s: 1 } }, 1);
    const later = s.ensureChild (big, 'later');
    const gone = s.ensureChild (big, 'gone');
    s.select (later, true);
    s.select (gone, true);
    assert.equal (s.unresolvedCount (root), 2);
    assert.equal (s.dropUnresolved (root), 0);
    // The last page lists one of them: the other is not in this backup.
    s.addChildren (big, { later: { s: 2 } }, null);
    assert.equal (later.unresolved, undefined);
    assert.equal (s.dropUnresolved (root), 1);
    assert.deepEqual ([...big.children.keys ()].sort (), ['a', 'later']);
    assert.deepEqual (s.selectedPaths (root), ['big/later']);
    assert.equal (big.selected, false);
    assert.equal (s.unresolvedCount (root), 0);
});

test ('routes', async () => {
    const { parseRoute, formatRoute } = await load ('route');
    assert.deepEqual (parseRoute ('#/restore/web%20local?path=srv%2F..%2Fprojects&archive=2026-11-25-030000&mode=one'),
        { view: 'restore', destination: 'web local', path: 'srv/projects/', archive: '2026-11-25-030000', mode: 'one' });
    assert.deepEqual (parseRoute ('#/jobs/abc'), { view: 'jobs', id: 'abc', filter: undefined });
    assert.deepEqual (parseRoute ('#/jobs?filter=restores'), { view: 'jobs', id: undefined, filter: 'restores' });
    assert.equal (formatRoute ({ view: 'jobs', filter: 'restores' }), '#/jobs?filter=restores');
    assert.deepEqual (parseRoute (''), { view: 'home' });
    assert.equal (formatRoute ({ view: 'restore', destination: 'a/b', path: 'x y/', mode: 'all' }), '#/restore/a%2Fb?path=x+y%2F');
});

test ('jobs: titles, summaries, filters, stages, log levels and duration history', async () => {
    const jobs = await load ('jobs-model');
    const now = Date.parse ('2026-12-04T12:00:00Z');
    const run = (fields) => ({ id: 'r', kind: 'backup', destinationId: 'web-local', sourceName: 'Web', destinationName: 'Local array', origin: 'scheduled',
        state: 'done', queuedAt: '2026-12-04T02:00:00Z', startedAt: '2026-12-04T02:00:00Z', finishedAt: '2026-12-04T02:24:00Z', message: 'Backup operation finished', ...fields });
    const restore = { id: 'x', kind: 'restore', destinationId: 'web-local', origin: 'manual', requestedBy: 'jmeyer', state: 'done', queuedAt: '2026-12-04T11:59:00Z',
        startedAt: '2026-12-04T11:59:10Z', finishedAt: '2026-12-04T11:59:13Z', message: 'finished restoring 3 entries',
        restore: { handle: 'abcd1234', archive: '2026-11-25-030000', paths: 3, firstPath: 'thesis/chapter-3.tex', directory: '/srv/restore/web-local/2026-11-25-030000/jmeyer-abcd1234' } };
    const items = jobs.jobItems ([run ({ id: 'a', statistics: { deduplicatedBytes: 1900000000 } }), run ({ id: 'b', state: 'running', finishedAt: undefined, startedAt: '2026-12-04T11:42:00Z', progress: { percent: 72 } }),
        run ({ id: 'c', state: 'error', finishedAt: '2026-12-04T02:00:09Z', message: 'socket forwarding refused' }),
        run ({ id: 'd', kind: 'initialize', destinationId: undefined, repositoryId: 'local', state: 'done' }), restore,
        run ({ id: 'i', kind: 'index', sourceName: 'zuse2', destinationName: 'Legacy', startedAt: '2026-12-04T01:00:00Z' })],
    job => job.kind === 'restore' ? { source: 'Web', destination: 'Local array' } : job.kind === 'initialize' ? { destination: 'Local array' } : { source: job.sourceName, destination: job.destinationName });
    assert.deepEqual (items.map (item => item.id), ['b', 'x', 'a', 'c', 'd', 'i']);
    assert.deepEqual (items.map (item => item.title), ['Web to Local array', 'Restore from Web, Local array', 'Web to Local array', 'Web to Local array', 'Initialize Local array', 'Index of zuse2, Legacy']);
    assert.equal (jobs.summary (items[0], now), 'Backup, running 18 min, about 72%');
    assert.equal (jobs.summary (items[2], now), 'Backup, 24 min, 1.9 GB new');
    assert.equal (jobs.summary (items[3], now), 'Backup failed after 9 s: socket forwarding refused');
    assert.equal (jobs.summary (items[1], now), 'thesis/chapter-3.tex +2, 3 s, by jmeyer');
    assert.equal (jobs.summary (items[5], now), 'Index refresh, 1 h 24 min');
    assert.equal (jobs.stateLabel (items[0].job, now), 'Running 18 min');
    assert.equal (jobs.stateLabel (items[5].job, now), 'Indexed');
    assert.equal (jobs.restoreTarget (restore), '/srv/restore/web-local/2026-11-25-030000/jmeyer-abcd1234');
    assert.equal (jobs.restoreTarget ({ ...restore, state: 'running' }), undefined);
    assert.deepEqual (items.filter (item => jobs.matches (item, 'restores', false)).map (item => item.id), ['x']);
    assert.deepEqual (items.filter (item => jobs.matches (item, 'backups', false)).map (item => item.id), ['b', 'a', 'c']);
    assert.deepEqual (items.filter (item => jobs.matches (item, 'maintenance', false)).map (item => item.id), ['d', 'i']);
    assert.deepEqual (items.filter (item => jobs.matches (item, 'all', true)).map (item => item.id), ['c']);
    assert.deepEqual (jobs.groupByDay (items, new Date (now)).map (group => [group.label, group.items.length]), [['Now', 1], ['Today', 5]]);
    assert.deepEqual (jobs.stages (run ({ state: 'running', stages: [{ name: 'create', startedAt: '2026-12-04T02:00:00Z', finishedAt: '2026-12-04T02:20:00Z', exitCode: 1 },
        { name: 'prune', startedAt: '2026-12-04T02:20:00Z' }] }), Date.parse ('2026-12-04T02:21:00Z')),
    [{ label: 'Create archive', state: 'warn', took: '20 min' }, { label: 'Prune', state: 'now', took: '1 min' }]);
    assert.equal (jobs.logLevel ('03:21:08 WARNING /srv/x: file changed'), 'warn');
    assert.equal (jobs.logLevel ('03:21:08 ERROR Repository locked'), 'error');
    assert.equal (jobs.logLevel ('03:22:08 1,214,331 files, 38.4 GB read, 2.1 GB new'), undefined);
    const history = jobs.trend ([run ({ id: '1' }), run ({ id: '2', state: 'warning', finishedAt: '2026-12-04T02:41:00Z', statistics: { deduplicatedBytes: 3 } }),
        run ({ id: '3', state: 'error', finishedAt: '2026-12-04T02:00:09Z' }), run ({ id: '4', destinationId: 'other' }), run ({ id: '5', state: 'running', finishedAt: undefined })], 'web-local');
    assert.deepEqual (history.bars.map (bar => [bar.id, bar.state]), [['1', 'done'], ['2', 'warning'], ['3', 'error']]);
    assert.equal (history.medianTook, (24 + 41) / 2 * 60000);
    assert.equal (history.medianNew, 3);
    // Checks, compactions, cleanups and downloads.
    const more = jobs.jobItems ([run ({ id: 'k', kind: 'check', destinationId: undefined, repositoryId: 'local', details: { verifyData: true } }),
        run ({ id: 'kf', kind: 'check', destinationId: undefined, repositoryId: 'local', state: 'error', message: 'Repository check found problems; see log', finishedAt: '2026-12-04T02:00:09Z' }),
        run ({ id: 'z', kind: 'compact', destinationId: undefined, repositoryId: 'local' }),
        run ({ id: 'u', kind: 'cleanup', destinationId: undefined, sourceName: 'Web', details: { removed: ['/srv/restore/web-local/a/u-1', '/srv/restore/web-local/b/u-2'], missing: 1 } }),
        run ({ id: 'l', kind: 'download', requestedBy: 'jmeyer', details: { archive: '2026-11-25-030000', paths: 2, firstPath: 'thesis/', bytes: 1200000000 } })],
    job => job.repositoryId ? { destination: 'Local array' } : { source: job.sourceName, destination: job.destinationName });
    assert.deepEqual (more.map (item => [item.title, jobs.summary (item, now)]), [
        ['Check Local array', 'Check with data verification, 24 min'],
        ['Check Local array', 'Check failed after 9 s: Repository check found problems; see log'],
        ['Compact Local array', 'Compaction, 24 min'],
        ['Remove old restores of Web', 'Cleanup, 2 folders removed, 1 gone already'],
        ['Download from Web, Local array', 'thesis/ +1, 1.2 GB, 24 min, by jmeyer']]);
    assert.equal (jobs.stateLabel (more[0].job, now), 'Passed');
    assert.deepEqual (more.filter (item => jobs.matches (item, 'maintenance', false)).map (item => item.id), ['k', 'kf', 'z', 'u']);
    assert.deepEqual (more.filter (item => jobs.matches (item, 'restores', false)).map (item => item.id), ['l']);
    assert.deepEqual (jobs.stages (run ({ stages: [{ name: 'before-hook', startedAt: '2026-12-04T02:00:00Z', finishedAt: '2026-12-04T02:00:05Z', exitCode: 0 },
        { name: 'after-hook', startedAt: '2026-12-04T02:20:00Z', finishedAt: '2026-12-04T02:20:01Z', exitCode: 2 }] })).map (stage => [stage.label, stage.state]),
    [['Before hook', 'done'], ['After hook', 'fail']]);
});

test ('access levels: the higher of a source entry and *, administrators operate everything', async () => {
    const access = await load ('access');
    const user = { id: 'u', revision: 1, enabled: true, admin: false, access: { '*': 'browse', web: 'restore', constructor: 'operate' } };
    assert.equal (access.levelOf (user, 'web'), 'restore');
    assert.equal (access.levelOf (user, 'mail'), 'browse');
    assert.equal (access.levelOf ({ ...user, access: { '*': 'operate', web: 'browse' } }, 'web'), 'operate');
    assert.equal (access.levelOf ({ ...user, access: {} }, 'toString'), 'none');
    assert.equal (access.levelOf ({ ...user, enabled: false }, 'web'), 'none');
    assert.equal (access.levelOf ({ ...user, admin: true, access: {} }, 'web'), 'operate');
    assert.equal (access.bestLevel (user), 'operate');
    const job = { kind: 'backup', sourceId: 'web', requestedBy: 'u' };
    assert.equal (access.mayOperate (user, job), false);
    assert.equal (access.mayOperate (user, { ...job, kind: 'restore' }), true);
    assert.equal (access.mayOperate (user, { ...job, kind: 'restore', sourceId: 'mail', requestedBy: 'v' }), false);
    assert.equal (access.mayOperate (user, { ...job, kind: 'restore', sourceId: 'mail' }), true);
    assert.equal (access.mayOperate (user, { ...job, kind: 'initialize' }), false);
    assert.equal (access.mayOperate (user, { ...job, kind: 'check' }), false);
    assert.equal (access.mayOperate (user, { ...job, kind: 'download', sourceId: 'mail' }), true);
    assert.equal (access.mayOperate (user, { ...job, kind: 'download', sourceId: 'mail', requestedBy: 'v' }), false);
    assert.equal (access.mayOperate (user, { ...job, kind: 'cleanup' }), true);
    assert.equal (access.mayOperate (user, { ...job, kind: 'cleanup', sourceId: 'mail' }), false);
});

test ('overview wording: missed runs in a row, result lines, times of day and the next run', async () => {
    const model = await load ('overview-model');
    const days = statuses => [...statuses].map (status => ({ date: '', status: { o: 'ok', m: 'missed', n: 'none', f: 'failed' }[status] }));
    assert.equal (model.missedInARow (days ('ommnm')), 3);
    assert.equal (model.missedInARow (days ('omf')), 0);
    assert.equal (model.destinationLabel ({ name: 'Mail' }, { name: 'Local array' }), 'Mail to Local array');
    assert.equal (model.destinationLabel ({ name: 'Mail' }, { name: 'Mail' }), 'Mail');
    const now = new Date (2026, 11, 4, 12);
    assert.equal (model.at (new Date (2026, 11, 4, 1, 31), now), 'at 01:31');
    assert.equal (model.at (new Date (2026, 11, 3, 1, 31), now), 'yesterday at 01:31');
    assert.equal (model.at (new Date (2026, 10, 30, 1, 31), now), 'on Mon 30 Nov at 01:31');
    const destination = { days: days ('omm'), lastSuccessAt: null };
    const job = { kind: 'backup', state: 'skipped', message: 'Missed: …', queuedAt: '2026-12-04T02:00:00Z' };
    assert.deepEqual (model.result (job, destination, now.getTime ()), { label: '2 runs missed', line: 'No success yet' });
    assert.deepEqual (model.result (undefined, destination, now.getTime ()), { label: 'Never run', line: '' });
    const overview = { sources: [{ name: 'A', destinations: [{ name: 'x', nextRun: '2026-12-05T03:00:00Z' }, { name: 'y', nextRun: null }] },
        { name: 'B', destinations: [{ name: 'z', nextRun: '2026-12-05T01:00:00Z' }] }] };
    assert.equal (model.nextUp (overview).destination.name, 'z');
});

test ('configuration drafts: IDs, changed fields, schedules, retention and its preview', async () => {
    const model = await load ('config-model');
    assert.equal (model.slug ('File server (Müller)'), 'file-server-muller');
    const source = { ...model.newSource (), id: 'mail' };
    const repositories = [{ id: 'local', name: 'Local array', location: '/b' }, { id: 'off', name: 'Offsite', location: 'ssh://x' }];
    const first = model.newDestination (source, repositories, 'Europe/Berlin');
    assert.deepEqual ([first.id, first.repository, first.enabled, first.schedule.timezone, first.compression, first.retention.daily], ['mail-local', 'local', false, 'Europe/Berlin', 'lz4', 14]);
    assert.equal (model.newDestination ({ ...source, destinations: [first] }, repositories, 'UTC').repository, 'off');
    // External sources keep no retention, compression or paths; managed ones get the defaults back.
    const external = model.withOrigin ({ ...source, paths: ['/srv'], destinations: [first] }, { type: 'external' });
    assert.deepEqual ([external.paths, 'retention' in external.destinations[0], 'compression' in external.destinations[0]], [[], false, false]);
    assert.equal (model.withOrigin (external, { type: 'local' }).destinations[0].compression, 'lz4');
    assert.equal (model.changedFields ({ a: 1, b: [1, 2], c: { d: 1 } }, { a: 1, b: [1, 2], c: { d: 1 } }), 0);
    assert.equal (model.changedFields ({ a: 1, list: [{ id: 'x', n: 1, m: 1 }] }, { a: 2, list: [{ id: 'x', n: 2, m: 2 }] }), 3);
    assert.equal (model.changedFields ({ revision: 1, a: 1 }, { revision: 2, a: 1 }), 0);
    assert.equal (model.changedFields ({ args: [] }, { args: ['--sparse'] }), 1);
    assert.equal (model.changedFields ({ list: [] }, { list: [{ id: 'x', n: 1 }] }), 1);
    assert.equal (model.changedFields ({ list: [{ id: 'x', n: 1 }, { id: 'y' }] }, { list: [{ id: 'x', n: 2 }] }), 2);
    assert.equal (model.changedFields ({ a: 1 }, { a: 1, b: undefined }), 0);
    const schedule = { frequency: 'weekly', timezone: 'UTC', times: ['15:00', '03:00'], weekdays: [7], monthdays: [1], catchUpHours: 0 };
    assert.equal (model.scheduleText (schedule), 'Sundays at 03:00, 15:00');
    assert.equal (model.scheduleText ({ ...schedule, weekdays: [1, 2, 3, 4, 5] }), 'Weekdays at 03:00, 15:00');
    assert.equal (model.scheduleText ({ ...schedule, weekdays: [1, 3] }), 'Mon, Wed at 03:00, 15:00');
    assert.equal (model.scheduleText ({ ...schedule, frequency: 'monthly', monthdays: [15, 1] }), 'Monthly on 1, 15 at 03:00, 15:00');
    assert.equal (model.scheduleText (schedule, false), 'Manual only');
    assert.equal (model.keepsText ({ enabled: true, daily: 14, weekly: 0, monthly: 24, yearly: 10 }), '14 d, 24 m, 10 y');
    assert.equal (model.keepsText ({ enabled: false, daily: 14, weekly: 0, monthly: 0, yearly: 0 }), 'All archives');
    // Borg's rules on a daily schedule: each rule continues where the earlier ones stopped.
    const daily = { ...schedule, frequency: 'daily' };
    const now = new Date (2026, 11, 4, 12);
    const preview = model.retentionPreview (daily, { enabled: true, daily: 3, weekly: 2, monthly: 2, yearly: 1 }, now);
    // Friday 4 Dec: today and the two days before; Monday 30 Nov is November's newest archive (monthly);
    // Sundays 29 and 22 Nov end the two weeks before; 31 Oct for October; 31 Dec 2025 for 2025.
    assert.deepEqual (preview.ticks.map (tick => [tick.age, tick.rule]),
        [[0, 'daily'], [1, 'daily'], [2, 'daily'], [4, 'monthly'], [5, 'weekly'], [12, 'weekly'], [34, 'monthly'], [338, 'yearly']]);
    assert.equal (model.retentionPreview (daily, { enabled: true, daily: 14, weekly: 8, monthly: 24, yearly: 10 }, now).ticks.length, 56);
    assert.equal (model.retentionPreview ({ ...schedule, frequency: 'monthly', monthdays: [1] }, { enabled: true, daily: 3, weekly: 0, monthly: 0, yearly: 0 }, now).oldest, 64);
    assert.deepEqual ([model.span (5), model.span (30), model.span (400), model.span (3700)], ['5 days', '4 weeks', '13 months', '10 years']);
});

test ('audit entries in words', async () => {
    const model = await load ('config-model');
    assert.deepEqual (['source.save', 'restore.cancel', 'index.run', 'session.failed', 'something.new', 'constructor.save'].map (model.auditAction),
        ['Saved source', 'Cancelled restore', 'Started index refresh', 'Sign-in failed', 'something.new', 'constructor.save']);
    assert.equal (model.auditDetail ({ created: true, admin: false, destinations: ['a', 'b'], removed: [], job: 'j1', extra: { n: 1 } }), 'created; destinations: a, b; job: j1; extra: {"n":1}');
    assert.deepEqual (['settings.save', 'check.run', 'download.cancel', 'repository.key-export', 'restore.download', 'restore.cleanup', 'notification.test', 'notification.failed'].map (model.auditAction),
        ['Saved settings', 'Started check', 'Cancelled download', 'Exported key', 'Downloaded', 'Removed old restores', 'Sent test notification', 'Notification failed']);
    assert.equal (model.auditDetail ({ results: [{ channel: 'email', ok: true }] }), 'results: {"channel":"email","ok":true}');
});

test ('the log kept in the page ends at whole lines, or inside one long line', async () => {
    const { capLog } = await load ('jobs-model');
    assert.deepEqual (capLog ('short\n', 10), { text: 'short\n', truncated: false });
    assert.deepEqual (capLog ('first line\nsecond\n', 10), { text: 'second\n', truncated: true });
    // No line break after the cut: the limit still holds.
    assert.deepEqual (capLog ('x'.repeat (30), 10), { text: 'x'.repeat (10), truncated: true });
});
