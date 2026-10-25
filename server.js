const express  = require ('express');
const http     = require ('http');
const https    = require ('https');
const path     = require ('node:path');
const fs       = require ('fs');
const fs_p     = fs.promises;
const stream_p = require ('stream').promises;
const crypto   = require ('crypto');
const os       = require ('node:os');
const { run_borg, positive } = require ('./run-borg');
const argon2   = require ('argon2');
const DBuffer  = require ('./dbuffer');
const create_restore_directory = require ('./restore-directory');
const AuthLimiter = require ('./auth-limiter');

const app      = express ();
const trees    = Object.create (null);
const tree_locks = new Map ();

async function lock_tree (name) {
    const previous = tree_locks.get (name);
    let release;
    const current = new Promise (resolve => { release = resolve; });
    tree_locks.set (name, current);
    await previous;
    return () => {
        release ();
        if (tree_locks.get (name) === current) {
            tree_locks.delete (name);
        }
    };
}

var   config   = eval ('('+fs.readFileSync ('./config.js', 'utf8')+')');

// Only the configured proxy may supply client/protocol forwarding headers.
app.set ('trust proxy', config.trustProxy ?? 'loopback');
const auth_limiter = new AuthLimiter (config.auth_limits);

var watching_config = false, watcher_config, config_retry;
function setup_watch_config () {
    watcher_config?.close ();
    try {
        watcher_config = fs.watch ('./config.js', { persistent: false }, schedule_config);
        watcher_config.on ('error', schedule_config);
    } catch (error) {
        schedule_config ();
    }
}
function schedule_config () {
    clearTimeout (config_retry);
    config_retry = setTimeout (load_config, 5000).unref ();
}
async function load_config () {
    if (watching_config) return schedule_config ();
    watching_config = true;
    try {
        const str = await fs_p.readFile ('./config.js', 'utf8');
        config = eval ('('+str+')');
        console.log ('Configuration reloaded.');
    } catch (error) {
        schedule_config ();
    } finally {
        watching_config = false;
        setup_watch_config ();
    }
}
setup_watch_config ();

var last_borg_log_position = 0, watching_borg_log = 1, watcher_borg_log, borg_watch_retry;
if (config.borg_backup_log) {
    setup_read_borg_log ();
    continue_read_borg_log ();
}
function setup_read_borg_log () {
    watcher_borg_log?.close ();
    try {
    watcher_borg_log = fs.watch (config.borg_backup_log, { persistent: false }, (evt) => {
        console.log ('borg_backup_log watch @'+evt);
        // file renamed / overwritten, read from start, restart watcher
        if (evt === 'rename') {
            last_borg_log_position = 0;
            setup_read_borg_log ();
        }
        // we can get multiple events for one change. due to promises these might run in "parallel"
        if (++watching_borg_log === 1) {
            continue_read_borg_log ();
        }
    });
    watcher_borg_log.on ('error', retry_borg_watch);
    } catch (error) {
        retry_borg_watch ();
    }
}
function retry_borg_watch () {
    clearTimeout (borg_watch_retry);
    borg_watch_retry = setTimeout (setup_read_borg_log, 5000).unref ();
}
async function continue_read_borg_log () {
    console.log ('* continue_read_borg_log');
    try {
        do {
            const fh = await fs_p.open (config.borg_backup_log);
            const rl = fh.readLines ({ start: last_borg_log_position });
            last_borg_log_position = (await fh.stat()).size;
            for await (const line of rl) {
                const obj = { handle: null, state: 'backup', archive: 'system', short: 'backup done', info: line, tschedule: null, texecute: null, tfinish: null };
                if (line.match (/ERR/)) {
                    obj.state = 'err';
                    obj.short = 'backup error';
                }
                queue.push (obj);
                trim_history ();
            }
            await rl.close ();
            await fh.close ();
        } while (--watching_borg_log > 0);
    } catch (e) {
        setTimeout (continue_read_borg_log, 5000);
    }
    trim_history ();
}


var watching_tree = Object.create (null), watcher_tree = Object.create (null);
const tree_retry = new Map ();
function retry_tree (name) {
    clearTimeout (tree_retry.get (name));
    tree_retry.set (name, setTimeout (() => {
        tree_retry.delete (name);
        reload_tree (name);
    }, 5000).unref ());
}
function setup_watch_tree (name) {
    watcher_tree[name]?.close ();
    try {
        watcher_tree[name] = fs.watch (trees[name].file, { persistent: false }, () => reload_tree (name));
        watcher_tree[name].on ('error', () => retry_tree (name));
    } catch (error) {
        retry_tree (name);
    }
}
async function reload_tree (name) {
    if (watching_tree[name]) {
        watching_tree[name] = 2;
        return;
    }
    watching_tree[name] = 1;
    try {
        do {
            watching_tree[name] = 1;
            await openTree (trees[name]);
        } while (watching_tree[name] === 2);
        clearTimeout (tree_retry.get (name));
        tree_retry.delete (name);
    } catch (error) {
        console.error ('Unable to reload backup '+name+': '+error.message);
        retry_tree (name);
    } finally {
        watching_tree[name] = 0;
        setup_watch_tree (name);
    }
}

async function openTree (conf) {
    const name = conf.file.match (/^(.*?)([^/]*)-data-tree.bin$/);
    if (name == null || name[2] == null || name[2] == '') {
        throw Error (conf.file+' does not match file pattern');
    }

    const unlock = await lock_tree (name[2]);
    try {
        console.error ('Opening data '+name[2]+': '+conf.file);
        const fh = await fs_p.open (conf.file, 'r');
        const db = new DBuffer (fh);
        try {
            await db.read_at (0);
            if (DBuffer.INIT_TAG_BUF.compare (db.cache_buf, db.cache_buf_pos_read, db.cache_buf_pos_read+4) != 0) {
                throw Error ('not a bOt0 file');
            }
            db.advance (4);
            const offset   = db.read_uvs ();
            const archives = await db.read_archives (0x20);
            const tree     = await db.read_tree     (offset);

            console.error ('Done reading '+name[2]+': '+JSON.stringify (archives));
            const previous = trees[name[2]];
            trees[name[2]] = { ...conf, archives, db, offset, tree, cache: Object.create (null) };
            await previous?.db.close ().catch (error => console.error ('Closing previous index: '+error.code));
            return name[2];
        } catch (error) {
            await db.close ().catch (() => {});
            throw error;
        }
    } finally {
        unlock ();
    }
}

async function openAll () {
    for (const f of config.data) {
        if (! f.enable) {
            continue;
        }
        try {
            const name = await openTree (f);
            setup_watch_tree (name);
        } catch (e) {
            console.error ('opening '+f.file+': '+e.stack);
        }
    }
    console.log ('All data opened successfully');
    console.log ('Memory Usage: '+ process.memoryUsage().heapUsed/(1024*1024) + ' MB');
}
// data will only be available after it has been successfully loaded
// await is not available outside async
openAll ();

// Middleware for checking passwords
async function check_passwd (req, res, next) {
    // parse login and password from headers
    const b64auth = req.headers.authorization?.match (/^Basic ([A-Za-z0-9+/]+={0,2})$/i)?.[1] ?? '';
    const strauth = Buffer.from (b64auth, 'base64') .toString();
    const [_, user, password] = strauth.match (/(.*?):(.*)/) || [];
    // verify
    const result = await auth_limiter.check (req.ip, async () =>
        user != null && Object.hasOwn (config.auth, user) && password != null &&
        await argon2.verify (config.auth[user].pwd, password));
    if (result.status === 200) {
        return next();
    }
    if (result.retry) {
        return res.set ('Retry-After', String (result.retry)).status (result.status).send ('Authentication temporarily limited.');
    }
    // access denied...
    res .setHeader ('WWW-Authenticate', 'Basic realm="borg-backup"');
    res .status (401) .send ('Authentication required.');
}


app.disable ('x-powered-by');
app.use ((req, res, next) => {
    res.set ({
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; script-src-attr 'none'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cross-Origin-Opener-Policy': 'same-origin',
    });
    const hsts_age = config.hsts_max_age === 0 ? 0 : positive (config.hsts_max_age, 31536000);
    if (req.secure && hsts_age) res.set ('Strict-Transport-Security', 'max-age='+hsts_age);
    if (/^\/(?:api|log)(?:\/|$)/.test (req.path)) {
        res.set ('Cache-Control', 'private, no-store');
        res.vary ('Authorization');
    }
    next ();
});

config.hook_preroutes?. (app);

app.use (express.json ());
app.use (express.urlencoded ({ extended: true }));

app.use (express.static (path.join (__dirname, 'public'), {
    setHeaders (res, file) {
        if (path.extname (file) === '.html') res.setHeader ('Cache-Control', 'private, no-store');
    },
}));

app.use ('/log/', check_passwd);
app.get ('/log/:file', async function (req, res) {
    const filename = req.params.file;
    if (! /^(?:[a-f0-9]{8}|[a-f0-9]{32})\.log$/.test (filename)) {
        return res.status (404).end ();
    }
    let file;
    try {
        file = await fs_p.open (path.join (__dirname, 'log', filename), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        const info = await file.stat ();
        if (! info.isFile () || info.nlink !== 1) return res.status (404).end ();
        res.set ('Content-Type', 'text/plain; charset=utf-8');
        await stream_p.pipeline (file.createReadStream (), res);
    } catch (error) {
        if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes (error.code) && ! res.headersSent) {
            return res.status (404).end ();
        }
        throw error;
    } finally {
        await file?.close ().catch (() => {});
    }
});

app.get ('/api/status', function (req, res) {
    console.log (`* api/status`);
    var response = { backups: Object.create (null), restorable: Object.create (null), state: [], config: config.client_config };
    for (const e in trees) {
        response.backups[e] = trees[e].archives.length -1;
        response.restorable[e] = typeof trees[e].restore === 'string' && trees[e].restore.length > 0;
    }
    for (const e in queue) {
        response.state[e]  = { handle: queue[e].handle, state: queue[e].state, info: queue[e].info,
                               tschedule: queue[e].tschedule, texecute: queue[e].texecute, tfinish: queue[e].tfinish,
                               short: queue[e].short, archive: queue[e].archive, backup: queue[e].backup ?? null };
    }
    res.json (response);
});

app.use ('/api/', check_passwd);

app.get ('/api/archives/:backup', function (req, res) {
    if (trees[req.params.backup] === undefined) {
        return res .status (404) .send (null);
    }
    res.json (trees[req.params.backup].archives);
});

app.get ('/api/data/:backup/{*path}', async function (req, res) {
    // Express 5 wildcards are arrays; the optional group also matches the root.
    const tree_path = req.params.path?.join ('/') ?? '';
    console.log (`* api/data ${req.params.backup} ${tree_path}`);
    // One logical directory expansion owns the shared database buffer at a time.
    const unlock = await lock_tree (req.params.backup);
    try {
        const entry = trees[req.params.backup];
        if (entry === undefined) {
            return res .status (404) .send (null);
        }
        var t;
        // check if dir is in cache
        if (entry.cache[tree_path]) {
            console.log ('cache: '+tree_path);
            t = entry.cache[tree_path];
        } else {
            // Start searching at root
            t = entry.tree;

            var p = '';
            if (tree_path !== '') {
                const elems = tree_path.split ('/');
                for (const e of elems) {
                    p += e + '/';
                    if (entry.cache[p]) {
                        console.log ('cached /'+p);
                        t = entry.cache[p];
                        continue;
                    }
                    t = t.c['/'+e];
                    if (t === undefined || (t.c === undefined && t.o === undefined)) {
                        res .status (404) .send (null);
                        return;
                    }
                    if (t.o > 0) {
                        t = await entry.db.read_tree (t.o);
                        console.log ('loaded /'+p);
                        entry.cache[p] = t;
                        if (Object.keys (entry.cache) .length > config.max_cache_entries) {
                            console.log ('Memory Usage: '+ process.memoryUsage().heapUsed/(1024*1024) + ' MB');
                            console.log (`purging cache ${config.max_cache_entries} entries`);
                            entry.cache = Object.create (null);
                        }
                    }
                }
            }
            var logging = true;
            for (const i in t.c) {
                if (t.c[i].a === undefined) {
                    var offset = t.c[i].o;
                    t.c[i] = await entry.db.read_tree (offset);
                    t.c[i].o = offset;
                    if (logging) {
                        console.log (`fillin /${p}`);
                        logging = false;
                    }
                    if (t.c[i].c !== undefined) {
                        t.c[i].c = null;
                    }
                }
            }
        }

        // delete references to .o - it's used differently in frontend
        // also a security measurement
        const copy = Object.assign ({}, t);
        copy.c     = Object.assign (Object.create (null), copy.c);
        for (const i in copy.c) {
            copy.c[i] = Object.assign ({}, copy.c[i]);
            delete copy.c[i].o;
        }

        res.json (copy);
    } finally {
        unlock ();
    }
});

app.post ('/api/restore/:backup', function (req, res, next) {
    // Browsers cannot send this header across origins without a successful CORS
    // preflight. This application deliberately does not grant cross-origin access.
    const site = req.get ('Sec-Fetch-Site');
    if (req.get ('X-Borg-WebGUI') !== '1' ||
        (site && site !== 'same-origin' && site !== 'none')) {
        return res.status (403).send ('Cross-origin restore requests are not allowed.');
    }
    if (! req.is ('application/json')) {
        return res.status (415).send ('Restore requests require application/json.');
    }
    next ();
}, function (req, res) {
    console.log (`* api/restore ${req.params.backup}`);
    const ar   = req.body?.archive;
    const list = req.body?.list;
    if (typeof ar !== 'string' || ! /^\d{4}-\d{2}-\d{2}-\d{6}$/.test (ar) ||
        ! Array.isArray (list) || list.length === 0 || list.length > 10000 ||
        ! list.every (entry => typeof entry === 'string' && entry.length > 0 &&
            entry.length <= 4096 && ! entry.startsWith ('/') &&
            ! /[\r\n\0]/.test (entry) &&
            ! entry.split ('/').some (part => part === '.' || part === '..'))) {
        return res.status (400).send ('Invalid restore request.');
    }

    const entry = trees[req.params.backup];
    if (entry === undefined) {
        return res .status (403) .send (null);
    }

    for (const e of entry.archives) {
        if (e === ar) {
            const handle = queue_request ({ backup: req.params.backup, archive: ar, list, short: list[0] + (list.length > 1 ? ' (+'+(list.length-1)+' more)' : '') });
            if (handle === null) return res.set ('Retry-After', '60').status (429).send ('Restore queue is full.');
            return res .json (handle);
        }
    }

    return res .status (404) .send (null);
});

var queue = [];
var queue_active = 0;

function trim_history () {
    let completed = queue.filter (q => q.state !== 'wait' && q.state !== 'run').length;
    const maximum = positive (config.max_status_entries, 30);
    queue = queue.filter (q => q.state === 'wait' || q.state === 'run' || completed-- <= maximum);
}

function queue_request (obj) {
    if (queue_active >= positive (config.max_restore_jobs, 100, 10000)) return null;
    obj.handle = crypto .randomBytes (16) .toString ('hex');
    obj.tschedule = Date.now();
    obj.state  = 'wait';
    obj.info   = 'queued';
    queue .push (obj);
    queue_active++;
    if (queue_active === 1) {
        run_queue ();
    }
    return obj.handle;
}

async function run_queue () {
    while (queue_active > 0) {
        for (const q of [...queue]) {
            if (q.state === 'wait') {
                console.log ('Starting restore process '+q.handle);
                if (Date.now () - q.tschedule > positive (config.restore_queue_timeout_ms, 7 * 24 * 60 * 60 * 1000)) {
                    q.state = 'err';
                    q.info = 'Restore expired while waiting in the queue.';
                    q.tfinish = Date.now ();
                    queue_active--;
                    continue;
                }
                q.state  = 'run';
                q.info     = 'running';
                q.texecute = Date.now();

                try {
                    const result = await execute_borg_extract (q);
                    if (result.error !== undefined) {
                        q.state = 'err';
                        q.info  = 'error '+result.error;
                    } else {
                        q.state = 'done';
                        q.info  = 'finished restoring '+result.lines+' entries';
                    }
                } catch (error) {
                    q.state = 'err';
                    q.info = 'Restore failed.';
                    console.error ('Restore failed '+q.handle+': '+error.message);
                } finally {
                    q.tfinish = Date.now();
                    queue_active--;
                }
                console.log ('Finished restore process '+q.handle+' - '+q.state);
                trim_history ();
            }
        }
    }
    trim_history ();
    console.log ('Memory Usage: '+ process.memoryUsage().heapUsed/(1024*1024) + ' MB');
}

async function execute_borg_extract (q) {
    const temp_dir = await fs_p.mkdtemp (path.join (os.tmpdir(), 'borg-webgui-restore-'));
    const pattern_file = path.join (temp_dir, 'patterns');
    let pat, log;
    try {
        pat = await fs_p.open (pattern_file, 'wx', 0o600);
        const log_file = await fs_p.open ('log/'+q.handle+'.log', 'wx', 0o600);
        log = log_file.createWriteStream ();
        // finished()/pipelines report stream errors; keep early errors handled too.
        log.on ('error', () => {});
        // Make log data human readable
        const qlog = { ... q, texecute: new Date (q.texecute) .toLocaleString(), tschedule: new Date (q.tschedule) .toLocaleString() };
        log.write (JSON.stringify (qlog, null, 4));
        log.write ('\n***********\n\n');

        var lastpath = '';
        for (const e of q.list) {
            // get all paths elements
            var last = 0;
            for (var index = 0; index >= 0 && index < e.length-1; index = e.indexOf ('/', index+1)) {
                if (lastpath.substring (0, index) !== e.substring (0, index)) {
                    break;      // found unwalked directory part
                }
            }
            // walk remaining directory parts
            for (; index >= 0 && index < e.length-1; index = e.indexOf ('/', index+1)) {
                log.write           ('dir  '+e.substring (0, index)+'\n');
                await pat.writeFile ('+pf:'+e.substring (0, index)+'\n');
            }
            if (index >= 0) {
                log.write           ('dir! '+e+'\n');
                await pat.writeFile ('+pf:'+e.substring (0, index)+'\n');
                await pat.writeFile ('+pp:'+e+'\n');
            } else {
                log.write           ('file '+e+'\n');
                await pat.writeFile ('+pf:'+e+'\n');
            }
            lastpath = e;
        }
        // don't extract ANYTHING we haven't specifically added to the pattern
        // that includes directories (so don't recurse here)
        await pat.writeFile ('!*\n');
        await pat.close();
        pat = null;

        const cwd = await create_restore_directory (trees[q.backup].restore, q.archive, q.handle);
        log.write (`\n***********\n\nrestore path: ${cwd}\n`);

        const repo = trees[q.backup].borg_repo ?? config.borg_repo;
        const args = [ 'extract', '--list',
                       ... trees[q.backup].borg_args ?? [],
                       '--patterns-from', pattern_file,
                        repo+'::'+q.backup+'-'+q.archive];
        log.write ('borg extract --list (configured repository and options omitted)\n');
        log.write ('\n***********\n\n');

        const { code, signal, lines } = await run_borg (args, cwd, log, {
            timeout_ms: config.restore_timeout_ms,
            kill_grace_ms: config.restore_kill_grace_ms,
            log_bytes: config.max_job_log_bytes,
        });

        log.write ('\n\n***********\n');
        log.write (`Exit code ${code}, signal ${signal}, lines ${lines}\n`);
        log.end ();
        await stream_p.finished (log);
        log.destroy ();

        if (code !== 0 || signal != null) {
            return { error: `Exit code ${code}, signal ${signal}`, lines };
        }
        return { lines };
    } finally {
        await pat?.close ().catch (() => {});
        if (log) {
            log.destroy ();
            await stream_p.finished (log).catch (() => {});
        }
        await fs_p.rm (temp_dir, { recursive: true, force: true });
    }
}


config.hook_postroutes?. (app);

app.use ((req, res) => {
    res.status (404);
    if (! /^\/(?:api|log)(?:\/|$)/.test (req.path) && req.accepts ('html')) {
        res.set ('Cache-Control', 'private, no-store');
        return res.sendFile (path.join (__dirname, 'public', '404.html'));
    }
    res.json ({ error: 'Not found.' });
});

app.use ((error, req, res, next) => {
    // Never serialize parser bodies, credentials, configuration, or stack traces.
    console.error ('Request failed: '+(error.code ?? error.name ?? 'Error'));
    if (res.headersSent) return res.destroy ();
    const status = Number.isInteger (error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
    res.status (status).json ({ error: status >= 500 ? 'Internal server error.' : 'Invalid request.' });
});

var server;
if (config.httpPort) {
    if (config.httpsPort) {
        // When both http and https are enabled, http should only be a redirecting server
        http.createServer (function (req, res) {
            var host = req.headers.host?.replace(/:.*/,'');
            if (config.httpsPort !== 443) {
                host += ':' + config.httpsPort;
            }
            res.writeHead (301, { 'Location': 'https://' + host + req.url });
            res.end();
        }) .on  ('error', function (err) {
            console.error (err.stack);
            process.exit  (1);
        }) .listen (config.httpPort, config.httpHost ?? '127.0.0.1', function () {
            console.log ('Redirecting express http server listening on port ' + config.httpPort);
        });
    } else {
        server = http .createServer (app) .listen (config.httpPort, config.httpHost ?? '127.0.0.1', function () {
            console.log ('Express http server listening on port ' + config.httpPort);
            config.hook_poststartup?. (app, server);
        });
    }
}
if (config.httpsPort) {
    var ssl_opts = {
        key:  fs.readFileSync ('ssl/server.key'),
        cert: fs.readFileSync ('ssl/server.crt'),
//        ca:   glob.sync ('ssl/chain*.crt') .map (function (e) { return fs.readFileSync (e); }),
        //ciphers: '',
    };
    server = https.createServer (ssl_opts, app) .listen (config.httpsPort, function () {
        console.log ('Express https server listening on port ' + config.httpsPort);
        config.hook_poststartup?. (app, server);
    });
}
