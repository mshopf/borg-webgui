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

borg-webgui is implemented as a TypeScript Node/Express server, a single-page web UI (TypeScript and Preact), and a Node based tool for incrementally writing the compressed data structure the express server works with. By working with out-of-core data structures it is designed to work with huge and lots of backup sets.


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
JavaScript correctness rules in the CLI, binary reader, client, and tests.

```Shell
npm run check        # typecheck, lint, build, and regression tests
npm start            # build, then start server with source maps
```

The web UI lives in `web/` (TypeScript with JSX, `tsconfig.web.json`). `npm run build`
compiles it to `public/app/` and copies Preact to `public/vendor/` and the Archivo and
IBM Plex Mono fonts (SIL Open Font License) to `public/fonts/`; the browser loads them
from the server through an import map, without a bundler and without requests to
other hosts. These three folders are generated and not committed. `npm run lint`
checks the web code with the same typed rules as the server.

`node --enable-source-maps dist/server.js` starts the built server. Compiled files
and source maps live in `dist/`, which is not committed. The shared binary reader
and tree-building CLI remain JavaScript; `dbuffer.d.ts` describes the binary
reader boundary used by the server. Configuration, data, log, and SSL paths remain
relative to the working directory, and static assets remain in `public/`.

CI runs the same checks on Node.js 24. When updating dependencies, retain the
lockfile and both TypeScript aliases so building and linting stay reproducible.


## Scheduled backups and administration

Use `npm run setup -- admin` to create the first administrator, open the server's address and sign in, then set up **Repositories**, **Sources** and **Access** in the top bar (see [Client Usage](#client-usage)). Scripts keep using HTTP Basic authentication. Runtime settings live in `etc/server.json`; sources, repositories, credentials, schedules and users in `etc/management.json`, with passphrases in `etc/secrets/`.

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
  Number of finished restores listed in the restore status (`/api/status`)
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
This will add BACKUP_1 and BACKUP_2 and remove the data from BACKUP_3 (not useful while creating a data tree for the first time). Archives are read with `borg list` from the repository in `BORG_WEBGUI_INDEX_REPO`; an argument ending in `.json` (`+server-2023-12-31-011505.json`) instead reads a saved `borg list --json-lines` listing of that archive.
Using `/REGEX` will use `borg list` to find available backup names automatically, and add and/or remove backups that are (still) accessible automatically. Note that due to the strict naming requirements, the regex must typically be the same as the base name at the moment.

For larger backup sets, it requires much less RAM when doing this out-of-core, i.e. incrementally. Instead option `-m` use `-i` for a single iteration, `-a` for repeatedly adding/removing all given backup sets. Using that together with `/REGEX` is probably the most commonly used form (see top of chapter). Incrementally changing the data tree is much slower than in-memory, especially if multiple changes have to be applied.


## Server setup

> [!NOTE]
> The server is started with
> ```Shell
> npm start
> ```

Server log is printed to stdout. For a permanent installation use the [systemd unit](#server-startup).

The server only requires a restart if `httpPort`, `httpsPort` or the server code change. Other changes of `server.json`, the management configuration and the data trees are detected and acted upon by watchers.


# Client Usage

Open the server's address in a browser and sign in. The top bar leads to **Overview**,
**Restore** and **Jobs**; administrators also see **Sources**, **Repositories** and
**Access**. The number of running jobs is shown on the right; the user menu has
**Sign out**. Users who may not run backups start on Restore, and every user sees only
the sources and jobs their access level allows. Addresses of the former pages, such as
`/listing.html?backup=NAME` or `/admin-backups.html`, lead to the corresponding view.

## Overview

The start page first lists what needs attention: a destination whose last run failed
(**Open log**, **Run again**), missed scheduled runs, and destinations without a
successful backup for the stale hours. Administrators also see repositories whose check
failed or is overdue (**Run check**), that have little disk space left, or whose key
was never exported (**Export key**), and failed compactions or removals of old restore
folders. Below, every destination is listed under its
source with its last result, a strip of the last 30 days (one cell per day: succeeded,
warnings, failed, missed, running, no run), the next run, the number of archives and
the size of the last backup. **Run now** (**Refresh index** for external sources)
needs the operate level; while a job runs, its progress shows with **Watch** and
**Cancel**; **Browse** opens the restore browser. Recent restores and, for
administrators, the repositories follow: their size, free disk space, last check and
whether a job uses them.

## Restore

Choose the source at the top left, and its destination when it has several. The table
shows one folder; click a folder name to show it (the path above the title leads back), or the triangle to
expand it in place. **All versions** shows every file and folder that ever existed in
any backup; **One backup** shows only what a single backup contains, page by page for
large folders (**Load more entries**).

The right column is the archive timeline. The ruler at the top has one tick per backup,
oldest on the left; shading marks where backups are daily, weekly or monthly. Each
row shows when its entry existed: a file's versions alternate between two shades,
folders are grey. A line marks the **pinned backup**: click the ruler or a bar, use the
arrow keys on the focused ruler, or **◀ ▶**. Entries that are not in the pinned backup
are dimmed and tagged "Not in this backup"; entries removed later are tagged "Deleted
after DATE". **Hide missing entries** hides the dimmed ones. In one-backup mode the
pinned backup is the one shown.

Tick the files and folders to restore. A ticked folder restores all of it, including
entries that are not loaded. A partly ticked folder (a dash) has some ticked entries
below it. In one-backup mode, ticking every loaded entry of a large folder ticks the
folder only once its last page is loaded. Switching between the two modes, or to
another backup, keeps the ticked entries that exist there and says how many do not.

The tray at the bottom summarises the selection with upper bounds for the number of
files and their size. In all-versions mode, **from** lists the backups that hold all
selected entries; consecutive backups in which nothing selected changed form one
choice, and you have to choose one. In one-backup mode the pinned backup is used.
Large restores (see `client_config`) ask for confirmation. After **Restore**, the tray
follows the restore job: why it waits, where it wrote the files, and a link to it in
Jobs. **Download as .tar** (when the server allows downloads, see
`download_max_bytes`) saves the selection from the same backup as a tar file in the
browser instead; the selection stays. When the repository is busy or the selection is
larger than downloads may be, the tray says so and offers **Restore**.

> [!IMPORTANT]
> Humans consider dates, when they worked on a file, not when a backup is done. As backups are typically done during the night, often past midnight, all backups performed between 12am and 6am are considered to contain the state of the previous date and displayed accordingly. Tooltips and the pinned backup show the true backup times and dates.

The restored entries appear within the source's restore directory in `DESTINATION/DATE-TIME/USER-REQUEST`, for example `fileserver-local/2024-05-02-031500/alice-3fa94c1e/` (external sources, such as migrated legacy trees, leave out the `DESTINATION` level). Every restore request gets its own folder, so two restores from the same backup never overwrite each other. The restore job shows the full path. Sources with **Remove restores after** remove these folders that many days later; otherwise it is up to the administrator to [remove leftover restoration directories](#Cleanup-restore-directories).

Sizes use the latest indexed file metadata and maximum directory totals; they are estimates, not historical sizes. One-backup mode needs the indexed `bOt1` tree format; older `bOt0` files remain readable but are scanned. Upgrade once, without accessing Borg, using:

```Shell
node ./tree.js -i server-data-tree.bin
```

Back up the data tree before upgrading if you need to run an older server: older releases cannot read `bOt1`. Normal archive additions/removals also upgrade the format automatically. See [INTERNALS.txt](INTERNALS.txt) for index storage and query costs.

## Jobs

Jobs lists backups, restores, downloads and maintenance (index refreshes, repository
initializations, checks, compactions and removals of old restore folders), the active
ones first, then by day. Filter by kind (**Backups**, **Restores** with downloads,
**Maintenance**) or show only problems (failures, warnings, missed or skipped runs,
timeouts). A job's page shows its state and why it waits, the stages
with their durations, a running backup's progress (files, sizes, rate, current path,
and a percentage estimated from the previous backup), and the log, followed live
while the backup runs, with a **Warnings** tab and **Download log**. **Cancel** stops a
queued, waiting or running job. Below a backup, the durations of the destination's
last 30 runs are drawn as bars coloured by result.

## Sources

Administrators manage what is backed up under **Sources**. A source's editor has two
parts:

- **What to back up**: name, where files are read (**This server**, **Another host
  (SSH pull)** with host, user, port and SSH key, or **External writer** for archives
  another program writes, of which the server only keeps the restore index), paths,
  exclusion templates with their number of patterns, other patterns, **Show effective
  patterns** (what `borg create` will exclude), commands to run **Before backup** and
  **After backup** with their time limits (for example to take and remove a snapshot;
  not for external writers), the restore folder, after how many days old restore
  folders are removed (`0` keeps them), extract options and the Borg options.
- **Where and when**: one row per destination with an **On** switch for its schedule.
  **Edit** opens the destination: repository, archive prefix (it names the archives and
  cannot change once saved; add a new destination instead), runs (every day, on
  weekdays or on days of the month, at one or more times, in a timezone, with an
  optional catch-up window), retention with a preview of the archives Borg's prune will
  keep on a logarithmic age axis, compression, timeout, restore index and exclusions of
  this destination only.

**Save source** saves the source and all its destinations; the header counts unsaved
fields and **Discard** drops them. If someone else saves the same source meanwhile,
your changes stay and **Reload** shows the saved version. Deleting a source keeps its
archives, restore indexes and logs.

## Repositories

**Repositories** lists each Borg repository with its location, credential, the
destinations using it, its size (all archives after deduplication, from the last
backup), the free space of its disk (local repositories), when it was last checked and
whether a job uses it now. **Edit** changes name, location and credential, compaction
(never, after pruning, or weekly) and scheduled checks (every so many days, optionally
verifying all data; `0` checks only when started), can forget the recorded Borg ID,
and offers **Initialize** (`borg init --encryption repokey-blake2`; needs a credential
with a passphrase), **Run check** and **Export key**, which downloads the output of
`borg key export`: keep it apart from the backups. **Credentials** on the same page
hold a passphrase and/or an SSH key file. The passphrase is write-only: an empty field
keeps the stored one, **Remove passphrase** deletes it, and it is never shown again.

## Access

**Access** shows users against sources, one level per cell: **None**, **Browse** (file
names), **Restore** (and restoring or downloading files) or **Operate** (and starting and cancelling
backups). **All sources** applies to every source, including future ones; where it gives
more than a source's own entry, the inherited level shows in italics. Choosing a level
saves it at once. **Add user** and **Edit** set the password (at least 12 characters),
whether the user can sign in and the administrator flag.

**Notifications** sets who hears about problems: email recipients (sent with the
server's sendmail), a webhook URL with an optional token, after how many hours without
a successful backup a destination is stale (empty: `stale_hours`), and whether runs with
warnings are reported. **Send test notification** shows each channel's result. The
switch **Serve Prometheus metrics at /metrics** turns the endpoint on, with an optional
token for Prometheus. Tokens are write-only like passphrases. **Save settings** saves
all of them.

The audit log below lists configuration changes, sign-ins, runs, restore requests,
downloads and notification failures, newest first.

# Bugs, Testing, Limitations, Contributions

## Side notes

- Removing backups from the data tree will *NOT* reunite data that has been split by that backup.

  For example consider a data tree, that has a file in version a in backup sets 1, 2, and 4, and in version b in backup set 3 (e.g. renamed for set 3 and moved back again for set 4). That leaves backup possibilities 1+2, 3, and 4. After removing backup set 3, it will still be 1+2 and 4, though these two are the same. If the data tree is recreated from backup sets 1, 2, and 4 from scratch, backup possibilities will be only the single 1+2+4.

- Symlinks are displayed and can be selected accordingly

- Files are considered to be different, if their sizes or modification times differ. borg-webgui does not check any checksums, because extracting those slows down `borg list` significantly.

- `borg extract` is still a relatively slow operation. Requests are queued and processed one at a time per repository. Future changes in borg might help, as the used `pp` and `pf` patterns could be optimized easier than others, but that requires changes to the borg archive structure.


## Bugs

Bug tracking is not set up yet.

`npm test` runs tree, index, server and UI regression tests: every view in jsdom against a fake API and event stream, and one end-to-end test of the compiled UI against the real server. When Borg 1 is installed, it also creates temporary repositories to verify backup archives and run statistics.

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

`etc/borg-webgui.service` runs the built server (`node --enable-source-maps dist/server.js`) as root in the checkout, restarts it on failure and sends its output to the journal. Set `WorkingDirectory` to the checkout, then:
```Shell
npm ci && npm run build
cp etc/borg-webgui.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now borg-webgui
journalctl -u borg-webgui -f
```
After an update, run `npm ci && npm run build` and `systemctl restart borg-webgui`. Stopping gives running Borg processes 60 seconds to release their repository locks.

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
