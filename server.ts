import express from 'express';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import fs from 'node:fs';
import { promises as fs_p } from 'node:fs';
import crypto from 'node:crypto';
import DBuffer from './dbuffer';
import { withTree, browseArchive, browseFiles } from './archive-browse';
import { readConfig, configurationFile } from './config';
import { ManagementStore, configurationDirectory } from './management-store';
import { AccessControl, protectMutation } from './access-control';
import { managementRouter } from './management-api';
import { BackupService } from './backup-runtime';
import { createBackupExecutor, treeFile } from './backup-engine';
import { credentialEnvironment } from './backup-process';
import { RepositoryLocks } from './repository-lock';
import { RestoreQueue } from './restore';
import { allowed } from './management-schema';
import { indexMatchesRepository } from './backup-index';
import { normalizeRepository } from './backup-repository';
import type { BackupDefinition } from './management-schema';
import { ZodError } from 'zod';
import type { DataConfig, TreeEntry, StatusEntry, RestoreInput, RestoreJob } from './types';

// Express 4 does not forward rejected async handlers to error middleware.
function asyncHandler<P = ParamsDictionary> (handler: (req: Request<P, unknown, unknown>, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler<P, unknown, unknown> {
    return (req, res, next) => { void handler (req, res, next).catch (next); };
}
function background (task: Promise<unknown>): void {
    void task.catch ((error: unknown) => { console.error (error); });
}

async function main (): Promise<void> {
const app      = express ();
const trees = Object.create (null) as Record<string, TreeEntry>;
const queue: (StatusEntry | RestoreJob)[] = [];

let config = readConfig ();
const store = await ManagementStore.open (configurationDirectory (), config);
const access = new AccessControl (store);
const managedTrees = new Set<string> ();
// One lock table for every Borg process this server starts: backups, index refreshes and restores.
const locks = new RepositoryLocks ();
const lockWaitSeconds = () => config.lock_wait_seconds;
const service = await BackupService.open (store, path.resolve ('var'), createBackupExecutor (async () => { await syncManagedTrees (); }, { locks, lockWaitSeconds }));
const restores = new RestoreQueue (queue, locks, { lockWaitSeconds, onSettled: () => {
    trim_status ();
    console.log ('Memory Usage: '+ process.memoryUsage().heapUsed/(1024*1024) + ' MB');
} });
const servers = new Set<http.Server> ();

let watching_config = false;
let watcher_config: fs.FSWatcher | undefined;
function setup_watch_config () {
    watcher_config?.close ();
    watcher_config = fs.watch (configurationFile (), { persistent: false }, () => { load_config (); });
}
function load_config () {
    if (watching_config) {
        return;
    }
    watching_config = true;
    try {
        config = readConfig ();
        console.log ('re-loaded config');
        setup_watch_config ();
    } catch {
        setTimeout (() => { load_config (); }, 5000);
    }
    watching_config = false;
}
setup_watch_config ();

// Legacy status lines from an external backup log. Reads only complete lines, follows
// rotation/truncation by inode and size, and never re-reads a file that was renamed in place.
let borgLogPosition = 0, borgLogInode: number | undefined;
let borgLogReading = false, borgLogAgain = false;
let watcher_borg_log: fs.FSWatcher | undefined;
const BORG_LOG_TAIL = 1024 * 1024;
function setup_read_borg_log () {
    watcher_borg_log?.close ();
    watcher_borg_log = undefined;
    if (!config.borg_backup_log) return;
    try {
        watcher_borg_log = fs.watch (config.borg_backup_log, { persistent: false }, evt => {
            // A replaced file needs a new watcher; the position is re-validated by inode on read.
            if (evt === 'rename') setup_read_borg_log ();
            schedule_read_borg_log ();
        });
    } catch (error) {
        console.error ('Cannot watch ' + config.borg_backup_log + ': ' + String (error));
        setTimeout (() => { setup_read_borg_log (); schedule_read_borg_log (); }, 5000).unref ();
    }
}
function schedule_read_borg_log () {
    if (borgLogReading) { borgLogAgain = true; return; }
    borgLogReading = true;
    background ((async () => {
        try {
            do { borgLogAgain = false; await read_borg_log (); } while (borgLogAgain);
        } catch {
            setTimeout (schedule_read_borg_log, 5000).unref ();
        } finally { borgLogReading = false; }
    }) ());
}
async function read_borg_log () {
    const filename = config.borg_backup_log;
    if (!filename) return;
    const fh = await fs_p.open (filename);
    try {
        const { ino, size } = await fh.stat ();
        if (ino !== borgLogInode || size < borgLogPosition) { borgLogInode = ino; borgLogPosition = 0; }
        // Only the newest status entries are kept; do not load years of history into memory.
        if (size - borgLogPosition > BORG_LOG_TAIL) borgLogPosition = size - BORG_LOG_TAIL;
        if (size <= borgLogPosition) return;
        const buffer = Buffer.alloc (size - borgLogPosition);
        const { bytesRead } = await fh.read (buffer, 0, buffer.length, borgLogPosition);
        const end = buffer.lastIndexOf (0x0a, bytesRead - 1);
        if (end < 0) return;
        borgLogPosition += end + 1;
        for (const line of buffer.toString ('utf8', 0, end).split ('\n')) {
            if (line === '') continue;
            const error = /ERR/.test (line);
            queue.push ({ handle: null, state: error ? 'err' : 'backup', archive: 'system', short: error ? 'backup error' : 'backup done', info: line, tschedule: null, texecute: null, tfinish: null });
        }
    } finally { await fh.close (); }
    trim_status ();
}
/** Drop the oldest finished entries; waiting and running restores are never removed. */
function trim_status () {
    let excess = queue.length - config.max_status_entries;
    for (let index = 0; index < queue.length && excess > 0;) {
        const item = queue[index];
        if (item?.state === 'wait' || item?.state === 'run') { index++; continue; }
        queue.splice (index, 1);
        excess--;
    }
}
if (config.borg_backup_log) {
    setup_read_borg_log ();
    schedule_read_borg_log ();
}


const watching_tree = Object.create (null) as Record<string, number>;
const watcher_tree = Object.create (null) as Record<string, fs.FSWatcher>;
function setup_watch_tree (name: string) {
    watching_tree[name] ??= 0;
    watcher_tree[name]?.close ();
    const entry = trees[name];
    if (!entry) return;
    watcher_tree[name] = fs.watch (entry.file, { persistent: false }, function (evt) {
        background ((async () => {
            console.log ('borg_backup_tree watch @'+evt);
            // file renamed / overwritten, restart watcher
            if (evt === 'rename') {
                setup_watch_tree (name);
            }
            // we can get multiple events for one change. due to promises these might run in "parallel"
            watching_tree[name] = (watching_tree[name] ?? 0) + 1;
            if (watching_tree[name] === 1) {
                do {
                    const current = trees[name];
                    if (current) await withTree (current, () => openTree (current));
                    watching_tree[name] = (watching_tree[name] ?? 0) > 1 ? 1 : 0;
                } while (watching_tree[name]);    // if (at least) another one in flight, start again
            }
        }) ().catch ((error: unknown) => {
            watching_tree[name] = 0;
            console.error ('Cannot reload tree ' + name, error);
        }));
    });
}

async function openTree (conf: DataConfig & { db?: DBuffer }) {
    const name = conf.file.match (/^(.*?)([^/]*)-data-tree.bin$/);
    if (name == null || name[2] == null || name[2] == '') {
        throw Error (conf.file+' does not match file pattern');
    }

    console.error ('Opening data '+name[2]+': '+conf.file);
    const fh = await fs_p.open (conf.file, 'r');
    const db = new DBuffer (fh);
    let offset: number;
    let archives: (string | null)[];
    try {
        const rootOffset = await db.read_header ();
        if (typeof rootOffset !== 'number' || !Number.isSafeInteger (rootOffset) || rootOffset < 0x20) throw Error ('Invalid root offset');
        offset = rootOffset;
        archives = await db.read_archives (0x20);
    } catch (error) {
        await db.close ();
        throw error;
    }
    if (conf.db) await conf.db.close ();

    console.error ('Done reading '+name[2]+': '+JSON.stringify (archives));
    trees[name[2]] = { ...conf, archives, db, offset, cache: new Map () };
    return name[2];
}

async function syncManagedTrees (): Promise<void> {
    const definitions: BackupDefinition[] = [];
    for (const backup of store.snapshot ().backups) if (backup.index && await indexMatchesRepository (backup)) definitions.push (backup);
    const ids = new Set (definitions.map (backup => backup.id));
    for (const id of managedTrees) if (!ids.has (id)) {
        watcher_tree[id]?.close (); delete watcher_tree[id];
        const entry = trees[id];
        if (entry) await withTree (entry, async () => { await entry.db.close (); delete trees[id]; });
        managedTrees.delete (id);
    }
    for (const backup of definitions) {
        const file = treeFile (backup);
        try { await fs_p.access (file); } catch { continue; }
        const previous = trees[backup.id];
        const conf: DataConfig = { file, restore: path.resolve (backup.restoreDirectory, backup.id), enable: true, borg_repo: backup.repository, credentialId: backup.credentialId };
        if (previous) {
            previous.restore = conf.restore; previous.borg_repo = backup.repository; previous.credentialId = backup.credentialId;
        } else { await openTree (conf); setup_watch_tree (backup.id); }
        managedTrees.add (backup.id);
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
            console.error ('opening '+f.file+': '+String (e));
        }
    }
    await syncManagedTrees ();
    console.log ('All data opened successfully');
    console.log ('Memory Usage: '+ process.memoryUsage().heapUsed/(1024*1024) + ' MB');
}
// data will only be available after it has been successfully loaded
// await is not available outside async
background (openAll ());

config.hook_preroutes?. (app);

app.use (express.json ());
app.use (express.urlencoded ({ extended: true }));

app.use (express.static (path.join (__dirname, '..', 'public')));

app.get ('/log/:filename', asyncHandler (access.authenticate), (req, res) => {
    const filename = req.params.filename;
    if (!filename || !/^[a-f0-9]{8}\.log$/.test (filename)) return res.status (404).end ();
    const user = access.principal (req);
    const item = queue.find (entry => entry.handle === filename.slice (0, -4));
    if (!user.admin && (!item || !('backup' in item) || !allowed (user, item.backup, 'restore'))) return res.status (403).end ();
    return res.type ('text/plain').sendFile (filename, { root: path.resolve ('log') });
});
express.static.mime.define ({'text/plain': ['log']});

app.use ('/api/', asyncHandler (access.authenticate));
app.use ('/api/', protectMutation);
app.use ('/api/admin', managementRouter (store, service, access, syncManagedTrees, () => config.data.map (entry => path.basename (entry.file).replace (/-data-tree\.bin$/, ''))));

app.get ('/api/status', function (req, res) {
    console.log (`* api/status`);
    const response: { backups: Record<string, number>; state: StatusEntry[]; config: typeof config.client_config } = { backups: {}, state: [], config: config.client_config };
    for (const [name, entry] of Object.entries (trees)) {
        if (allowed (access.principal (req), name, 'browse')) response.backups[name] = entry.archives.length - 1;
    }
    response.state = queue.filter (item => access.principal (req).admin || ('backup' in item && allowed (access.principal (req), item.backup, 'restore'))).map (({handle, state, info, tschedule, texecute, tfinish, twait, tretry, short, archive}) =>
        ({handle, state, info, tschedule, texecute, tfinish, twait, tretry, short, archive}));
    const user = access.principal (req);
    const nextRuns = service.nextRuns ();
    res.json ({ ...response, admin: user.admin, scheduled: store.snapshot ().backups.filter (backup => allowed (user, backup.id, 'browse') || allowed (user, backup.id, 'run')).map (backup => ({ id: backup.id, name: backup.name, enabled: backup.enabled, nextRun: nextRuns[backup.id], canRun: allowed (user, backup.id, 'run') })), backupRuns: service.runs ().filter (run => allowed (user, run.backupId, 'run')) });
});

app.get ('/api/archives/:backup', function (req, res) {
    access.require (req, req.params.backup, 'browse');
    const entry = trees[req.params.backup];
    if (!entry) return res.status (404).send (null);
    return res.json (entry.archives);
});

app.get ('/api/data/:backup/:path(*)', asyncHandler<{ backup: string; path: string }> (async function (req, res) {
    access.require (req, req.params.backup, 'browse');
    console.log (`* api/data ${req.params.backup} ${req.params.path}`);
    const entry = trees[req.params.backup];
    if (entry === undefined) {
        return res .status (404) .send (null);
    }
    return withTree (entry, async () => {
        if (req.query.archive !== undefined) {
            const archive = typeof req.query.archive === 'string' ? Number (req.query.archive) : NaN;
            const cursor = req.query.cursor === undefined ? 0 : typeof req.query.cursor === 'string' ? Number (req.query.cursor) : NaN;
            if (!Number.isSafeInteger (archive) || archive < 1 || archive >= entry.archives.length ||
                !Number.isSafeInteger (cursor) || cursor < 0) {
                return res.status (400).json ({ error: 'Invalid archive or cursor' });
            }
            const result = await browseArchive (entry, req.params.path, archive, cursor);
            return result === null ? res.status (404).send (null) : res.json (result);
        }
        const result = await browseFiles (entry, req.params.path, config.max_cache_entries);
        return result === null ? res.status (404).send (null) : res.json (result);
    }).catch (error => {
        console.error (error);
        if (!res.headersSent) res.status (500).json ({ error: 'Cannot read backup data' });
    });
}));

app.post<{ backup: string }, unknown, unknown> ('/api/restore/:backup', function (req, res) {
    access.require (req, req.params.backup, 'restore');
    console.log (`* api/restore ${req.params.backup}`);
    const body = req.body;
    if (typeof body !== 'object' || body === null || !('archive' in body) || !('list' in body) ||
        typeof body.archive !== 'string' || !Array.isArray (body.list) || body.list.length === 0 ||
        !body.list.every ((item: unknown) => typeof item === 'string' && item.length > 0 && !/[\r\n\0]/.test (item))) {
        return res.status (400).json ({ error: 'Expected an archive name and nonempty list of paths' });
    }
    const ar = body.archive;
    const list = body.list as string[];

    const entry = trees[req.params.backup];
    if (entry === undefined) {
        return res .status (403) .send (null);
    }

    for (const e of entry.archives) {
        if (e === ar) {
            const handle = queue_request ({ backup: req.params.backup, archive: ar, list, user: access.principal (req).id, short: (list[0] ?? '').substring(0,20)+'...' }, entry);
            return res .json (handle);
        }
    }

    return res .status (404) .send (null);
});

function queue_request (input: RestoreInput, entry: TreeEntry): string {
    const obj: RestoreJob = { ...input, handle: crypto.randomBytes (4).toString ('hex'),
        tschedule: Date.now (), texecute: null, tfinish: null, state: 'wait', info: 'queued' };
    const repository = entry.borg_repo ?? config.borg_repo;
    const credential = store.snapshot ().credentials.find (item => item.id === entry.credentialId);
    // Keep credential/environment snapshots out of the job that status/log JSON serializes.
    restores.enqueue (obj, { repository: repository ? normalizeRepository (repository) : undefined,
        directory: path.resolve (entry.restore), args: [...entry.borg_args ?? []], env: credentialEnvironment (credential) });
    return obj.handle;
}



app.use ((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (error instanceof ZodError) { res.status (400).json ({ error: error.issues.map (issue => issue.path.join ('.') + ': ' + issue.message).join ('; ') }); return; }
    console.error (error instanceof Error ? error.message : 'Request failed');
    if (res.headersSent) { next (error); return; }
    const status = typeof error === 'object' && error !== null && 'status' in error &&
        typeof error.status === 'number' && error.status >= 400 && error.status < 600 ? error.status : 500;
    res.status (status).json ({ error: status < 500 && error instanceof Error ? error.message : 'Request failed' });
});

config.hook_postroutes?. (app);

if (config.httpPort !== undefined) {
    if (config.httpsPort !== undefined) {
        // When both http and https are enabled, http should only be a redirecting server
        http.createServer (function (req, res) {
            let host = req.headers.host?.replace(/:.*/,'') ?? 'localhost';
            if (config.httpsPort !== 443) {
                host += ':' + config.httpsPort;
            }
            res.writeHead (301, { 'Location': 'https://' + host + req.url });
            res.end();
        }) .on  ('error', function (err) {
            console.error (err.stack);
            process.exit  (1);
        }) .listen (config.httpPort, function () {
            console.log ('Redirecting express http server listening on port ' + config.httpPort);
        });
    } else {
        http .createServer (app) .listen (config.httpPort, function (this: http.Server) {
            console.log ('Express http server listening on port ' + config.httpPort);
            servers.add (this); service.start ();
            config.hook_poststartup?. (app, this);
        });
    }
}
if (config.httpsPort !== undefined) {
    const ssl_opts = {
        key:  fs.readFileSync ('ssl/server.key'),
        cert: fs.readFileSync ('ssl/server.crt'),
//        ca:   glob.sync ('ssl/chain*.crt') .map (function (e) { return fs.readFileSync (e); }),
        //ciphers: '',
    };
    https.createServer (ssl_opts, app) .listen (config.httpsPort, function (this: https.Server) {
        console.log ('Express https server listening on port ' + config.httpsPort);
        servers.add (this); service.start ();
        config.hook_poststartup?. (app, this);
    });
}

let shuttingDown = false;
const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    background ((async () => {
        for (const server of servers) { server.close (); server.closeIdleConnections (); }
        await service.stop ();
        for (const entry of Object.values (trees)) await entry.db.close ();
        process.exit (0);
    }) ());
};
process.once ('SIGTERM', shutdown); process.once ('SIGINT', shutdown);
}
void main ().catch ((error: unknown) => { console.error (error instanceof Error ? error.message : error); process.exit (1); });
