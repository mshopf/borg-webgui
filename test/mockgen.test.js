const { test, after } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs');
const os = require ('node:os');
const path = require ('node:path');
const zlib = require ('node:zlib');
const { execFile, spawn, spawnSync } = require ('node:child_process');
const { promisify } = require ('node:util');
const { runGenerator } = require ('../dist/bench/mockgen');
const { hash32 } = require ('../dist/bench/mock-random');
const { ALWAYS, FEW, ONCE, OFTEN } = require ('../dist/bench/mock-state');

const run = promisify (execFile);
const treeJs = path.resolve (__dirname, '../tree.js');
const mockgen = path.resolve (__dirname, '../dist/bench/mockgen.js');
const version = spawnSync ('borg', ['--version'], { encoding: 'utf8' });
const hasBorg1 = version.status === 0 && /^borg 1\./.test (version.stdout);

const root = fs.mkdtempSync (path.join (os.tmpdir (), 'mockgen-'));
after (() => fs.rmSync (root, { recursive: true, force: true }));
let dirs = 0;
const tempDir = () => { const dir = path.join (root, String (dirs++)); fs.mkdirSync (dir); return dir; };

// Small but complete: every space, ten archives, change counts raised so that structural operations happen.
const ARCHIVES = 10;
const SMALL = {
    S1: { scale: 0.01, changeScale: 0.02 },
    S2: { scale: 0.001, changeScale: 0.01 },
    S3: { scale: 0.0005, changeScale: 0.01 },
    S4: { scale: 0.0002, changeScale: 0.01 }
};
const generated = {};
/** Generates a space once (listings, change lists, truth) and keeps the state for the class checks. */
function space (id) {
    generated[id] ??= (async () => {
        const out = tempDir ();
        const truth = path.join (out, 'truth.jsonl');
        const { state, reports } = await runGenerator ({ space: id, seed: 7, archives: ARCHIVES, ...SMALL[id], out, changes: true, truth });
        return { out, truth, state, reports, names: reports.map (r => r.name) };
    }) ();
    return generated[id];
}

function readLines (file) {
    let data = fs.readFileSync (file);
    if (file.endsWith ('.gz')) data = zlib.gunzipSync (data);
    if (file.endsWith ('.zst')) data = zlib.zstdDecompressSync (data);
    return data.toString ('utf8').split ('\n').filter (line => line !== '').map (line => JSON.parse (line));
}
const fields = e => JSON.stringify ([e.type, e.mode, e.size, e.isomtime, e.linktarget]);
function listingMap (out, name) {
    const map = new Map ();
    for (const e of readLines (path.join (out, name + '.json'))) {
        assert.ok (!map.has (e.path), 'duplicate path ' + e.path);
        map.set (e.path, e);
    }
    return map;
}

test ('the same seed gives identical files, another seed another tree, and a run resumes from its checkpoint', async () => {
    const options = { space: 'S3', archives: 6, scale: 0.0003, changeScale: 0.01, changes: true };
    const a = tempDir (), b = tempDir (), c = tempDir (), d = tempDir ();
    await runGenerator ({ ...options, seed: 3, out: a, truth: path.join (a, 'truth') });
    await runGenerator ({ ...options, seed: 3, out: b, truth: path.join (b, 'truth') });
    await runGenerator ({ ...options, seed: 4, out: c });
    const files = fs.readdirSync (a).sort ();
    assert.equal (files.filter (f => /^S3-.*-030000\.json$/.test (f)).length, 6);
    assert.equal (files.filter (f => f.endsWith ('.changes.json')).length, 5);
    assert.deepEqual (fs.readdirSync (b).sort (), files);
    for (const file of files) assert.ok (fs.readFileSync (path.join (a, file)).equals (fs.readFileSync (path.join (b, file))), file);
    assert.ok (!fs.readFileSync (path.join (a, files[0])).equals (fs.readFileSync (path.join (c, files[0]))));

    // Crash after archive 3, then resume: the remaining archives equal the uninterrupted run.
    const checkpoint = path.join (d, 'checkpoints');
    const resumed = { ...options, seed: 3, out: d, checkpoint, truth: path.join (d, 'truth') };
    await assert.rejects (runGenerator (resumed, { afterArchive (report) { if (report.archive === 3) throw new Error ('crash'); } }), /crash/);
    assert.deepEqual (fs.readdirSync (checkpoint).sort (), ['ckpt-000002', 'ckpt-000003']);
    for (const file of fs.readdirSync (d)) if (file.startsWith ('S3-')) fs.rmSync (path.join (d, file));
    const { reports } = await runGenerator (resumed);
    assert.deepEqual (reports.map (r => r.archive), [4, 5, 6]);
    for (const file of fs.readdirSync (d).filter (f => f.startsWith ('S3-')).concat (['truth'])) {
        assert.ok (fs.readFileSync (path.join (a, file)).equals (fs.readFileSync (path.join (d, file))), file);
    }
    assert.deepEqual (fs.readdirSync (checkpoint).sort (), ['ckpt-000005', 'ckpt-000006']);
});

test ('every class file changes exactly as its class says; only class files are modified', async () => {
    for (const id of ['S1', 'S2', 'S3', 'S4']) {
        const { out, state, names } = await space (id);
        const modified = new Map ();
        for (const name of names.slice (1)) {
            for (const record of readLines (path.join (out, name + '.changes.json'))) {
                if (record.op === 'modify') modified.set (record.path, (modified.get (record.path) ?? 0) + 1);
            }
        }
        const expected = new Map ();
        const scheduled = new Map ();
        state.schedule.forEach (ids => { for (const e of ids) scheduled.set (e, (scheduled.get (e) ?? 0) + 1); });
        let oftenChanges = 0;
        for (let e = 0; e < state.count; e++) {
            const cls = state.cls[e];
            if (cls === ALWAYS) expected.set (e, ARCHIVES - 1);
            else if (cls === ONCE) { assert.equal (scheduled.get (e), 1); expected.set (e, 1); }
            else if (cls === FEW) {
                assert.ok (scheduled.get (e) >= 2 && scheduled.get (e) <= 5);
                expected.set (e, scheduled.get (e));
            } else if (cls === OFTEN) {
                let n = 0;
                for (let k = 2; k <= ARCHIVES; k++) if (hash32 (state.salt, e, k) / 2 ** 32 < state.oftenProbability (e)) n++;
                expected.set (e, n);
                oftenChanges += n;
            }
        }
        const sizes = state.classes;
        assert.equal ([...expected.keys ()].length, sizes.once + sizes.few + sizes.often + sizes.always, id);
        assert.ok (sizes.always >= 1 && sizes.once > 0, id);
        for (const [e, n] of expected) {
            assert.ok (state.visible (e), `${id}: class file ${e} must never be deleted`);
            assert.equal (modified.get (state.pathOf (e)) ?? 0, n, `${id}: changes of ${state.pathOf (e)}`);
            modified.delete (state.pathOf (e));
        }
        assert.deepEqual ([...modified.keys ()], [], `${id}: only class files are modified`);
        if (sizes.often > 0) {
            const rate = oftenChanges / sizes.often / (ARCHIVES - 1);
            assert.ok (rate > 0.03 && rate < 0.5, `${id}: often rate ${rate}`);
        }
    }
});

test ('applying the change list of archive k to listing k-1 gives listing k', async () => {
    const seen = { add: 0, modify: 0, delete: 0, dirDelete: 0, dirAdd: 0 };
    for (const id of ['S1', 'S2', 'S3', 'S4']) {
        const { out, names } = await space (id);
        let previous = listingMap (out, names[0]);
        for (let k = 2; k <= ARCHIVES; k++) {
            const current = listingMap (out, names[k - 1]);
            const applied = new Map (previous);
            const records = readLines (path.join (out, names[k - 1] + '.changes.json'));
            let deleting = true;
            for (const record of records) {
                seen[record.op]++;
                if (record.op === 'delete') {
                    assert.ok (deleting, 'deletes come first');
                    assert.ok (applied.has (record.path), `${id} #${k}: deleted path existed: ${record.path}`);
                    applied.delete (record.path);
                    if (record.type === 'd') {
                        seen.dirDelete++;
                        for (const p of [...applied.keys ()]) if (p.startsWith (record.path + '/')) applied.delete (p);
                    }
                } else {
                    deleting = false;
                    const parent = record.path.slice (0, record.path.lastIndexOf ('/'));
                    assert.ok (applied.has (parent), `${id} #${k}: parent precedes ${record.path}`);
                    assert.equal (applied.has (record.path), record.op === 'modify', `${id} #${k}: ${record.op} ${record.path}`);
                    if (record.type === 'd') seen.dirAdd++;
                    applied.set (record.path, { ...record, op: undefined });
                }
            }
            assert.equal (applied.size, current.size, `${id} #${k}: entry count`);
            for (const [p, e] of current) assert.equal (fields (applied.get (p) ?? {}), fields (e), `${id} #${k}: ${p}`);
            previous = current;
        }
    }
    for (const [op, n] of Object.entries (seen)) assert.ok (n > 0, 'change lists contain ' + op);
});

test ('the truth file agrees with the listings, and tree.js builds the same histories', async () => {
    let allGaps = 0;
    for (const id of ['S1', 'S2', 'S3', 'S4']) {
        const { out, truth, names } = await space (id);
        const [header, ...records] = readLines (truth);
        assert.deepEqual (header.archives, names);
        assert.ok (records.length >= 100, `${id}: truth sample size ${records.length}`);
        const listings = names.map (name => listingMap (out, name));
        let gaps = 0, gone = 0, deep = 0, versioned = 0;
        for (const record of records) {
            const archives = [], versions = [];
            let last;
            listings.forEach ((listing, i) => {
                const e = listing.get (record.path);
                if (e === undefined) return;
                assert.equal (e.type, record.type, record.path);
                const k = i + 1;
                // tree.js keeps size and mtime of files, only the target of links.
                const meta = record.type === 'd' ? null : JSON.stringify (e.type === '-' ? [e.size, Date.parse (e.isomtime + 'Z'), null] : [null, null, e.linktarget]);
                if (record.type === 'd' ? archives.at (-1) !== k - 1 : last === undefined || meta !== last) versions.push (k);
                archives.push (k);
                last = meta;
            });
            assert.deepEqual (record.archives, archives, `${id}: presence of ${record.path}`);
            assert.deepEqual (record.versions, versions, `${id}: versions of ${record.path}`);
            if (record.type !== 'd') assert.equal (JSON.stringify ([record.size, record.mtime, record.link]), last, `${id}: latest metadata of ${record.path}`);
            if (archives.length > 1 && archives.at (-1) - archives[0] + 1 > archives.length) gaps++;
            if (archives.at (-1) < ARCHIVES) gone++;
            if (record.path.split ('/').length >= 5) deep++;
            if (versions.length > 1) versioned++;
        }
        assert.ok (gone > 0 && deep > 0 && versioned > 0, `${id}: truth covers deleted (${gone}), deep (${deep}), changed (${versioned})`);
        allGaps += gaps;

        // tree.js (-p: in-memory build and print) sees the same presence, version starts and latest metadata.
        const built = spawnSync (process.execPath, [treeJs, '-s', '-c', '-p', 'x-data-tree.bin', ...names.map (n => '+' + n + '.json')], { cwd: out, encoding: 'utf8', maxBuffer: 1 << 30 });
        assert.equal (built.status, 0, built.stderr);
        assert.doesNotMatch (built.stderr, /^\*/m);
        const split = built.stdout.indexOf ('\n]\n');
        const tree = JSON.parse (built.stdout.slice (split + 3));
        assert.deepEqual (JSON.parse (built.stdout.slice (0, split + 2)), [null, ...names.map (n => n.slice (3))]);
        for (const record of records) {
            const parts = record.path.split ('/');
            let node = tree;
            parts.forEach ((part, i) => { node = node?.c?.[(i < parts.length - 1 || record.type === 'd' ? '/' : '') + part]; });
            assert.ok (node, `${id}: tree.js has ${record.path}`);
            assert.deepEqual (node.a.map (Math.abs), record.archives, record.path);
            if (record.type !== 'd') {
                assert.deepEqual (node.a.filter (a => a < 0).map (a => -a), record.versions, record.path);
                assert.equal (node.s ?? null, record.size); assert.equal (node.t ?? null, record.mtime); assert.equal (node.l ?? null, record.link);
            }
        }
    }
    assert.ok (allGaps > 0, 'the truth covers re-created entries');
});

test ('listings are depth first: a directory precedes its contents and is never re-entered; tree.js -i accepts them', async () => {
    for (const id of ['S1', 'S2', 'S3', 'S4']) {
        const { out, names, state } = await space (id);
        for (const name of names) {
            const entries = readLines (path.join (out, name + '.json'));
            assert.equal (entries[0].path, state.rootName);
            assert.equal (entries[0].type, 'd');
            const stack = [entries[0].path];
            const done = new Set ();
            for (const e of entries.slice (1)) {
                const parent = e.path.slice (0, e.path.lastIndexOf ('/'));
                while (stack.length > 0 && stack.at (-1) !== parent) done.add (stack.pop ());
                assert.ok (stack.length > 0, `${name}: ${e.path} follows its directory`);
                assert.ok (!done.has (e.path), `${name}: ${e.path} listed once`);
                if (e.type === 'd') stack.push (e.path);
                assert.ok (Buffer.byteLength (e.path) <= 4095, e.path);
                assert.ok (Buffer.byteLength (e.path.slice (parent.length + 1)) <= 255, e.path);
            }
        }
    }
    // Incremental bOt builds rely on the order most (they write a directory when the listing leaves it).
    const { out, names } = await space ('S3');
    for (const name of names.slice (0, 4)) {
        const built = spawnSync (process.execPath, [treeJs, '-s', '-c', '-i', 'i-data-tree.bin', '+' + name + '.json'], { cwd: out, encoding: 'utf8' });
        assert.equal (built.status, 0, built.stderr);
        assert.doesNotMatch (built.stderr, /^\*/m);
    }
});

test ('the spaces have their characteristic edge cases', async () => {
    const all = {};
    for (const id of ['S1', 'S2', 'S3', 'S4']) {
        const { out, names } = await space (id);
        const entries = readLines (path.join (out, names.at (-1) + '.json'));
        const name = e => e.path.slice (e.path.lastIndexOf ('/') + 1);
        const width = new Map ();
        for (const e of entries) { const p = e.path.slice (0, e.path.lastIndexOf ('/')); width.set (p, (width.get (p) ?? 0) + 1); }
        const dirs = new Set (entries.filter (e => e.type === 'd').map (e => e.path));
        all[id] = {
            maxPath: Math.max (...entries.map (e => Buffer.byteLength (e.path))),
            maxName: Math.max (...entries.map (e => Buffer.byteLength (name (e)))),
            maxDepth: Math.max (...entries.map (e => e.path.split ('/').length)),
            links: entries.filter (e => e.type === 'l').map (e => Buffer.byteLength (e.linktarget)),
            empty: [...dirs].filter (d => !width.has (d)).length,
            utf8: entries.some (e => /[^\x00-\x7f]/.test (e.path)),
            odd: entries.filter (e => /[\n\t"\\]|\s$/.test (name (e))).length,
            widest: Math.max (...width.values ())
        };
    }
    assert.equal (all.S3.maxPath, 4095);
    for (const id of ['S1', 'S2', 'S3', 'S4']) {
        assert.equal (all[id].maxName, 255, id);
        assert.ok (all[id].empty > 0, id + ' has empty directories');
        assert.ok (Math.max (...all[id].links) === 4095 && Math.min (...all[id].links) === 1, id + ' has 1..4095-byte link targets');
    }
    assert.ok (all.S3.utf8 && all.S3.odd > 0 && all.S3.maxDepth > 20);
    assert.ok (all.S1.maxDepth <= 6 && all.S4.maxDepth <= 6 && all.S2.maxDepth <= 15 && all.S3.maxDepth <= 30);
    assert.ok (all.S4.widest >= 0.9 * 200_000 * SMALL.S4.scale, 'S4 has very wide directories');
});

test ('the CLI compresses, describes, measures and waits for the consumer (--keep)', async () => {
    const { out, names } = await space ('S1');
    const cli = (...args) => run (process.execPath, [mockgen, '--space', 'S1', '--seed', '7', '--archives', '3', '--scale', '0.01', '--change-scale', '0.02', '--quiet', ...args]);
    for (const compress of ['gz', 'zst']) {
        const dir = tempDir ();
        await cli ('--archives', String (ARCHIVES), '--out', dir, '--changes', '--compress', compress);
        for (const name of [names[0], names[1], names[1] + '.changes']) {
            assert.deepEqual (readLines (path.join (dir, `${name}.json.${compress}`)), readLines (path.join (out, name + '.json')), name);
        }
    }

    const described = JSON.parse ((await cli ('--describe')).stdout);
    assert.equal (described.files, 1000);
    assert.ok (described.classes.always >= 1 && described.changes.budget > 0);
    const measured = JSON.parse ((await cli ('--throughput', '--archives', '2')).stdout);
    assert.ok (measured.encode.linesPerSecond > 0 && measured.bytesPerEntry.arrays > 10 && measured.archives.length === 2);

    // A consumer that takes one listing at a time: the generator never has two listings waiting.
    const dir = tempDir ();
    const child = spawn (process.execPath, [mockgen, '--space', 'S1', '--seed', '7', '--archives', '4', '--scale', '0.01', '--out', dir, '--keep', '1', '--quiet'], { stdio: 'ignore' });
    const exited = new Promise (resolve => { child.on ('exit', resolve); });
    const consumed = [];
    let running = true;
    exited.then (() => { running = false; });
    while (running || fs.readdirSync (dir).some (f => f.endsWith ('.json'))) {
        const listings = fs.readdirSync (dir).filter (f => /^S1-.*\.json$/.test (f));
        assert.ok (listings.length <= 1, 'at most one listing waits: ' + listings);
        for (const file of listings) {
            assert.equal (readLines (path.join (dir, file)).length > 0, true);
            consumed.push (file);
            fs.rmSync (path.join (dir, file));
        }
        await new Promise (resolve => { setTimeout (resolve, 20); });
    }
    assert.equal (await exited, 0);
    assert.deepEqual (consumed, names.slice (0, 4).map (n => n + '.json'));
});

test ('a materialized S2 tree backed up by Borg 1 gives the same bOt as the generated listings', { skip: hasBorg1 ? false : 'Borg 1 is required' }, async () => {
    const dir = tempDir ();
    const data = path.join (dir, 'data'), listings = path.join (dir, 'listings'), repo = path.join (dir, 'repo');
    const env = { ...process.env, BORG_BASE_DIR: dir, BORG_UNKNOWN_UNENCRYPTED_REPO_ACCESS_IS_OK: 'yes', LC_ALL: 'C.UTF-8', BORG_WEBGUI_INDEX_REPO: repo };
    await run ('borg', ['init', '--encryption=none', repo], { env });
    const names = [];
    await runGenerator ({ space: 'S2', seed: 5, archives: 4, scale: 0.0002, changeScale: 0.005, out: listings, changes: true, materialize: data }, {
        async afterArchive (report) {
            await run ('borg', ['create', '--noxattrs', repo + '::' + report.name, 'projects'], { env, cwd: data });
            names.push (report.name);
        }
    });
    const tree = async (file, sources) => {
        await run (process.execPath, [treeJs, '-s', '-c', '-m', file, ...sources], { env, cwd: dir, maxBuffer: 1 << 28 });
        return (await run (process.execPath, [treeJs, '-p', file], { env, cwd: dir, maxBuffer: 1 << 28 })).stdout;
    };
    const fromBorg = await tree ('borg-data-tree.bin', names.map (n => '+' + n));
    const fromListings = await tree ('mock-data-tree.bin', names.map (n => '+listings/' + n + '.json'));
    assert.ok (fromBorg.length > 10_000);
    assert.equal (fromBorg, fromListings);
});
