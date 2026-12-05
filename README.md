# ![Icon](public/borg.png) borg-webgui

**A web-based UI for the backup system borg, for scheduled backups and restores**

borg-webgui combines scheduled backup administration with two restore-browsing workflows. Since backing up is typically done by administrators, restoring data is a more common (i.e. the only) end user action, thus a graphical user interface is required.

borg-webgui manages scheduled backups, file/directory selection, and restore processes. Access to restored data has to be performed by regular file system access (NFS, CIFS, ...). The UI enforces per-backup browsing, restoring and run permissions. Access to restored files remains the responsibility of the operating system, NFS or CIFS permissions. As by restoring huge directories you can easily fill up even large file spaces, some access limitation is reasonable anyway.

borg-webgui does not access borg data structures itself, but uses borg for that. So borg has to be installed on the server. It uses pattern files with `pf` and `pp` directives for restoring data.

borg-webgui is battle tested on backup sets with more than 80 archives containing over 6 TB of data in over 7 million files in a single backup configuration. The data tree for this backup set requires 1.5 GB of disc space and can be created only incrementally due to RAM restrictions. Still, consider this an early release.


## License

borg-webgui is licensed under GPL v3, written mainly by Matthias Hopf <mat@mshopf.de>.

The icon is apparently public domain, origins unclear.


# Setup

borg-webgui is implemented as a TypeScript Node/Express server, a pure JavaScript client, and a Node based tool for incrementally writing the compressed data structure the express server works with. By working with out-of-core data structures it is designed to work with huge and lots of backup sets.


## Install, build, and check

Use Node.js 24 or newer. Install the locked dependencies and build the server:

```Shell
npm ci
npm run build
```

The server and browsing services are strict TypeScript, with checks for possibly
missing array/map entries. `npm run build` and `npm run typecheck` use TypeScript **7.0.2**
(the native `tsc`, installed as `@typescript/native`). The `typescript` dependency
is an alias for `@typescript/typescript6` **6.0.2**, used only by typescript-eslint's
compiler API. This follows [TypeScript's side-by-side installation guidance](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-60).
The compiler commands never use that older version.

`npm run lint` checks the TypeScript server for unsafe values, unhandled promises,
misused async callbacks, explicit `any`, and non-null assertions, and checks common
JavaScript correctness rules in the CLI, binary reader, client, and tests. The legacy
`test_data.js` fixture script is excluded.

```Shell
npm run check        # typecheck, lint, build, and regression tests
npm start            # build, then start server with source maps
```

The existing `node ./server.js` command still works after building. Compiled files
and source maps live in `dist/`, which is not committed. The shared binary reader
and tree-building CLI remain JavaScript; `dbuffer.d.ts` describes the binary
reader boundary used by the server. Configuration, data, log, and SSL paths remain
relative to the working directory, and static assets remain in `public/`.

CI runs the same checks on Node.js 24. When updating dependencies, retain the
lockfile and both TypeScript aliases so building and linting stay reproducible.


## Scheduled backups and administration

Use `npm run setup -- admin` to create the first administrator and sign in at `/login.html` (every page leads there when no one is signed in). Scripts keep using HTTP Basic authentication. Runtime settings live in `etc/server.json`; sources, repositories, credentials, schedules and users in `etc/management.json`, with passphrases in `etc/secrets/`.

A **source** is what is backed up: local paths, paths on another host pulled over SSH, or archives written elsewhere (an *external* source, of which the server only keeps the restore index). Each source has one or more **destinations**, each with its own **repository**, schedule, retention and compression. Users get an access level per source: browse, restore or operate. Pages update live from a server event stream instead of polling. Jobs, missed or skipped schedule slots and an audit log of administrative actions and restore requests are kept in `var/state.db`; keep it with the server's persistent data.

Sources can run hook commands before and after `borg create` (for example to take and remove a snapshot); repositories can be checked and compacted on a schedule; problems are reported by email or webhook, and `/metrics` serves Prometheus metrics.

See the [backup-management guide](docs/backup-management.md) for local and SSH pull backups, external sources, hooks, repository maintenance, notifications, metrics, retention, scheduling, exclusions, access levels, migration and operational details, and the [API reference](docs/api.md) for scripts and the UI.

## Configuration

`etc/server.json` holds the server's settings (see `etc/server.example.json`); changes apply without a restart, except the ports:

- `httpPort`, `httpsPort`:\
  If both are available, http will be a redirector only. https requires a [proper certificate](#Certificates) in `ssl/server.key` and `ssl/server.crt`
- `max_cache_entries`:\
  Maximum number of cache entries kept in server before purging
- `max_status_entries`:\
  Number of finished restores shown on the main page
- `lock_wait_seconds`:\
  Seconds Borg waits for a repository lock held by a program outside this server (default 600)
- `job_history_days`:\
  Days of backup/restore job history, schedule records and audit entries kept in `var/state.db` (default 400)
- `session_idle_minutes`, `session_max_days`:\
  A web sign-in ends after this many minutes without a request (default 480) and at the latest after this many days (default 7)
- `login_lockout_failures`, `login_lockout_minutes`:\
  Failed sign-ins of one user that lock it (default 10), and for how long (default 15 minutes)
- `stale_hours`:\
  An enabled destination without a successful run for this many hours is shown as needing attention (default 36); the notification settings can override it
- `maintenance_time`:\
  Time of day (`HH:MM`, server timezone) at which scheduled repository checks and weekly compactions start (default `05:00`)
- `low_disk_percent`:\
  A local repository whose file system has less free space (percent) is shown as needing attention (default 10; 0 = never)
- `sendmail_path`:\
  The MTA's sendmail program for notification emails (default `/usr/sbin/sendmail`)
- `download_max_bytes`:\
  Largest selection (by the browser's size estimate) that may be downloaded as a `.tar` file instead of restored; `0` disables downloads (default: no limit)
- `client_config`: Information sent to client for UI behavior
  - `max_restore_entries_trivial`: User has to explicitly confirm restoration when more files are to be restored
  - `max_restore_size_trivial`: User has to explicitly confirm restoration when larger data is to be restored

Everything else — sources, repositories, credentials, users, notifications (email, webhook) and the Prometheus endpoint `/metrics` — is edited through the administration API (`/api/admin`, see [docs/api.md](docs/api.md)) and stored in `etc/management.json`.

### Upgrading from `config.js`

The server no longer reads `config.js` and refuses to start with only that file. Convert it once:

```Shell
npm run setup -- migrate              # refuses when config.js contains hooks
npm run setup -- migrate --drop-hooks # leaves the hooks out
```

This writes `etc/server.json`, imports the users of `auth` (the account `admin`, or else the first one, becomes administrator; the others may browse and restore everything) and then migrates `etc/management.json`. JavaScript hooks (`hook_preroutes`, `hook_postroutes`, `hook_poststartup`) are no longer supported (sources have shell-command hooks around `borg create` instead). `config.js` stays where it is and can be deleted afterwards.

The legacy restore trees (`data`, with `borg_repo`) become *external sources*: one per tree, named after the tree, with its restore directory and `borg_args` as extract arguments (only `--sparse`, `--numeric-ids` and `--strip-components N` are allowed; anything else stops the migration with a message). Their index files stay where they are. The external backup log (`borg_backup_log`) is no longer shown. The server does this at every start for keys it still finds in `server.json`, keeps the original as `etc/server.v1.json` and removes the keys; see the [migration notes](docs/backup-management.md#migration-to-configuration-version-2).

## Backup list processing

> [!NOTE]
> Backups made by the server refresh their restore index themselves. For archives
> written by another program, configure an *external source*: its destination's
> schedule (or **Run now**) refreshes the index. The equivalent manual command is
> ```Shell
> BORG_WEBGUI_INDEX_REPO=/path/to/repository node ./tree.js -a server-data-tree.bin /server-
> ```
> if the backups are named like `server-2023-12-31-011505`.\
> The data tree has to exist already for this to work (add `-c` to create it).

The [data structure](INTERNALS.txt) required for out-of-core direct access to all backup data is initially created with
```
node ./tree.js -c -m server-data-tree.bin
```
Use separate data trees for different backups. Data trees tend to get pretty big for large backup sets, choose their location accordingly.

> [!IMPORTANT]
> For borg-webgui to work correctly, backups have to be strictly named after the scheme `BACKUPNAME-YYYY-MM-DD-hhmmss`. `BACKUPNAME` is an arbitrary name, typically comprised of hostname and directory (without `/`!). The remainder is the date and time of the backup. This strict naming requirement may change in the future.

Data trees have to be named the same way as the included backups, with the extension `-data-tree.bin`, e.g. `server-root-data-tree.bin` will contain backups named like `server-root-2023-12-17-010000`.

You can combine initial creation (`-c`) with adding (several) backups to the data tree. Without `-c` the old data tree is read in and additional backups are added or removed to/from it. For initial setup and not too large backup sets, it is reasonable to [do that in-memory](#In-memory-parameters):
```
node ./tree.js -c -m server-data-tree.bin +BACKUP_1 +BACKUP_2 -BACKUP_3
```
This will add BACKUP_1 and BACKUP_2 and remove the data from BACKUP_3 (not useful while creating a data tree for the first time).
Using `/REGEX` will use `borg list` to find available backup names automatically, and add and/or remove backups that are (still) accessible automatically. Note that due to the strict naming requirements, the regex must typically be the same as the base name at the moment.

For larger backup sets, it requires much less RAM when doing this out-of-core, i.e. incrementally. Instead option `-m` use `-i` for a single iteration, `-a` for repeatedly adding/removing all given backup sets. Using that together with `/REGEX` is probably the most commonly used form (see top of chapter). Incrementally changing the data tree is much slower than in-memory, especially if multiple changes have to be applied.


## Server setup

> [!NOTE]
> The server is started with
> ```Shell
> npm start
> ```

Server log is printed to stdout. See [the script section below](#Server-startup) for a typical startup script.

The server only requires a restart if `httpPort`, `httpsPort` or the server code change. Other changes of `server.json`, the management configuration and the data trees are detected and acted upon by watchers.


# Client Usage

borg-webgui offers two workflows in the **Browse** selector. **Files first** shows the combined history so you can find a deleted file and choose a suitable backup afterwards. **Backup first** lets you choose an individual backup before exploring only the files and directories present in it. Switching the view or backup clears the current selection.

The backup-first view retains directory expansion, selection checkboxes, partial selections, and the same restore confirmation. It omits per-file backup histories. Directories load on demand, with **Load more entries** for directories larger than 200 entries. Selecting a directory restores its entire contents from the selected backup, including children that have not been loaded. Selecting all currently displayed children only selects the entire directory when its last page has been loaded.

Sizes use the latest indexed file metadata and maximum directory totals, as in the files-first view; these are estimates, not historical sizes. Symlink targets are omitted in backup-first mode because the index does not retain historical targets.

New or rewritten data trees use the indexed `bOt1` format. Older `bOt0` files remain readable, but backup-first browsing needs to scan immediate children in those files. Upgrade once, without accessing Borg, using:

```Shell
node ./tree.js -i server-data-tree.bin
```

Back up the data tree before upgrading if you need to run an older server: older releases cannot read `bOt1`. Normal archive additions/removals also upgrade the format automatically. See [INTERNALS.txt](INTERNALS.txt) for index storage and query costs.


## Initial view

After surfing to the configured entry page a list of backup configurations and an event log is presented. Clicking on an event log displays the according log file. Clicking on a backup configuration enters the file/directory selection mode. For those actions, valid credentials have to be entered.

## File/directory selection mode

The action bar contains a `Restore` button that is grayed out as long as no entries are selected for restoration. It contains a backup selector and shows the number of elements and total size of the upcoming restore process. When a big restore process shall be activated, it has to be confirmed explicitly.

Beneath that is a typical tree view of the backed up data. All directories and files that ever existed in the backup are shown, all at once. That is, if a directory `alice` is renamed to `bob`, both will show up. The former will only exist in older backups, the later only in newer. To the right a (shortened) list of available backups is presented. Whenever an entry is unchanged in several backups, those are merged into one item and shown with the oldest date (e.g. `30.3.2020(32)`). Tooltips show the exact times and dates of the backups.

Clicking on the triangle icon or the name will open/close directories.\
Clicking on the square or the backup dates will select according directory or file for recovery.\
Half-filled squares on directories indicate that some but not all of the elements beneath are selected.

If all entries of an directory are selected, the system considers this as an request to reconstruct the directory of the selected date as-is. In that case, only files that were actually present in that backup are reconstructed. That is typically what users want.

If too many entries are selected (e.g. all but one in a large directory), chances are that there is not a single backup, in which all selected entries exist. That happens e.g. when you select a large directory, and deselect a single entry of it afterwards.

> [!IMPORTANT]
> Humans consider dates, when they worked on a file, not when a backup is done. As backups are typically done during the night, often past midnight, all backups performed between 12am and 6am are considered to contain the state of the previous date and displayed accordingly. Tooltips reveal the true backup times and dates.

After selecting the wanted items, one should select the backup date that should be used for restoration and start the process. Back on the entry page the restoration process will show up in the event log, where the requester (and administrators or other users allowed to restore from that backup) can cancel it while it is queued or running.

A selection can also be downloaded as a `.tar` file instead (when the repository is not busy and the server allows it). When the process is finished, the restored entries will show up within the source's restore directory in `DESTINATION/DATE-TIME/USER-REQUEST`, for example `fileserver-local/2024-05-02-031500/alice-3fa94c1e/` (external sources, such as migrated legacy trees, leave out the `DESTINATION` level, as before). Every restore request gets its own folder, so two restores from the same backup never overwrite each other. The entry in the event log shows the full path. It is up to the administrator to [remove leftover restoration directories](#Cleanup-restore-directories).


# Bugs, Testing, Limitations, Contributions

## Side notes

- Removing backups from the data tree will *NOT* reunite data that has been split by that backup.

  For example consider a data tree, that has a file in version a in backup sets 1, 2, and 4, and in version b in backup set 3 (e.g. renamed for set 3 and moved back again for set 4). That leaves backup possibilities 1+2, 3, and 4. After removing backup set 3, it will still be 1+2 and 4, though these two are the same. If the data tree is recreated from backup sets 1, 2, and 4 from scratch, backup possibilities will be only the single 1+2+4.

- Symlinks are displayed and can be selected accordingly

- Files are considered to be different, if their sizes or modification times differ. borg-webgui does not check any checksums, because extracting those slows down `borg list` significantly.

- `borg extract` is still a relatively slow operation. Requests are queued and processed one at a time per repository. Future changes in borg might help, as the used `pp` and `pf` patterns could be optimized easier than others, but that requires changes to the borg archive structure.


## Bugs

Bug tracking is not set up yet.

`npm test` runs tree, index, server, and UI regression tests. When Borg 1 is installed, it also creates temporary repositories to verify backup archives and run statistics. The legacy scripts `test.sh` and `test_data.js` require old external fixtures and are not part of this test suite.

[ ] write buffer full\
  (node:414855) MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 drain listeners added to [WriteStream]. Use emitter.setMaxListeners() to increase limit
  (Use `node --trace-warnings ...` to show where the warning was created)\
  To be recreated...

[ ] (incompatible) Optimization of on-disk data structure\
  Use `null` for "no entry" in write_tree()/read_tree(). Use relative offsets. Relative dates have already been tested, not useful enough for the additional overhead.


## Limitations and TODOs

- At the moment, borg backups have to be strictly named `BACKUPNAME-YYYY-MM-DD-hhmmss` (e.g. `server-2023-12-31-011505`). That may change in the future.


## Contributions

Bug reports, patches, merge requests welcome.

Processing on my side can take a while, though.


# Support Scripts

## Certificates

Create snake oil certificate, if only accessible in intranet (no public hostname available for LetsEncrypt):
```Shell
openssl req -x509 -nodes -newkey rsa:2048 -keyout ssl/server.key -out ssl/server.crt -days 7300 -subj '/CN=Borg Backup/C=DE/OU=Borg Backup/O=ACME' -addext "keyUsage = digitalSignature, keyEncipherment, dataEncipherment, cRLSign, keyCertSign" -addext "extendedKeyUsage = serverAuth, clientAuth"
```

## Password hashing

Passwords are set with `npm run setup -- USER` or through the administration API, which store only Argon2 hashes. To print a hash by hand:
```Shell
node -e 'async function m() { rl=require("readline").promises.createInterface({ input: process.stdin, output: process.stdout, terminal: true}); p=await rl.question("Password: "); rl.close(); console.log (await require ("argon2").hash(p));} m()'
```

## In-memory parameters

Increase available memory for node by using this environment variable:
```Shell
NODE_OPTIONS=--max-old-space-size=16384
```

## Server startup

A typical startup script for the server, handling restarts as well;\
be aware, that this does kill all servers started with `node ./server.js`!
```Shell
#!/bin/sh
cd /local/srv/borg-webgui || exit 1
mkdir -p log
log=log/server-`date +'%Y%m%d-%H%M%S'`.log
exec >$log 2>&1 </dev/null
pkill -f 'node .*server.js'
npm run build || exit 1
nohup node --enable-source-maps ./server.js &
```

## Cleanup restore directories

Sources with `restore.keepDays` have their old restore folders removed by the server (see the [backup-management guide](docs/backup-management.md#restores-downloads-and-cleanup)). For other restore directories, an example script for cleaning up restore directory `/local/_RESTORE` of an external source after 14 days; for backed-up sources the archive folders are one level deeper (`/local/_RESTORE/*/[1-9]*`)
```Shell
#!/bin/sh
tmp=`mktemp /tmp/borg_XXXXXXXXXXXX`
maxage=14
shopt -s nullglob
for d in /local/_RESTORE/[1-9]* ; do
        find "$d" -depth \! -ctime -$maxage >>$tmp
        find "$d" -depth \! -ctime -$maxage -delete
done
logger -t borg -p daemon.notice "Cleanup of borg restores, deleted `wc -l <$tmp` files/dirs"
rm -f $tmp
```
