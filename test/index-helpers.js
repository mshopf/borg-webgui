// Shared helpers of the restore-index tests: a seeded random filesystem that changes between archives,
// its listings in Borg order, change lists between listings, and tree.js runs.
const assert = require ('node:assert/strict');
const fs = require ('node:fs');
const path = require ('node:path');
const { spawnSync } = require ('node:child_process');

const ROOT = path.resolve (__dirname, '..');
const TREE_JS = path.join (ROOT, 'tree.js');
const CLI = path.join (ROOT, 'dist/index-cli.js');

function random (seed) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul (t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul (t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    next.int = n => Math.floor (next () * n);
    next.pick = list => list[Math.floor (next () * list.length)];
    next.chance = p => next () < p;
    return next;
}

// Names with spaces, UTF-8 (combining marks, CJK, astral characters), integer-like names (JavaScript orders
// them first in objects), dots and long names. Names tree.js cannot store (`constructor`, `__proto__`, …) are left out.
const NAMES = ['a', 'b', 'c', 'dir', 'Docs', 'x y', 'ünïcödé', '日本語', '😀 smile', '10', '9', '0', 'z.txt', '.hidden',
    'long-' + 'n'.repeat (80), ' lead', 'trail ', 'a-b_c', 'ｚ', 'é', 'Ä', 'mail', 'cur', 'new', 'tmp', 'x', 'y', 'q.log'];

function isoTime (ms) { return new Date (ms).toISOString ().slice (0, -1) + '123'; }

/** A filesystem: path → { type: 'd' | '-' | 'l', size, mtime, link }. */
// `flat`: top-level files only, with top-level directories that come and go, so that the root's history
// keeps positive entries (archives in which no top-level entry started a version).
class FuzzFs {
    constructor (seed, { flat = false } = {}) {
        this.r = random (seed);
        this.flat = flat;
        this.entries = new Map ();
        this.graveyard = new Map ();
        this.salt = seed;
        for (let i = 0; i < 12 + this.r.int (20); i++) this.addFile ();
        if (!flat) for (let i = 0; i < 2; i++) this.addDir (this.randomDir (), true);
    }
    snapshot () { return new Map (this.entries); }
    restore (snapshot) { this.entries = new Map (snapshot); }
    dirs () { return ['', ...[...this.entries].filter (([, e]) => e.type === 'd').map (([p]) => p)]; }
    nonDirs () { return [...this.entries].filter (([, e]) => e.type !== 'd').map (([p]) => p); }
    randomDir () { return this.r.pick (this.dirs ()); }
    meta (type) {
        if (type === 'l') return { type, link: this.r.chance (0.2) ? '' : '../target/' + this.r.pick (NAMES) };
        const size = this.r.chance (0.05) ? 2 ** 40 + this.r.int (1000) : this.r.int (5000);
        return { type: '-', size, mtime: Date.UTC (2020, 0, 1) + this.r.int (5 * 365 * 86400) * 1000 };
    }
    free (parent) {
        for (let i = 0; i < 20; i++) {
            const name = this.r.pick (NAMES) + (this.r.chance (0.3) ? String (this.r.int (5)) : '');
            const full = parent === '' ? name : parent + '/' + name;
            if (!this.entries.has (full)) return full;
        }
        return null;
    }
    addDir (parent, deep = false) {
        if (this.flat && parent === '') return null;
        let full = this.free (parent);
        if (!full) return null;
        this.entries.set (full, { type: 'd' });
        if (deep) {
            for (let depth = 0; depth < 2 + this.r.int (5); depth++) {
                const next = this.free (full);
                if (!next) break;
                this.entries.set (next, { type: 'd' });
                full = next;
            }
            this.entries.set (full + '/deep file', this.meta ('-'));
        }
        return full;
    }
    addFile (parent = this.flat ? '' : this.randomDir ()) {
        if (!this.flat && this.r.chance (0.3)) parent = this.addDir (parent) ?? parent;
        const full = this.free (parent);
        if (full) this.entries.set (full, this.meta (this.r.chance (0.15) ? 'l' : '-'));
    }
    subtree (dir) { return [...this.entries.keys ()].filter (p => p === dir || p.startsWith (dir + '/')); }
    deleteSubtree (dir) {
        const removed = this.subtree (dir).map (p => [p, this.entries.get (p)]);
        for (const [p] of removed) this.entries.delete (p);
        this.graveyard.set ('tree:' + dir, removed);
    }
    // One backup later: modifications, deletions, additions, re-creations, subtree changes.
    step () {
        const r = this.r;
        // A flat tree changes rarely, so that some archives have no top-level change at all.
        const rate = this.flat ? 0.2 : 1;
        for (const p of this.nonDirs ()) {
            const e = this.entries.get (p);
            if (r.chance (0.12 * rate)) this.entries.set (p, e.type === '-' && r.chance (0.3) ? { ...e, mtime: e.mtime + 1000 } : this.meta (e.type));
            else if (r.chance (0.03 * rate)) this.entries.set (p, this.meta (e.type === '-' ? 'l' : '-'));
            else if (r.chance (0.06 * (this.flat ? 2 : 1))) { this.graveyard.set (p, e); this.entries.delete (p); }
        }
        for (let i = this.flat ? (r.chance (0.3) ? 1 : 0) : r.int (5); i > 0; i--) this.addFile ();
        for (const [key, value] of [...this.graveyard]) {
            if (!r.chance (this.flat ? 0.35 : 0.15)) continue;
            this.graveyard.delete (key);
            if (key.startsWith ('tree:')) {
                for (const [p, e] of value) if (!this.entries.has (p) && (p.lastIndexOf ('/') < 0 || this.entries.get (p.slice (0, p.lastIndexOf ('/')))?.type === 'd' || value.some (([q]) => q === p.slice (0, p.lastIndexOf ('/'))))) this.entries.set (p, e);
                continue;
            }
            const parent = key.lastIndexOf ('/') < 0 ? '' : key.slice (0, key.lastIndexOf ('/'));
            if (parent !== '' && this.entries.get (parent)?.type !== 'd') continue;
            if (this.entries.has (key)) continue;
            this.entries.set (key, r.chance (0.5) ? value : this.meta (value.type));
        }
        if (this.flat) {
            for (const dir of this.dirs ()) if (dir !== '' && r.chance (0.7)) this.deleteSubtree (dir);
            if (r.chance (0.15)) {
                const dir = 'top' + r.int (3);
                if (!this.entries.has (dir)) { this.entries.set (dir, { type: 'd' }); this.entries.set (dir + '/f', this.meta ('-')); }
            }
            return;
        }
        const dirs = this.dirs ().filter (d => d !== '');
        if (dirs.length && r.chance (0.25)) this.deleteSubtree (r.pick (dirs));
        if (r.chance (0.2)) this.addDir (this.randomDir (), true);
        if (r.chance (0.15)) this.addDir (this.randomDir ());
        if (dirs.length && r.chance (0.08)) {
            // A directory replaced by a file of the same name.
            const dir = r.pick (dirs);
            if (this.entries.has (dir)) { this.deleteSubtree (dir); this.entries.set (dir, this.meta ('-')); }
        }
    }
    order (name, parent) {
        let h = this.salt ^ 0x9e3779b9;
        for (const ch of parent + '/' + name) h = Math.imul (h ^ ch.codePointAt (0), 0x01000193);
        return h >>> 0;
    }
    // Borg order: a directory, then its contents depth first; scandir-like child order. Some archives leave out
    // directory entries (implicit directories) or contain other types (fifos).
    listing () {
        const r = this.r;
        const implicit = r.chance (0.15);
        const children = new Map ([['', []]]);
        for (const p of this.entries.keys ()) {
            const parent = p.lastIndexOf ('/') < 0 ? '' : p.slice (0, p.lastIndexOf ('/'));
            if (!children.has (parent)) children.set (parent, []);
            children.get (parent).push (p);
        }
        const lines = [{ type: 'd', path: '.' }];
        const visit = dir => {
            const list = (children.get (dir) ?? []).slice ().sort ((a, b) => this.order (a, dir) - this.order (b, dir));
            for (const p of list) {
                const e = this.entries.get (p);
                if (e.type === 'd') {
                    const hasChildren = (children.get (p) ?? []).length > 0;
                    if (!(implicit && hasChildren && r.chance (0.5))) lines.push ({ type: 'd', mode: 'drwxr-xr-x', path: p, size: 0, isomtime: isoTime (Date.UTC (2021, 0, 1)), linktarget: '' });
                    visit (p);
                } else if (e.type === '-') lines.push ({ type: '-', mode: '-rw-r--r--', path: p, size: e.size, isomtime: isoTime (e.mtime), linktarget: '' });
                else lines.push ({ type: 'l', mode: 'lrwxrwxrwx', path: p, size: e.link.length, isomtime: isoTime (Date.UTC (2022, 0, 1)), linktarget: e.link });
            }
            if (r.chance (0.05)) lines.push ({ type: 'p', path: (dir === '' ? '' : dir + '/') + 'fifo' });
        };
        visit ('');
        return lines;
    }
}

/** What an archive contains for the index: explicit entries plus the parent directories of every item. */
function effective (lines) {
    const result = new Map ();
    for (const line of lines) {
        if (line.path === '.') continue;
        const parts = line.path.split ('/');
        for (let i = 1; i < parts.length; i++) {
            const dir = parts.slice (0, i).join ('/');
            if (!result.has ('/' + dir)) result.set ('/' + dir, { op: 'add', type: 'd', path: dir });
        }
        if (line.type === 'd') result.set ('/' + line.path, { op: 'add', type: 'd', path: line.path });
        else if (line.type === '-' || line.type === 'l') result.set (line.path, { type: line.type, path: line.path, size: line.size, isomtime: line.isomtime, linktarget: line.linktarget });
    }
    return result;
}
function sameMeta (a, b) {
    if (a.type !== b.type) return false;
    if (a.type === 'd') return true;
    if (a.type === '-') return a.size === b.size && Date.parse (a.isomtime + 'Z') === Date.parse (b.isomtime + 'Z');
    return a.linktarget === b.linktarget;
}
/** Change list from listing `base` (or nothing) to `lines`; `collapse` lists a deleted directory once. */
function changeList (base, lines, collapse) {
    const before = base ? effective (base) : new Map ();
    const after = effective (lines);
    const records = [];
    const deletedDirs = [];
    for (const [key, entry] of before) {
        if (after.has (key)) continue;
        if (collapse && deletedDirs.some (dir => entry.path.startsWith (dir + '/'))) continue;
        if (entry.type === 'd') deletedDirs.push (entry.path);
        records.push ({ op: 'delete', path: entry.path, type: entry.type });
    }
    for (const [key, entry] of after) {
        const old = before.get (key);
        if (!old) records.push ({ ...entry, op: 'add' });
        else if (!sameMeta (old, entry)) records.push ({ ...entry, op: 'modify' });
    }
    return records;
}

function writeLines (file, lines) {
    fs.writeFileSync (file, lines.map (line => JSON.stringify (line)).join ('\n') + '\n');
}
function treeJs (cwd, ...args) {
    const result = spawnSync (process.execPath, [TREE_JS, ...args], { cwd, encoding: 'utf8' });
    assert.equal (result.status, 0, result.stderr);
    return result;
}
function cli (cwd, ...args) {
    const result = spawnSync (process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
    return { status: result.status, stderr: result.stderr, json: result.stdout ? JSON.parse (result.stdout) : null };
}
function archiveName (index) {
    return new Date (Date.UTC (2024, 0, 1) + index * 86400000).toISOString ().slice (0, 10) + '-120000';
}

/**
 * The same archives in tree.js -i (bOt) and every SQLite variant: sq1, sq2 from full listings and sq2d from
 * change lists against the latest archive in the index (a full listing where a change list cannot be applied).
 */
class Fleet {
    constructor (dir) {
        const { SqliteBuilder } = require ('../dist/index/sqlite-builder');
        const { SqliteReader } = require ('../dist/index/sqlite-reader');
        this.dir = dir;
        this.botFile = path.join (dir, 'fleet-data-tree.bin');
        this.builders = {}; this.readers = {};
        for (const [name, schema] of [['sq1', 'v1'], ['sq2', 'v2'], ['sq2d', 'v2']]) {
            this.builders[name] = SqliteBuilder.open (path.join (dir, name + '.sqlite'), { schema });
            this.readers[name] = SqliteReader.open (path.join (dir, name + '.sqlite'));
        }
        this.listings = new Map ();
        this.live = [];
        this.fallbacks = 0;
    }
    async add (name, lines, collapse = false) {
        const { ChangeListIncompleteError } = require ('../dist/index/sqlite-builder');
        const file = path.join (this.dir, name + '.json');
        writeLines (file, lines);
        this.listings.set (name, lines);
        const base = this.live[this.live.length - 1];
        treeJs (this.dir, '-c', '-i', this.botFile, '+' + name + '.json');
        await this.builders.sq1.addArchive ({ name }, { kind: 'file', path: file });
        await this.builders.sq2.addArchive ({ name }, { kind: 'file', path: file });
        const changes = changeList (base && this.listings.get (base), lines, collapse).map (rec => ({ op: rec.op, type: rec.type, path: rec.path, size: rec.size,
            mtime: rec.type === '-' ? Date.parse (rec.isomtime + 'Z') : undefined, link: rec.type === 'l' ? rec.linktarget : undefined }));
        let incomplete = false;
        try {
            await this.builders.sq2d.addArchiveFromChanges ({ name }, { kind: 'entries', entries: changes }, { base });
        } catch (error) {
            // Metadata a removal of the latest archive cleared is not in a change list: use the full listing.
            if (!(error instanceof ChangeListIncompleteError)) throw error;
            incomplete = true;
            this.fallbacks++;
            await this.builders.sq2d.addArchive ({ name }, { kind: 'file', path: file });
        }
        this.live.push (name);
        return { incomplete };
    }
    async remove (name) {
        this.live.splice (this.live.indexOf (name), 1);
        treeJs (this.dir, '-i', this.botFile, '-' + name);
        for (const builder of Object.values (this.builders)) await builder.removeArchive (name);
    }
    /** Every response of tree.js's index; asserts that every SQLite variant answers the same. Returns the bOt dump. */
    async check (label, { skip = [] } = {}) {
        const { BotReader } = require ('../dist/index/bot-reader');
        const { dumpIndex, diffDumps } = require ('../dist/index/compare');
        const bot = await BotReader.open (this.botFile);
        let expected;
        try { expected = await dumpIndex (bot, 3); }
        finally { await bot.close (); }
        for (const [name, reader] of Object.entries (this.readers)) {
            if (skip.includes (name)) continue;
            const differences = diffDumps (expected, await dumpIndex (reader, 3));
            assert.deepEqual (differences, [], `${label}: ${name} differs from tree.js -i\n${JSON.stringify (differences, null, 1).slice (0, 3000)}`);
        }
        return expected;
    }
    async close () {
        for (const builder of Object.values (this.builders)) await builder.close ();
        for (const reader of Object.values (this.readers)) await reader.close ();
    }
}

function file (path, size = 1, day = 1) { return { type: '-', path, size, isomtime: `2024-01-0${day}T12:00:00.000000` }; }
function tempDir (t, prefix) {
    const dir = fs.mkdtempSync (path.join (require ('node:os').tmpdir (), prefix));
    t.after (() => fs.rmSync (dir, { recursive: true, force: true }));
    return dir;
}

module.exports = { ROOT, TREE_JS, CLI, random, FuzzFs, Fleet, effective, changeList, writeLines, treeJs, cli, archiveName, file, tempDir };
