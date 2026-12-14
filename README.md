# ![Icon](public/borg.png) borg-webgui

**A web UI for Borg backups: scheduled backups, restore browsing and restores**

borg-webgui is a server that runs and watches Borg 1.x and Borg 2 backups and lets users restore from them in the browser. Administrators define what is backed up (local paths, paths pulled from other hosts over SSH, or archives another program writes), where it goes and when; the server runs the backups, prunes and checks the repositories, keeps a restore index of every destination and reports problems. Users browse every version of every file on a timeline and restore a selection into a restore folder or download it as a `.tar` file.

Restored data is reached through the file system (NFS, CIFS, ...). The UI enforces per-source access levels; access to restored files remains the responsibility of the operating system, NFS or CIFS permissions. As restoring huge directories can easily fill up even large file systems, some access limitation is reasonable anyway.

borg-webgui does not access Borg data structures itself but runs `borg`, which has to be installed on the server. Restores use pattern files with `pf` and `pp` directives.

borg-webgui is battle tested on backup sets with more than 80 archives containing over 6 TB of data in over 7 million files in a single backup configuration. The restore index of this backup set requires 1.5 GB of disk space and can be created only incrementally due to RAM restrictions. Still, consider this an early release.


## License

borg-webgui is licensed under GPL v3, written mainly by Matthias Hopf <mat@mshopf.de>.

The icon is apparently public domain, origins unclear.


# Setup

borg-webgui consists of a TypeScript Node/Express server, a single-page web UI (TypeScript and Preact), and a Node tool (`tree.js`) that incrementally writes the compressed restore index the server reads. Working with out-of-core data structures, it is designed for huge and many backup sets.

## Requirements

- Node.js 24 or newer and Borg 1.x or Borg 2 (tested with 2.0.0b25) on the server.
- For sources pulled over SSH: the same major version of Borg, `socat` and (for hooks) `timeout` on the source host, and SSH key access from the server; see [pull mode](docs/backup-management.md#remotepull-mode).
- For email notifications: a local MTA with `sendmail`.

## Install and build

```Shell
npm ci
npm run build
```

`npm run build` compiles the server to `dist/` and the web UI to `public/app/`, and copies Preact and the fonts to `public/vendor/` and `public/fonts/`. These folders are generated and not committed. The browser loads everything from the server, without requests to other hosts.

## First start

```Shell
npm run setup -- admin      # creates etc/server.json if necessary and the administrator "admin"
npm start                   # builds, then runs node --enable-source-maps dist/server.js
```

`setup` asks for the password (at least 12 characters) without echoing it and stores only an Argon2 hash; `npm run setup -- NAME` creates another administrator. Open `http://127.0.0.1:8080/` (the default `httpPort`), sign in, and set up **Repositories**, **Sources** and **Access** (see [the web UI](#using-the-web-ui)). For a permanent installation use the [systemd unit](#running-as-a-service).

The server log goes to stdout. The server only needs a restart when the listening ports, `httpHost`, `trustProxy` or the server code change; changes of `server.json`, of the configuration and of the restore indexes are picked up by watchers.

## Configuration files

Paths are relative to the server's working directory (the checkout). `BORG_WEBGUI_CONFIG_DIR` moves `server.json`, `management.json` and `secrets/` elsewhere. Run one server per working directory.

| File | Content |
| --- | --- |
| `etc/server.json` | Server settings, see below and `etc/server.example.json` |
| `etc/management.json` | Configuration version 2: sources with their destinations, repositories, credentials (without secrets), users with their access levels, notification and metrics settings; edited in the web UI or through `/api/admin` |
| `etc/secrets/` | Passphrases and tokens, one file each (directory `0700`, files `0600`) |
| `var/state.db` | SQLite: jobs, schedule records, repository sizes and checks, sessions and the audit log; keep `state.db-wal` and `state.db-shm` with it |
| `var/server.pid` | The running server's process ID: one server per directory |
| `log/` | Logs of backups, maintenance jobs and restores |
| `data/managed/` | Restore indexes of the destinations |
| `ssl/server.key`, `ssl/server.crt` | Certificate for HTTPS, see [Certificates](#certificates) |

Configuration and state files are written `0600`; back up `etc` securely. Backups of local sources never include `etc` (or `BORG_WEBGUI_CONFIG_DIR`) and `var`. The [backup-management guide](docs/backup-management.md#setup-and-configuration) describes every file.

### Server settings

`etc/server.json` holds the server's settings (see `etc/server.example.json`); changes apply without a restart, except the ports, bind address and proxy trust settings.

- `httpPort`, `httpsPort`:\
  If both are set, http only redirects to https. https requires a [proper certificate](#certificates) in `ssl/server.key` and `ssl/server.crt`
- `httpHost`, `trustProxy`, `hsts_max_age`

  HTTP binds to `127.0.0.1` by default, including redirects. For remote access use HTTPS directly or a TLS reverse proxy. If the proxy is on a different host, bind HTTP to a private address and restrict access to that proxy. Set `trustProxy` to its address or subnet (or a list), or `false` for direct connections. The default trusts loopback. Preserve Host and overwrite X-Forwarded-For and X-Forwarded-Proto at the proxy so client throttling and secure cookies use the right address and protocol. HTTPS responses advertise HSTS for 31536000 seconds by default. Use 0 to disable this header.
- Restore limits

  `max_restore_jobs` caps queued and active restores together (100). `restore_queue_timeout_ms` limits the initial wait, including the repository lock (7 days). `restore_timeout_ms` limits each extraction (72 hours) and `restore_kill_grace_ms` allows 60 seconds before forced termination. Timer values are positive milliseconds up to 2147483647. `max_job_log_bytes` caps captured Borg output per extraction (256 MiB). Borg continues after the log fills. Keep restore roots and their parents service-owned and protected against writes by recipients.
- `max_cache_entries`:\
  Maximum number of cache entries kept in the server before purging
- `max_status_entries`:\
  Number of finished restores listed in the restore status (`/api/status`)
- `lock_wait_seconds`:\
  Seconds Borg waits for a repository lock held by a program outside this server (default 600)
- `job_history_days`:\
  Days of job history, schedule records and audit entries kept in `var/state.db` (default 400)
- `session_idle_minutes`, `session_max_days`:\
  A web sign-in ends after this many minutes without a request (default 480) and at the latest after this many days (default 7)
- `login_lockout_failures`, `login_lockout_minutes`:\
  Failed sign-ins of one user that lock it (default 10), and for how long (default 15 minutes)
- `stale_hours`:\
  An enabled destination without a successful run for this many hours needs attention (default 36); the notification settings can override it
- `maintenance_time`:\
  Time of day (`HH:MM`, server timezone) at which scheduled repository checks, weekly compactions and removals of old restore folders start (default `05:00`)
- `low_disk_percent`:\
  A local repository whose file system has less free space (percent) needs attention (default 10; 0 = never)
- `sendmail_path`:\
  The MTA's sendmail program for notification emails (default `/usr/sbin/sendmail`)
- `download_max_bytes`:\
  Largest selection (by the browser's size estimate, and by the bytes actually sent) that may be downloaded as a `.tar` file instead of restored; `0` disables downloads (default: no limit)
- `client_config`: Information sent to the browser
  - `max_restore_entries_trivial`: Restoring more files needs an explicit confirmation
  - `max_restore_size_trivial`: Restoring more bytes needs an explicit confirmation

Everything else is configuration version 2 in `etc/management.json`.

### Upgrading from `config.js`

The server no longer reads `config.js` and refuses to start with only that file. Convert it once:

```Shell
npm run setup -- migrate              # refuses when config.js contains hooks
npm run setup -- migrate --drop-hooks # leaves the hooks out
```

This writes `etc/server.json`, imports the users of `auth` (the account `admin`, or else the first one, becomes administrator; the others may browse and restore everything) and then migrates `etc/management.json`. JavaScript hooks (`hook_preroutes`, `hook_postroutes`, `hook_poststartup`) are not supported any more; sources have shell-command [hooks](#hooks) around `borg create` instead. `config.js` stays where it is and can be deleted afterwards.

The legacy restore trees (`data`, with `borg_repo`) become *external sources*: one per tree, named after the tree, with its restore directory and `borg_args` as extract arguments (only `--sparse`, `--numeric-ids` and `--strip-components N` are allowed; anything else stops the migration with a message). Their index files stay where they are. The external backup log (`borg_backup_log`) is dropped. A version 1 `management.json` is converted as well. The server does both at every start for what it still finds, keeps the originals as `etc/server.v1.json` and `etc/management.v1.json`, and records a `config.migrate` audit entry. Access levels now apply per source and are cumulative, which can widen access; each such case is printed as `Access widened: …` (and audited), see the [migration notes](docs/backup-management.md#migration-to-configuration-version-2).

## Running as a service

`etc/borg-webgui.service` runs the built server (`node --enable-source-maps dist/server.js`) as root in the checkout, restarts it on failure and sends its output to the journal. Root reads every backup source and restores owners and modes; the unit's hardening keeps `/usr` and `/boot` read-only and gives the service its own `/tmp`. Set `WorkingDirectory` to the checkout, then:
```Shell
npm ci && npm run build
cp etc/borg-webgui.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now borg-webgui
journalctl -u borg-webgui -f
```
Restores run as root, too. Before users can enter a restore folder, the server removes setuid and setgid bits and deletes device nodes, FIFOs and sockets in it (the restore log lists each change). File capabilities are restored as Borg stored them: mount the restore directories `nosuid,nodev`.

After an update, run `npm ci && npm run build` and `systemctl restart borg-webgui`. Stopping gives running Borg processes 60 seconds to release their repository locks; jobs that were still active end as **Interrupted** (after a crash, at the next start).

## Certificates

Create a snake oil certificate if the server is only reachable in an intranet (no public hostname available for Let's Encrypt):
```Shell
openssl req -x509 -nodes -newkey rsa:2048 -keyout ssl/server.key -out ssl/server.crt -days 7300 -subj '/CN=Borg Backup/C=DE/OU=Borg Backup/O=ACME' -addext "keyUsage = digitalSignature, keyEncipherment, dataEncipherment, cRLSign, keyCertSign" -addext "extendedKeyUsage = serverAuth, clientAuth"
```
Use HTTPS whenever the server is reached over a network.


# Sources, destinations and repositories

- A **source** is what is backed up: absolute paths on this server (*local*), paths on another host pulled over SSH (*SSH pull*), or archives another program writes (*external*; the server only keeps their restore index). Its exclusions, Borg options, hooks, restore folder and extract options apply to all its destinations.
- A **destination** puts a source into one repository on its own schedule, with its own retention, compression, timeout and additional exclusions. Its ID is the archive prefix: archives are named `DESTINATION-YYYY-MM-DD-hhmmss` (UTC).
- A **repository** is a Borg repository (a path or a Borg SSH address) with an optional credential and its maintenance: scheduled checks and compaction. Several sources may share one.
- A **credential** holds a passphrase and/or an SSH key file.
- Users have an **access level** per source: none, browse (file names), restore (and restoring or downloading), operate (and starting or cancelling backups); administrators may do everything.

A backup runs `borg create`, prunes the destination's archives, optionally compacts, and refreshes the destination's restore index. A run of an external source's destination only refreshes the index. Jobs wait for each other per repository instead of failing on Borg's lock. New destinations start with their schedule switched off.

The [backup-management guide](docs/backup-management.md) covers local and SSH pull backups, external sources, repository identity, scheduling and missed runs, locks, sign-in, access levels and the migration in detail.


# Using the web UI

Open the server's address in a browser and sign in. The top bar leads to **Overview**,
**Restore** and **Jobs**; administrators also see **Sources**, **Repositories** and
**Access**. The number of running jobs is shown on the right; the user menu has
**Sign out**. Users who may not run backups start on Restore, and every user sees only
the sources and jobs their access level allows. Pages update live from one server
event stream. Bookmarks of earlier versions (`/listing.html?backup=NAME`,
`/admin-backups.html`, `/admin-access.html`) lead to the corresponding view.

## Sign-in

A sign-in lasts until the browser is closed, at most `session_idle_minutes` without a
request and `session_max_days` in total. From the fifth failed attempt on, further
attempts are delayed; `login_lockout_failures` failures lock the user for
`login_lockout_minutes`. Disabling or deleting a user ends their sessions; a new
password ends the user's other sessions. Sessions are bound to the password they were
started with: after upgrading to this version, everyone signs in once more. Scripts use HTTP Basic authentication instead
(see [API for scripts](#api-for-scripts)).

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
row shows when its entry existed: a file's versions alternate between two shades (a
file that returns unchanged after a gap keeps its shade), folders are grey. A line marks the **pinned backup**: click the ruler or a bar, use the
arrow keys on the focused ruler, or **◀ ▶**. Entries that are not in the pinned backup
are dimmed and tagged "Not in this backup"; entries removed later are tagged "Deleted
after DATE". **Hide missing entries** hides the dimmed ones. In one-backup mode the
pinned backup is the one shown.

Tick the files and folders to restore (users who may only browse a source see no
checkboxes there). A ticked folder restores all of it, including
entries that are not loaded. A partly ticked folder (a dash) has some ticked entries
below it. In one-backup mode, ticking every loaded entry of a large folder ticks the
folder only once its last page is loaded. Switching between the two modes, or to
another backup, keeps the ticked entries that exist there and says how many do not. A
folder that is ticked only because all its entries are carries over as those entries.
In a large folder, ticked entries beyond the pages searched stay ticked, tagged "Not
checked", until a page lists them or the last page shows that the backup lacks them.
When the backups change while the page is open (a prune, a new backup), the browser loads
them again and keeps the pinned backup and the ticked entries where they still exist.

The tray at the bottom summarises the selection with upper bounds for the number of
files and their size. In all-versions mode, **from** lists the backups that hold all
selected entries; consecutive backups in which nothing selected changed form one
choice, and you have to choose one. In one-backup mode the pinned backup is used;
**Restore** and **Download as .tar** wait until its tree is loaded.
Large restores (see `client_config`) ask for confirmation. The index keeps only the
newest size of each entry: when the backup restored from holds older versions, the
tray says "size unknown for older versions" and always asks. After **Restore**, the tray
follows the restore job: why it waits, where it wrote the files, and a link to it in
Jobs. **Download as .tar** (when the server allows downloads, see
`download_max_bytes`) saves the selection from the same backup as a tar file in the
browser instead; the selection stays. When the repository is busy or the selection is
larger than downloads may be, the tray says so and offers **Restore**.

> [!IMPORTANT]
> Humans consider dates, when they worked on a file, not when a backup is done. As backups are typically done during the night, often past midnight, all backups performed between 12am and 6am (local time in the browser) are considered to contain the state of the previous date and displayed accordingly. Tooltips and the pinned backup show the true backup times and dates.

The restored entries appear within the source's restore directory in `DESTINATION/DATE-TIME/USER-REQUEST`, for example `fileserver-local/2024-05-02-031500/alice-3fa94c1e/` (external sources, such as migrated legacy trees, leave out the `DESTINATION` level). Every restore request gets its own folder, so two restores from the same backup never overwrite each other. The restore job shows the full path. Sources with **Remove restores after** remove these folders that many days later (see [cleanup](#downloads-and-cleanup-of-restore-folders)).

Sizes use the latest indexed file metadata and maximum directory totals; they are estimates, not historical sizes. In one-backup mode a file's size and time are shown only where that backup holds its newest version. One-backup mode is fast with the indexed `bOt1` format of the restore index; older `bOt0` files are scanned (see [restore index](#restore-index) to upgrade them).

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
your changes stay but cannot be saved; **Reload** reads the saved version from the
server and replaces them (the same holds for repositories, credentials, users and
settings). Deleting a source keeps its
archives, restore indexes and logs.

## Borg versions and archive names

The server runs `borg --version` at startup. The standalone tree tool detects Borg when it first reads a live repository. Offline JSON imports and tree inspection work without Borg. Restart the server after changing Borg. Use repositories compatible with the installed version and rebuild their indexes after migrating repositories.

Keep SSH locations in Borg 1 notation. For example, `ssh://user@host/path` is absolute and `ssh://user@host/./path` is relative to the remote home. The server translates them for Borg 2. Use absolute paths instead of another user's home.

Managed backups use timestamped names on both versions. For an external Borg 2 destination, the index also accepts repeated archives named exactly like the destination ID. The archive table and API preserve the full `YYYY-MM-DD-hhmmss@ID` key, even for two archives made in the same second. Restores and downloads use the exact archive ID. Older timestamp-only indexes remain readable. Borg 2 can omit compressed and repository size statistics.

## Repositories

**Repositories** lists each Borg repository with its location, credential, the
destinations using it, its size (all archives after deduplication, from the last
backup), the free space of its disk (local repositories), when it was last checked and
whether a job uses it now. **Edit** changes name, location and credential, compaction
(never, after pruning, or weekly) and scheduled checks (every so many days, optionally
verifying all data; `0` checks only when started), can forget the recorded Borg ID,
and offers **Initialize** (creates an encrypted repository using a credential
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


# Operations

## Notifications

Notifications report changes, not every failed run: a destination's first failure and
its recovery, a destination that becomes stale, missed or skipped runs, warnings (when
enabled), failed compactions, failed or overdue checks and low disk space, each with a
message when it is over. A condition gets at most one message an hour, and what was
delivered survives restarts (what was not, is sent after one). Email goes through the local MTA (`sendmail_path`); the
webhook gets a JSON POST. Failed deliveries are logged and audited. Details:
[notifications](docs/backup-management.md#notifications).

## Metrics

Once enabled under **Access**, `GET /metrics` serves Prometheus metrics: per destination
the last success, result, duration and backup statistics; per repository its size, free
space and last check; and the number of running and waiting jobs. Prometheus
authenticates with the metrics token or as a user who may operate at least one source.
The metrics are listed in [api.md](docs/api.md#metrics).

## Repository checks and compaction

At `maintenance_time`, repositories run `borg check` every so many days (optionally with
`--verify-data`) and `borg compact` weekly, as configured; compaction can also follow
every prune. **Run check** starts a check at once. Every backup records the repository's
deduplicated size; the free space of local repositories is read every 10 minutes. The
overview shows failed or overdue checks, low disk space and keys that were never
exported. Details: [repository maintenance](docs/backup-management.md#repository-maintenance).

## Hooks

A source can run shell commands before and after `borg create`, for example to take
and remove a snapshot. They run as the service account (locally, or on the source host
in the SSH session of a pull backup), each with a time limit. A failing before-hook
fails the run; the after-hook runs whenever the before-hook succeeded, also after a
failed create, and its failure turns the run into a warning. Details and environment
variables: [hooks](docs/backup-management.md#hooks).

## Downloads and cleanup of restore folders

**Download as .tar** asks the server for a one-time link, which the browser opens and saves; the server streams the selection with `borg export-tar` while holding a shared
repository lock. It is refused when the repository stays busy for 30 seconds; a restore,
which waits, is the alternative. `download_max_bytes` limits or disables downloads.
Each download is a job and audited.

With **Remove restores after** (`restore.keepDays`), a daily cleanup at
`maintenance_time` removes the folders that the source's restores created more than that
many days ago, and nothing else. See
[downloads and cleanup](docs/backup-management.md#restores-downloads-and-cleanup).

For restore directories without `keepDays`, an example script that removes everything in
`/local/_RESTORE` of an external source after 14 days (for backed-up sources the archive
folders are one level deeper, `/local/_RESTORE/*/[1-9]*`):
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


# API for scripts

The web UI and scripts use the same JSON API under `/api`, described in
[docs/api.md](docs/api.md). Scripts authenticate with HTTP Basic on every request
(a successful verification is remembered for five minutes) and see what the user's
access levels allow. Writes are JSON; writes to `/api/admin` also need the header
`X-Requested-With: borg-webgui`. For example, to start a backup and follow its job:

```Shell
curl -u ops:PASSWORD -H 'Content-Type: application/json' -d '{}' https://backup.example.org/api/destinations/web-local/run
curl -u ops:PASSWORD https://backup.example.org/api/jobs/JOB_ID
curl -u ops:PASSWORD https://backup.example.org/api/jobs/JOB_ID/log
```

Passwords are set in the web UI, with `npm run setup -- NAME` (a new administrator) or
through `/api/admin`; only Argon2 hashes are stored.


# Restore index

> [!NOTE]
> The server builds and refreshes the restore index of every destination itself, after
> each backup and with each run of an external source's destination. The commands
> below are for maintenance and for indexes the server does not manage. The equivalent
> of the server's refresh is
> ```Shell
> BORG_WEBGUI_INDEX_REPO=/path/to/repository node src/bot/tree.js -c -a server-data-tree.bin /server-
> ```
> if the backups are named like `server-2023-12-31-011505`.

The [data structure](INTERNALS.txt) required for out-of-core direct access to all backup data is initially created with
```
node src/bot/tree.js -c -m server-data-tree.bin
```
Use separate data trees for different backups. Data trees tend to get pretty big for large backup sets, choose their location accordingly.

> [!IMPORTANT]
> For borg-webgui to work correctly, backups have to be strictly named after the scheme `BACKUPNAME-YYYY-MM-DD-hhmmss`. `BACKUPNAME` is an arbitrary name, typically comprised of hostname and directory (without `/`!). The remainder is the date and time of the backup. The server names the archives of its destinations this way; external writers have to do the same.

Data trees have to be named the same way as the included backups, with the extension `-data-tree.bin`, e.g. `server-root-data-tree.bin` will contain backups named like `server-root-2023-12-17-010000`.

You can combine initial creation (`-c`) with adding (several) backups to the data tree. Without `-c` the old data tree is read in and additional backups are added or removed to/from it. For initial setup and not too large backup sets, it is reasonable to [do that in-memory](#in-memory-parameters):
```
node src/bot/tree.js -c -m server-data-tree.bin +BACKUP_1 +BACKUP_2 -BACKUP_3
```
This will add BACKUP_1 and BACKUP_2 and remove the data from BACKUP_3 (not useful while creating a data tree for the first time). Archives are read with `borg list` from the repository in `BORG_WEBGUI_INDEX_REPO`; an argument ending in `.json` (`+server-2023-12-31-011505.json`) instead reads a saved `borg list --json-lines` listing of that archive.
Using `/REGEX` will use `borg list` to find available backup names automatically, and add and/or remove backups that are (still) accessible automatically. Note that due to the strict naming requirements, the regex must typically be the same as the base name at the moment.

For larger backup sets, it requires much less RAM when doing this out-of-core, i.e. incrementally. Instead of option `-m` use `-i` for a single iteration, `-a` for repeatedly adding/removing all given backup sets. Using that together with `/REGEX` is the most common form (see top of chapter). Incrementally changing the data tree is much slower than in-memory, especially if multiple changes have to be applied.

All `tree.js` output uses the indexed `bOt1` format, which one-backup mode needs to be fast; older `bOt0` files remain readable but are scanned. Normal archive additions and removals upgrade a file; to upgrade one at once, without accessing Borg, use:

```Shell
node src/bot/tree.js -i server-data-tree.bin
```

Back up the data tree before upgrading if you need to run an older server: older releases cannot read `bOt1`. See [INTERNALS.txt](INTERNALS.txt) for index storage and query costs.

## In-memory parameters

Increase available memory for node by using this environment variable:
```Shell
NODE_OPTIONS=--max-old-space-size=16384
```


# Development and tests

```Shell
npm run check        # typecheck, lint, build, and all tests
npm start            # build, then start the server with source maps
```

The server and the web UI are strict TypeScript, with checks for possibly missing
array/map entries. `npm run build` and `npm run typecheck` use TypeScript **7.0.2**
(the native `tsc`, installed as `@typescript/native`). The `typescript` dependency
is an alias for `@typescript/typescript6` **6.0.2**, used only by typescript-eslint's
compiler API. This follows [TypeScript's side-by-side installation guidance](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-60).
The compiler commands never use that older version.

`npm run lint` checks the TypeScript server and web UI for unsafe values, unhandled
promises, misused async callbacks, explicit `any`, and non-null assertions, and checks
common JavaScript correctness rules in the index CLI, binary reader, build script, and
tests.

All sources live in `src/`:

| Folder | Contents |
| --- | --- |
| `src/` | entry points `server.ts` (the server) and `setup.ts` (`npm run setup`), shared types |
| `src/http/` | Express routes of the API, the pages and `/metrics` |
| `src/auth/` | users, grants, sessions and sign-in throttling |
| `src/config/` | `server.json`, `management.json` (schema, store, migration), destinations, exclusion templates |
| `src/backup/` | backup runs and their runtime, schedules, Borg processes and logs, repository locks, maintenance |
| `src/restore/` | restore jobs and folders, downloads, restore patterns, browsing the restore index |
| `src/state/` | job, session and event state (`var/`), the event bus, the instance lock |
| `src/monitoring/` | destination health and e-mail notifications |
| `src/bot/` | the index CLI (`tree.js`) and the binary reader (`dbuffer.js`) |
| `src/web/` | the web UI |

The web UI (TypeScript with JSX, `tsconfig.web.json`) compiles to `public/app/` and is
served through an import map, without a bundler; `public/` also holds the static page and
icons. The binary reader and the index CLI remain JavaScript; `dbuffer.d.ts` describes
the reader for the server, and the build copies both to `dist/bot/`. Tests are in `test/`.

`npm test` builds and runs the tree, index, server and UI regression tests: every view
in jsdom against a fake API and event stream, and one end-to-end test of the compiled
UI against the real server. Tests use temporary directories and fake `borg`/`ssh`
executables; when Borg 1 is installed, they also create temporary repositories to
verify backup archives, downloads and run statistics. Set `BORG2_BINARY` to an absolute executable path to include the encrypted Borg 2 integration test.

CI runs the same checks on Node.js 24 with Borg installed. When updating dependencies,
retain the lockfile and both TypeScript aliases so building and linting stay
reproducible.


# Bugs, Limitations, Contributions

## Side notes

- Removing backups from the data tree will *NOT* reunite data that has been split by that backup.

  For example consider a data tree, that has a file in version a in backup sets 1, 2, and 4, and in version b in backup set 3 (e.g. renamed for set 3 and moved back again for set 4). That leaves backup possibilities 1+2, 3, and 4. After removing backup set 3, it will still be 1+2 and 4, though these two are the same. If the data tree is recreated from backup sets 1, 2, and 4 from scratch, backup possibilities will be only the single 1+2+4.

- Symlinks are displayed and can be selected accordingly

- Files are considered to be different, if their sizes or modification times differ. borg-webgui does not check any checksums, because extracting those slows down `borg list` significantly.

- `borg extract` is still a relatively slow operation. Restores run one at a time per repository. Future changes in borg might help, as the used `pp` and `pf` patterns could be optimized easier than others, but that requires changes to the borg archive structure.


## Bugs

Bug tracking is not set up yet.

[ ] write buffer full\
  (node:414855) MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 drain listeners added to [WriteStream]. Use emitter.setMaxListeners() to increase limit
  (Use `node --trace-warnings ...` to show where the warning was created)\
  To be recreated...

[ ] (incompatible) Optimization of on-disk data structure\
  Use `null` for "no entry" in write_tree()/read_tree(). Use relative offsets. Relative dates have already been tested, not useful enough for the additional overhead.


## Limitations

- One installed Borg major version per server. Changing the executable does not convert repositories.
- Backups have to be strictly named `BACKUPNAME-YYYY-MM-DD-hhmmss` (e.g. `server-2023-12-31-011505`). That may change in the future.


## Contributions

Bug reports, patches, merge requests welcome.

Processing on my side can take a while, though.
