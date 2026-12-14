const fs       = require ('fs');
const bz2      = require ('unbzip2-stream');
const readline = require ('node:readline');
const cp       = require ('child_process');
const fs_p     = require ('node:fs').promises;
const stream_p = require ('node:stream').promises;
const DBuffer  = require ('./dbuffer');
const path     = require ('node:path');
const jsonConfig = path.resolve (process.env.BORG_WEBGUI_CONFIG_DIR ?? './etc', 'server.json');
// Seconds Borg waits for a lock held by another program; the server passes its setting.
const lock_wait = process.env.BORG_WEBGUI_LOCK_WAIT ?? '600';
// The server passes the repository in BORG_WEBGUI_INDEX_REPO; a server.json from before the migration still names one.
const config = fs.existsSync (jsonConfig) ? JSON.parse (fs.readFileSync (jsonConfig, 'utf8')) : {};

// parse config data
config._data = Object.create (null);
for (var e of config.data ?? []) {
    const name = e.file.match (/^(.*\/)?([^/]*)-data-tree.bin$/) ?.[2];
    if (name == null || name == '') {
        console.error (`* configuration of ${e.file} does not match file pattern`);
    } else {
        config._data [name] = e;
    }
}

// walk tree structure
// unused, just kept for reference purposes
function walk_tree (tree, path, level=0) {
    var ar = "";
    for (const e of tree.a) {
        ar += " "+e;
    }
    console.log ("walk: " + path +
                 " ["+ar.trimStart()+"]" +
                 (tree.s ? " Size "+tree.s+" Time "+tree.t : "") +
                 (tree.l ? " Link "+tree.l : ""));
    if (tree.c !== undefined) {
        for (const e in tree.c) {
            walk_tree (tree.c[e], path + '/' + (e[0] === '/' ? e.slice(1) : e), level+1);
        }
    }
}

// update directory entries
function consolidate_dirs (tree) {
    if (tree.c == null) {
        return tree.a;
    }
    // TODO? creates directory data afresh - reuse known data?
    var ar = [...tree.a];
    // Logic:
    // Unite all entries below this directory.
    // Negative entries mean changes, they win over positive entries
    var count = 0, sumsize = 0;
    for (const e in tree.c) {
        var sub = consolidate_dirs (tree.c[e]);
        // count # of elements (dirs and files)
        if (tree.c[e].C !== undefined) {
            count += tree.c[e].C;
        }
        count++;
        // sum up sizes; S (maxsumsize) for dirs, s (size) for files
        if (tree.c[e].S !== undefined) {
            sumsize += tree.c[e].S;
        } else if (tree.c[e].s !== undefined) {
            sumsize += tree.c[e].s;
        }
        var new_ar = [];
        // i: index over new entries, j: index over old current entries
        for (var i = 0, j = 0; i < sub.length; i++) {
            // Push entries already there before new one
            while (Math.abs (Math.abs(ar[j]) < Math.abs (sub[i]))) {
                new_ar.push (ar[j++]);
            }
            if (ar[j] === sub[i]) {
                // New is the same, advance both indices
                new_ar.push (ar[j++]);
            } else if (ar[j] === -sub[i]) {
                // New is the same, with different sign, advance both indices,
                // push negative entry (negative wins over positive)
                new_ar.push (- Math.abs (ar[j++]));
            } else {
                // Gap in current list, don't advance index
                new_ar.push (sub[i]);
            }
        }
        // Push all left over indices from current list
        while (ar[j] !== undefined) {
            new_ar.push (ar[j++]);
        }
        ar = new_ar;
    }
    // save largest number / size
    tree.C = tree.C > count   ? tree.C : count;  // always false for tree.C undefined
    tree.S = tree.S > sumsize ? tree.S : sumsize;
    tree.a = ar;
    return ar;
}

// remove an archive in one tree level
function remove_archive (tree, nr) {
    for (const i in tree.a) {
        // Logic:
        // Find first entry with |nr| or higher
        // Action depends on situation:
        if (tree.a[i] === nr) {
            // Found +nr -> remove and move follwing numbers up
            tree.a.splice (i, 1);
            for (var j = i; j < tree.a.length; j++) {
                tree.a[j] = Math.sign (tree.a[j]) * (Math.abs (tree.a[j]) - 1);
            }
            break;
        } else if (tree.a[i] === -nr) {
            // Found -nr -> remove and move follwing numbers up
            // If the following archive number is positive,
            // it has to be negated to conclude that following archive
            // is the first with new content
            // If there is no update of dates (s/t/l), i.e. no
            // numbers beyond this entry, nuke s/t/l
            tree.a.splice (i, 1);
            for (var j = i; j < tree.a.length; j++) {
                tree.a[j] = Math.sign (tree.a[j]) * (Math.abs (tree.a[j]) - 1);
            }
            if (i < tree.a.length) {
                if (tree.a[i] > 0) {
                    tree.a[i] = -tree.a[i];
                }
            } else {
                tree.s = tree.t = tree.l = undefined;
            }
            break;
        } else if (Math.abs (tree.a[i]) > nr) {
            // Found a higher number -> move follwing numbers up
            for (var j = i; j < tree.a.length; j++) {
                tree.a[j] = Math.sign (tree.a[j]) * (Math.abs (tree.a[j]) - 1);
            }
            break;
        }
    }
}

// recursivelly remove an archive
function remove_full_archive (tree, nr) {
    remove_archive (tree, nr);
    // recurse
    if (tree.c !== undefined) {
        for (const e in tree.c) {
            remove_full_archive (tree.c[e], nr);
        }
    }
}

// incrementally remove an archive
async function remove_archive_incr (tree, nr, input_db, output_db) {
    remove_archive (tree, nr);
    // Have to write depth first, to know offsets of children
    if (tree.c !== undefined) {
        const keys = Object.keys (tree.c) .sort();
        for (var e of keys) {
            // tree.c[e].o contains offset to element in input_db
            tree.c[e] = await input_db.read_tree (tree.c[e].o);
            await remove_archive_incr (tree.c[e], nr, input_db, output_db);
            // tree.c[e].o now contains offset to element in output_db
        }
    }
    await output_db.write_tree (tree);
    if (tree.c !== undefined) {
        tree.c = null;      // this has been processed (required for incremental remove)
    }
}


async function read_tree (archivename, file, archive, tree, _find_tree, _add_tree, _add_node) {

    var stream, child_promise;
    if (file.match (/(\.json|\.bz2)$/)) {
        stream = fs.createReadStream (file);
        if (file.slice (-4) === ".bz2") {
            stream = stream.pipe (bz2());
        }
    } else {
        const repo = process.env.BORG_WEBGUI_INDEX_REPO ?? config._data[archivename]?.borg_repo ?? config.borg_repo;
        const cmdargs = ['list', '--lock-wait', lock_wait, '--format', '"{type} {path} {size} {isomtime}"', '--json-lines', repo+'::'+file];
        console.error ('borg ' + cmdargs.join (' '));
        const child = cp.spawn ('borg', cmdargs, { stdio: ['ignore', 'pipe', 'inherit'] });
        child_promise = new Promise ( (resolve, reject) => {
            child.on ('close', resolve);
        });
        stream = child.stdout;
    }

    const rl = readline.createInterface ({
        input: stream,
        output: null,
        terminal: false
    });

    var last_tree = tree;
    var last_path = '';

    var last_line;
    for await (const line of rl) {
        last_line = line;
        const obj = JSON.parse (line);
        if (obj.path === '.') {
            continue;
        }
        try {
            const path = "/" + obj.path;
            const last_index = path.lastIndexOf ('/');
            const check_path = path.slice (0, last_index);
            if (last_path !== check_path) {
                // There has been a dir entry missing in input (shouldn't occur), or we switched directory level
                last_tree = await _find_tree (tree, check_path, archive);
                last_path = check_path;
            }
            // directory entry?
            if (obj.type === 'd') {
                const dir_name = path.slice (last_index);
                last_path = path;
                last_tree = await _add_tree (last_tree, dir_name, archive);
                continue;
            }
            // Something different - create entries as necessary
            const entry = path.slice (last_index+1);
            var node;
            if (obj.type === '-') {
                node = { a: undefined, s: obj.size, t: Date.parse (obj.isomtime+'Z'), l: undefined, o: undefined };
            } else if (obj.type === 'l') {
                node = { a: undefined, s: undefined, t: undefined, l: obj.linktarget, o: undefined };
            } else {
                console.error (line);
                continue;
            }
            await _add_node (last_tree, entry, archive, node);
        } catch (e) {
            console.error ('* '+e.message+' for path '+obj.path);
            if (flags_strict) {
                throw e;
            }
        }
    }

    if (child_promise !== undefined) {
        const exitCode = await child_promise;
        if (exitCode) {
            throw new Error (`subprocess error exit ${exitCode}`);
        }
    }

    return tree;
}

// add a full archive to in-memory tree
async function add_full_archive (archivename, file, name, tree) {
    await read_tree (archivename, file, archives.length, tree, find_tree, add_tree, add_node);
    archives.push (name);

    // find and create subdirectory entries
    function find_tree (tree, path, archive) {
        const p = path.split ('/');
        var t = tree;
        for (const e of p) {
            if (e === '') {
                continue;
            }
            t = add_tree (t, '/'+e, archive);
        }
        return t;
    }

    // create / set directory entry
    function add_tree (t, entry, archive) {
        if (t.c[entry] === undefined) {
            t.c[entry] = { a: [], c: Object.create (null) };
        }
        if (!t.c[entry].a.some (a => Math.abs (a) === archive)) t.c[entry].a.push (-archive);
        return t.c[entry];
    }

    // create a node
    function add_node (t, e, archive, n) {
        if (t.c[e] === undefined) {
            n.a = [ -archive ];
            t.c[e] = n;
        } else {
            const oldnode = t.c[e];
            t.c[e] = n;
            n.a = oldnode.a;
            const last_a = oldnode.a[oldnode.a.length-1];
            if (last_a === archive || last_a === -archive) {
                throw Error ('duplicate archive in entry');
            }
            if (oldnode.s !== n.s || oldnode.t !== n.t || oldnode.l !== n.l) {
                n.a.push (-archive);
            } else {
                n.a.push (archive);
            }
        }
    }
}

// incrementally add an archive
async function add_archive_incr (archivename, file, name, archive, input_db, output_db) {
    var current_trees = [];
    await read_tree (archivename, file, archive, tree, find_tree, add_tree, add_node);
    // write rest of tree, keep loading while it occurs
    await write_full_bin_tree_incr (input_db, output_db, tree);
    return;

    // find and create subdirectory entries
    async function find_tree (tree, path, archive) {
        const new_trees = [];
        const p = path.split ('/');
        var t = tree;
        for (const e of p) {
            if (e === '') {
                continue;
            }
            t = await add_tree (t, '/'+e, archive);
            new_trees.push (t);
        }
        // check where we differ in path and write old tree to disk (it's done)
        for (const i in current_trees) {
            if (new_trees[i] != current_trees[i]) {
                if (current_trees[i] !== undefined) {
                    await write_full_bin_tree_incr (input_db, output_db, current_trees[i]);
                }
                // everything below has been written as well
                break;
            }
        }
        current_trees = new_trees;
        return t;
    }

    // create / set directory entry
    async function add_tree (t, e, archive) {
        if (t.c[e] === undefined) {
            // data not yet in current active tree
            t.c[e] = { a: [], c: Object.create (null) };
        } else if (t.c[e].c === null) {
            // data has been written out - should not occur in depth-first ordered log data
            throw Error (`re-occurance of already processed dir '${e}'`);
        } else if (t.c[e].a === undefined) {
            // data not loaded yet
            if (t.c[e].o === undefined) {
                throw Error (`missing .o in entry '${e}'`);
            }
            t.c[e] = await input_db.read_tree (t.c[e].o);
        }
        // Include explicitly backed-up empty directories as well.
        if (!t.c[e].a.some (a => Math.abs (a) === archive)) t.c[e].a.push (-archive);
        return t.c[e];
    }

    // create a node
    async function add_node (t, e, archive, n) {
        if (t.c[e] === undefined) {
            n.a = [ -archive ];
            t.c[e] = n;
        } else if (t.c[e] === null) {
            throw Error (`re-occurance of already processed node '${e}'`);
        } else {
            var oldnode;
            if (t.c[e].a === undefined) {
                if (t.c[e].o === undefined) {
                    throw Error (`missing .o in entry '${e}'`);
                }
                oldnode = await input_db.read_tree (t.c[e].o);
            } else {
                oldnode = t.c[e];
            }
            t.c[e] = n;
            n.a = oldnode.a;
            const last_a = oldnode.a[oldnode.a.length-1];
            if (last_a === archive || last_a === -archive) {
                throw Error (`duplicate archive in node '${e}'`);
            }
            if (oldnode.s !== n.s || oldnode.t !== n.t || oldnode.l !== n.l) {
                n.a.push (-archive);
            } else {
                n.a.push (archive);
            }
        }
    }
}

async function read_full_bin_tree (db, offset) {
    var tree = await db.read_tree (offset);
    if (tree.c !== undefined) {
        for (var e in tree.c) {
            // currently replaces data - makes lots of unnecessary junk objects
            tree.c[e] = await read_full_bin_tree (db, tree.c[e].o);
        }
    }
    return tree;
}

async function write_full_bin_tree (db, tree) {
    // Have to write depth first, to know offsets of children
    if (tree.c !== undefined) {
        const keys = Object.keys (tree.c) .sort();
        for (var e of keys) {
            await write_full_bin_tree (db, tree.c[e]);
        }
    }
    await db.write_tree (tree);
    if (tree.c !== undefined) {
        tree.c = null;      // this has been processed (required for incremental add)
    }
}

async function write_full_bin_tree_incr (input_db, output_db, tree) {
    // Have to write depth first, to know offsets of children
    if (tree.c !== undefined) {
        const keys = Object.keys (tree.c) .sort();
        for (var e of keys) {
            if (tree.c[e].c === null) {
                // already processed
                continue;
            } else if (tree.c[e].a === undefined) {
                // data not loaded yet
                // tree.c[e].o contains offset to element in input_db
                if (tree.c[e].o === undefined) {
                    throw Error ("missing .o in entry");
                }
                tree.c[e] = await input_db.read_tree (tree.c[e].o);
            }
            await write_full_bin_tree_incr (input_db, output_db, tree.c[e]);
            // tree.c[e].o now contains offset to element in output_db after output_db.write_tree()
        }
    }
    consolidate_dirs (tree);
    await output_db.write_tree (tree);
    if (tree.c !== undefined) {
        tree.c = null;      // this has been processed (required for incremental add)
    }
}

var archives, tree, input_db, output_db;
var flags_strict = false, flags_create = false;

function streamToString (stream) {
    const chunks = [];
    return new Promise ((resolve, reject) => {
        stream.on ('data',  (chunk) => chunks.push (Buffer.from (chunk)));
        stream.on ('error', (err)   => reject  (err));
        stream.on ('end',   ()      => resolve (Buffer .concat (chunks) .toString ('utf8')));
    });
}
async function call_command (bin, args) {
    // Forward Borg's messages (e.g. a lock timeout) instead of leaving them in an unread pipe.
    const child = cp.spawn (bin, args, { stdio: ['ignore', 'pipe', 'inherit'] });
    return streamToString (child.stdout);
}

async function open_tree_incr (file) {
    console.error ('Opening data '+file);
    try {
        const fh = await fs_p.open (file, 'r');
        const db = new DBuffer (fh);
        const offset = await db.read_header ();
        const archives = await db.read_archives (0x20);
        const tree     = await db.read_tree     (offset);
        return [archives, tree, db];
    } catch (e) {
        if (e.code === 'ENOENT' && flags_create) {
            console.error ('archive does not yet exist, creating fresh one');
            archives = [ null ];
            tree = { a:[], c: Object.create (null) };
            return [ [ null ], { a:[], c: Object.create (null) }, null ];
        } else {
            throw e;
        }
    }
}

async function create_tree_incr (file, archives) {
    var fh = await fs_p.open (file, 'w', 0o644);
    var db = new DBuffer (fh, 0, 20 * 1024 * 1024);
    db.write_pos = 0x20;
    await db.write_archives (archives);
    return db;
}

async function end_tree_incr (file, db, offset) {
    // flush write buffer unconditionally
    await db.write_flush ();
    const size = db.write_pos/(1024*1024);
    await db.close ();

    // Create buffer object with tag and offset to main data structure
    const fh = await fs_p.open (file, 'r+', 0o644);
    db.open (fh);
    // Write to slot at beginning of file
    db.write_buf (DBuffer.INIT_TAG_BUF);
    db.write_uvs (offset);
    await db.write_flush ();
    await db.close ();
    console.error (' done '+Math.floor(size)+' MB');
}


async function main () {

    var argv = process.argv.slice (2);

    if (! argv[0]) {
        // TODO: loop over all data in config.js
        console.error ('Usage: cmd [-s] [-c] -(mia) BACKUP-data-tree.bin /regex | (-|+)archive[.bz2] [...]');
        console.error ('       cmd [-s] [-c] -p     BACKUP-data-tree.bin');
        console.error ('-s: strict mode - stop if duplicate entries etc happen');
        console.error ('-c: create - create new archive if not already present');
        console.error ('-m: in-memory tree building  -i: incremental build (single)  -a: incremental build (all, looping)  -p: in-memory print');
        console.error ('/regex: reads in borg list and determines added/removed archives automatically');
        console.error ('-archive_name: removes archive  +archive_file[.bz2]: adds archive   (multiple possible)');
        console.error ('-a: only implemented for /regex so far');
        process.exit (1);
    }
    if (argv[0] === '-s') {
        flags_strict = true;
        argv.splice (0, 1);
    }
    if (argv[0] === '-c') {
        flags_create = true;
        argv.splice (0, 1);
    }
    var [mode, datafile, ...files] = argv;
    const archivename = datafile.match (/^(.*\/)?([^/]*)-data-tree.bin$/) ?.[2];
    if (archivename == null || archivename == '') {
        throw Error (datafile+' does not match file pattern');
    }

    if (mode !== '-m' && mode !== '-i' && mode !== '-a' && mode !== '-p') {
        console.error ('bad mode '+mode);
        process.exit (1);
    }

    console.error ('Reading original data '+datafile);
    [ archives, tree, input_db ] = await open_tree_incr (datafile);
    if (mode === '-m' || mode === '-p') {
        if (input_db != null) {
            tree = await read_full_bin_tree (input_db, tree.o);
            await input_db.close ();
            input_db = null;
        }
    }

    // parse borg list of archives if wanted
    var obj_archives = null;
    if (files[0] && files[0][0] === '/' && files.length === 1) {
        const repo = process.env.BORG_WEBGUI_INDEX_REPO ?? config._data[archivename]?.borg_repo ?? config.borg_repo;
        const filter = new RegExp (files[0].slice(1));
        obj_archives = Object.create (null);
        console.error ('reading borg archive list:  borg list --json '+repo);
        const json = JSON.parse (await call_command ('borg', ['list', '--lock-wait', lock_wait, '--json', repo]));
        for (const e of json.archives) {
            const name = e.name.match (/^((.*\/)?([^\/]*-)?(\d{4}-\d{2}-\d{2}-\d{6})(\.json)?(\.bz2)?)$/);
            if (name == null) {
                console.error ('unknown archive naming scheme '+e.name);
                continue
            }
            if (name [1] .match (filter)) {
                obj_archives[name[4]] = e.name;
            }
        }
    }

    if (mode === '-m' || mode === '-p') {
        if (obj_archives !== null) {
            // walk backwards (removing an archive shifts everything after it back)
            // archives[0] is always null
            for (var nr = archives.length-1; nr > 0; nr--) {
                var name = archives[nr];
                if (obj_archives [name] === undefined) {
                    console.error ('purging archive '+name);
                    remove_full_archive (tree, nr);
                    archives.splice (nr, 1);
                }
                delete obj_archives[name];
            }
            for (const e of Object.keys (obj_archives) .sort()) {
                console.error ('adding archive '+obj_archives[e]+' as '+e);
                await add_full_archive (archivename, obj_archives[e], e, tree);
            }
        } else {

            for (const i in files) {
                console.error (files[i]);
                const name = files[i].match (/^([-+])((.*\/)?([^\/]*-)?(\d{4}-\d{2}-\d{2}-\d{6})(\.json)?(\.bz2)?)$/);
                if (name == null || name[1] == null) {
                    console.error ("* does not match parameter pattern");
                    return;
                }
                if (name[1] == '-') {
                    // remove archive
                    var nr;
                    for (nr = 1; nr < archives.length; nr++) {
                        if (name[5] === archives[nr]) {
                            break;
                        }
                    }
                    if (nr >= archives.length) {
                        console.error ('* not part of archives: '+name[5]);
                        continue;
                    }
                    console.error ("removing archive "+nr);
                    remove_full_archive (tree, nr);
                    archives.splice (nr, 1);
                    continue;
                }
                else if (name[1] == '+') {
                    // add archive
                    await add_full_archive (archivename, name[2], name[5], tree);
                }
            }
        }

        consolidate_dirs (tree);

        if (mode === '-p') {
            console.log (JSON.stringify (archives, null, 4));
            console.log (JSON.stringify (tree, null, 4));
        } else {
            output_db = await create_tree_incr (datafile+'.new', archives);
            await write_full_bin_tree (output_db, tree);
            await end_tree_incr (datafile+'.new', output_db, tree.o);
            await fs_p.rename (datafile+".new", datafile);
        }

    } else if (mode === '-i' || mode === '-a') {
        console.error ('processing '+files[0]);
        var name = null;
        if (obj_archives !== null) {
            // walk backwards (removing an archive shifts everything after it back)
            // archives[0] is always null
            for (var nr = archives.length-1; nr > 0; nr--) {
                var n = archives[nr];
                if (obj_archives [n] === undefined) {
                    if (tree == null) {
                        [ archives, tree, input_db ] = await open_tree_incr (datafile);
                    }
                    console.error (`removing archive ${n} (#${nr})`);
                    archives.splice (nr, 1);
                    output_db = await create_tree_incr (datafile+".new", archives);
                    await remove_archive_incr (tree, nr, input_db, output_db);
                    await end_tree_incr (datafile+".new", output_db, tree.o);
                    await fs_p.rename (datafile+".new", datafile);
                    await input_db?.close ();
                    tree = null;
                    if (mode === '-i') {
                        obj_archives = Object.create (null);
                        break;
                    }
                }
                delete obj_archives[n];
            }
            for (const e of Object.keys (obj_archives) .sort()) {
                if (tree == null) {
                    [ archives, tree, input_db ] = await open_tree_incr (datafile);
                }
                archives.push (e);
                console.error (`adding archive ${obj_archives[e]} as ${e} (#${archives.length-1})`);
                output_db = await create_tree_incr (datafile+".new", archives);
                await add_archive_incr (archivename, obj_archives[e], e, archives.length-1, input_db, output_db);
                await end_tree_incr (datafile+".new", output_db, tree.o);
                await fs_p.rename (datafile+".new", datafile);
                await input_db?.close ();
                tree = null;
                if (mode === '-i') {
                    break;
                }
            }
        }
        else
        {
            // TODO loop over paramters
            name = files[0]?.match (/^([-+])((.*\/)?([^\/]*-)?(\d{4}-\d{2}-\d{2}-\d{6})(\.json)?(\.bz2)?)$/);
            if (name == null) {
                console.error ("copying archive ");
                output_db = await create_tree_incr (datafile+".new", archives);
                await write_full_bin_tree_incr (input_db, output_db, tree);
                await end_tree_incr (datafile+".new", output_db, tree.o);
                await fs_p.rename (datafile+".new", datafile);
            }
            else if (name[1] == null) {
                console.error ("* does not match parameter pattern");
                return;
            }
            else if (name[1] == '-') {
                // remove archive
                var nr;
                for (nr = 1; nr < archives.length; nr++) {
                    if (name[5] === archives[nr]) {
                        break;
                    }
                }
                if (nr >= archives.length) {
                    console.error ('* not part of archives: '+name[5]);
                    process.exit  (1);
                }
                console.error (`removing archive ${name[5]} (#${nr})`);
                archives.splice (nr, 1);
                output_db = await create_tree_incr (datafile+".new", archives);
                await remove_archive_incr (tree, nr, input_db, output_db);
                await end_tree_incr (datafile+".new", output_db, tree.o);
                await fs_p.rename (datafile+".new", datafile);
                await input_db?.close ();
            }
            else if (name[1] == '+') {
                // add archive
                archives.push (name[5]);
                console.error (`adding archive ${name[5]} as ${name[2]} (#${archives.length-1})`);
                output_db = await create_tree_incr (datafile+".new", archives);
                await add_archive_incr (archivename, name[2], name[5], archives.length-1, input_db, output_db);
                await end_tree_incr (datafile+".new", output_db, tree.o);
                await fs_p.rename (datafile+".new", datafile);
                await input_db?.close ();
            }
        }
    }

    console.error ("Memory Usage: "+ process.memoryUsage().heapUsed/(1024*1024) + " MB");
    console.error ('done');
};

main().catch ((e) => { console.error ('* '+e.stack); process.exit (1); });
