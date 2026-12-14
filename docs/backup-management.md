# Scheduled backup management

The TypeScript server now runs the backup workflow alongside restore browsing. It
supports Borg **1.x** (matching the supplied scripts), OpenSSH, and Linux/Unix
socket forwarding. It does not run backups while you configure or test this
checkout: a definition must be enabled for its schedule, or explicitly run.

## Setup and configuration

```sh
npm ci
npm run build
npm run setup -- admin
npm start
```

`setup` reads a new administrator password from an interactive terminal without
echoing it, writes only an Argon2 hash, and creates `etc/server.json` if necessary.
It refuses to replace an existing user. With an existing `config.js`, its server
and restore settings are preserved when writing JSON. Existing JavaScript hooks
cannot be serialized into JSON; keep the legacy entry configuration if you need
those hooks, or migrate their behavior into a server extension.

The primary files, relative to the server's working directory, are:

| File | Purpose |
| --- | --- |
| `etc/server.json` | Ports, legacy restore trees, cache limits, history retention and client confirmation thresholds |
| `etc/management.json` | Backup definitions, schedules, users, grants and repository/SSH credentials |
| `var/state.db` | SQLite database: backup, initialization and restore jobs, scheduled-slot records, the audit log and web sessions |
| `log/backups/RUN_ID.log` | Readable Borg/SSH output (one progress summary a minute) and JSON statistics, with configured passphrases redacted |
| `log/HANDLE.log` | Output of a restore request (`borg extract --list`) |
| `data/managed/ID-data-tree.bin` | Automatically generated restore index |

`var/state.db` is written in WAL mode; `state.db-wal` and `state.db-shm` belong to
it and must be kept (or backed up) together with it. Stop the server before
copying the files, or use `sqlite3 var/state.db ".backup copy.db"`. Earlier versions
kept runs in `var/backup-state.json`; it is imported on the first start and renamed
to `var/backup-state.json.migrated`, which can be deleted afterwards. Jobs,
slot records and audit entries older than `job_history_days` in `server.json`
(default 400) are removed; log files stay on disk.

Configuration and state files are written as mode `0600`; newly created private
directories use `0700`. Management saves are serialized, validated, and replaced
atomically. Stale edits receive a conflict response instead of silently losing
another administrator's change. Keep these files with your server's persistent
data. Credentials are plaintext secrets in this private JSON file; they are never
returned by the administration API. Back up the configuration securely.

Set `BORG_WEBGUI_CONFIG_DIR` to use another directory for `server.json` and
`management.json`. The working directory still determines `var`, `log`, `data` and
relative restore paths. Run **one server instance per working directory**.

`etc/server.example.json` is a minimal server configuration. The server prefers
`etc/server.json`; `config.js` remains a compatibility fallback. On first start,
legacy user hashes are imported into `management.json`. The account named `admin`
is made an administrator; if it does not exist, the first legacy account is made
an administrator. Other legacy accounts retain browsing/restoring access to all
backups and gain no backup-run permissions. After import, user changes belong in
the access page, not the legacy authentication object. Invalid JSON or an invalid
management document stops startup instead of resetting permissions.

Use HTTPS for deployments that are accessed over a network. The status endpoint,
backup listings, and logs require authentication and are filtered by permissions.
Legacy extensions that accessed status anonymously must send credentials.

### Sign-in and sessions

The web UI (`/`) shows its sign-in view whenever the server has no session for the
browser and continues where it was afterwards. The administration pages send the
browser there as `/?next=PAGE` and get it back after signing in; `/login.html` leads
there too. **Sign out** is in the user menu at the top right (and in the navigation of
the administration pages).
A sign-in creates a session: the browser receives the cookie `borg_session`
(`HttpOnly`, `SameSite=Strict`, `Path=/`, and `Secure` when served over HTTPS), and
`var/state.db` stores only a SHA-256 hash of it with the user, times, client address
and user agent. A session ends after `session_idle_minutes` without a request
(default 480) and at the latest `session_max_days` after sign-in (default 7); the
cookie itself lasts until the browser is closed. Disabling or deleting a user ends
all of their sessions; a new password ends the user's other sessions.

Scripts keep using HTTP Basic authentication on every request
(`curl -u user:password https://host/api/status`). A successful Basic verification is
remembered for five minutes. The API answers requests of the web UI (header
`X-Requested-With: borg-webgui`) and event streams with a plain 401, so the browser
never shows its own Basic-auth dialog.

Failed sign-ins, by form or Basic authentication, are counted per user name and per
client address in memory. From the fifth failure on, the next attempt must wait
1, 2, 4, … seconds (at most a minute); earlier attempts get `429` with
`Retry-After` without checking the password. `login_lockout_failures` failures
(default 10) lock the user for `login_lockout_minutes` (default 15), also for the
correct password and for scripts. Counters are forgotten after a restart or when
no failure happened for the lockout period.

| API | Purpose |
| --- | --- |
| `POST /api/session` `{ "user", "password" }` | Sign in; returns the user (ID, administrator flag, grants) |
| `GET /api/session` | The signed-in user, or 401 |
| `DELETE /api/session` `{}` | Sign out |

Every write must be JSON and, when the browser sends an `Origin`, come from the same
origin. Writes authenticated by the session cookie, and all `/api/admin` writes,
also need the header `X-Requested-With: borg-webgui`, which other sites cannot send;
the older `X-Borg-Admin: 1` is still accepted.

## Backup administration

Open **Sources** in the top bar (`/admin-backups.html`). Add a source
with one or more absolute paths and choose local filesystem or SSH pull. Use
**Add destination** to attach another repository to that source. Each
destination has its own archive prefix, credentials, schedule, exclusions,
retention, compression and restore-index settings. **Save source** saves
the shared settings and all destinations together.

The archive prefix identifies the destination's restore tree and access grants.
Create a new destination to change the prefix. Use distinct prefixes for other
writers sharing a repository. Existing definitions appear as sources with one
destination and retain their archive prefixes on save.

New destinations start with scheduling disabled. **Run now** queues the selected
destination using its saved configuration. Repository initialization is a separate action and requires
a stored passphrase; new repositories use `repokey-blake2` encryption. Existing
repositories, including ones with another encryption mode, are used without
reinitialization. Repository keys must be exported and kept separately according
to your Borg recovery procedures.

The local/active workflow replaces `borg.sh`:

1. Create an archive named `ID-YYYY-MM-DD-hhmmss` (timestamp in UTC).
2. Use lz4 by default, no atime/BSD-flag recording, numeric ownership, one filesystem
   per source, and cache-tag exclusions. Compression and filesystem/cache options
   are editable. Source paths are passed as arguments, not interpolated shell code.
3. For exit codes 0 or 1, prune only archives named
   `ID-YYYY-MM-DD-hhmmss`. The defaults keep 14 daily, 8 weekly, 24 monthly and
   10 yearly archives. A failed create skips pruning and indexing.
4. Optionally compact on the server to reclaim repository space. Compaction starts
   disabled, as it was absent from the supplied scripts.
5. Refresh the binary restore tree through `tree.js -c -a`; newly indexed backups
   appear in both restore views. Index failure makes the run fail even if the
   archive itself was created successfully. Logs distinguish these stages.

Local mode reads the filesystem on the server, or a filesystem already mounted
there. A local mode repository may be an absolute/relative path or a Borg SSH
repository address. A repository's SSH host key must already be trusted by the
service account. Repository initialization is never automatic during a backup.

In **Run history**, filter by destination or open a run to watch its output.
The viewer shows the last 64 KiB and then follows the log as it is written
(`GET /api/runs/RUN_ID/log/stream`, same permission as the log itself).
Use **Download log** to read the complete file. History includes run status,
timing, archive size, compressed and deduplicated bytes, and file count when
Borg reports them. Summary statistics cover the loaded runs matching the current
filter. The page loads the newest 100 runs; **Older** fetches the next 100 once
the loaded ones are exhausted. `GET /api/admin/runs?before=ISO-TIME&limit=N`
(at most 500) pages the same way for scripts.

Exit code 1 appears as a warning. A failed run leaves other queued destinations
eligible to run. The server executes one destination at a time.

### Repository locks and waiting jobs

Borg allows one writer (create, prune, compact, init) or several readers (restore,
`borg list` for the restore index) per repository. The server coordinates all Borg
processes it starts itself, so they wait for each other instead of failing inside
Borg:

- A restore requested while a backup writes to the same repository is shown as
  waiting, with the job it waits for (for example "Waiting for the repository; in
  use by backup Web to Local array (create archive)") and the time since when. It
  starts as soon as that step finishes, before the backup's prune step.
- A backup that finds a restore running on its repository shows **Waiting** in Jobs
  and in the run history, with the restore it waits for.
- Restores run one at a time per repository and in parallel across repositories;
  a queued restore names the restore ahead of it.
- Queued backups name the run they are queued behind.
- The backup timeout counts from the moment the run holds its repository.
- A scheduled run that is still waiting when its next slot is due is recorded as
  **Skipped** instead of piling up.

Borg's own lock wait (`lock_wait_seconds` in `server.json`, default 600) then only
covers programs outside this server, such as another host writing to a shared
repository or an administrator running `borg` by hand. When Borg reports such a
lock, the job waits and retries after 1, 2, 5 and then every 10 minutes, and names
the holder from the repository's `lock.roster` when the repository is a local path.
Scheduled backups stop retrying at their next slot, restores after 12 hours.
Cancelling a Borg process gives it 60 seconds to release its lock before it is
killed, and `BORG_HOSTNAME_IS_UNIQUE=yes` lets Borg remove locks left by dead
processes of this host.

### Live updates

The pages do not poll. They load their data once and then follow one
Server-Sent-Events stream, `GET /api/events` (cookie or Basic authentication):

| Event | Data | Sent to |
| --- | --- | --- |
| `job` | `{ kind, run }` for backups and initializations, `{ kind: "restore", restore }` for restores, after every change of state or message | Users who may run the destination, or see the restore |
| `progress` | `{ id, progress }` of a running backup, at most once per second | Users who may run the destination |
| `schedule` | `{ nextRuns }` when next run times change | Their destinations a user may browse or run |
| `config` | `{ revision }` after every configuration change | Everyone |
| `legacy` | `{ entry }`, a new line of `borg_backup_log` | Administrators |

Permissions are checked for every event, with the user's current grants. A
comment line every 25 seconds keeps proxies from closing the stream; the stream
ends when its session ends. After a reconnect the page reloads its data, and it
refreshes it every five minutes in case anything was missed. A reverse proxy must
not buffer these responses (they carry `X-Accel-Buffering: no` for nginx).

### Progress and stages

`borg create` runs with `--log-json --progress` (locally and on the source host in
pull mode; `--json` still delivers the final statistics). The server turns Borg's
JSON lines into the run log as `HH:MM:SS LEVEL message` (UTC), and replaces the
per-file progress by one summary line a minute and one at the end:

```
03:21:08 WARNING /srv/missing: [Errno 2] No such file or directory: '/srv/missing'
03:22:08 1,214,331 files, 38.4 GB read, 2.1 GB new
```

A running backup has `progress`: `{ files, originalBytes, compressedBytes,
deduplicatedBytes, path, updatedAt, expectedFiles?, percent? }`. `expectedFiles` is
the file count of the destination's last successful backup and `percent` is
`files / expectedFiles`, at most 99 — an estimate, not a promise. It is sent as a
`progress` event (at most once a second), included in the run while it is active,
and saved to the job every 30 seconds. Lock timeouts are recognized by Borg's
`msgid` `LockTimeout` (plain text as a fallback).

Each run records its `stages` (`{ name, startedAt, finishedAt, exitCode }`):
`connect` (pull mode, until the source host's Borg reaches the repository),
`create`, `prune`, `compact`, `index`, or `initialize`. The run output panel shows a
progress bar, the numbers and the current path while the backup runs, and the
stages with their durations once it has finished. **Jobs** shows the same for every
job, with the log followed live and a Warnings tab; the overview shows the
percentage.

## Remote/pull mode

Pull mode replaces `borgpull.sh` and the remote `borg.sh` invocation with
server-managed Borg commands. The source host needs:

- Borg 1.x and `socat` in the remote account's PATH;
- SSH key authentication from the server and permission to read the source paths;
- an SSH daemon that permits remote Unix-domain socket forwarding;
- sufficient remote Borg cache/config space and any required repository key.

The service creates a unique private local Unix socket. Each accepted connection
runs `borg serve --append-only --restrict-to-repository ABSOLUTE_REPOSITORY`.
OpenSSH forwards a unique remote socket to it using `-R`. On the source host,
Borg runs with a `BORG_RSH` command that connects to that socket through `socat`.
The repository path must be absolute on the server. `backupall.sh` and a separate
local `socat` daemon are no longer needed.

The command and optional repository passphrase go through SSH stdin. The
passphrase is absent from SSH process arguments and API responses. SSH is
noninteractive (`BatchMode`, strict existing host-key behavior) and fails if
forwarding cannot be established. Known-host entries and private-key files are
managed by the service account; an SSH agent can unlock encrypted identity files.
The credential's identity-file path selects the key for this SSH connection.

After the remote create finishes, the socket server and its child processes are
closed and local socket files are removed. Prune and optional compact then run
locally with the stored repository credential. Cancellation, timeout, and server
shutdown terminate the active process group. A remote trap removes its forwarded
socket on ordinary exit; a host crash or forced remote termination may leave a
uniquely named `/tmp/borg-webgui-UUID.sock` to clean up on that source host.
Append-only is Borg's storage-level behavior, not a replacement for trusting the
source account or protecting repository credentials.

See [Borg's pull-backup documentation](https://borgbackup.readthedocs.io/en/stable/deployment/pull-backup.html)
and [repository-server restrictions](https://borgbackup.readthedocs.io/en/stable/usage/serve.html).

## Scheduling and restart behavior

Each destination contains a frequency (`daily`, selected weekdays, or selected
month days), one or more exact 24-hour `HH:MM` times, and an IANA timezone. The
initial time is `03:00` in the server's timezone. The UI displays the next run in
the viewer's local timezone. Weekly day numbers are Monday=1 through Sunday=7.
Month days that do not exist in a particular month are skipped.

The scheduler checks every ten seconds. It records each slot before queuing the
run, so a normal process restart in that minute does not repeat it. Repeated DST
wall-clock times run once at their first occurrence; missing times are skipped.
Every slot leaves a record in the run history:

- A slot that was due while the server was not running appears as **Skipped**,
  "Missed: the server was not running at 03:00 (Europe/Berlin)". The server looks
  back at most seven days and never before it first saw the destination, so an
  upgrade or a long outage does not produce a flood of records.
- A slot that is due while the destination's previous run is still queued or
  running appears as **Skipped**, "Skipped: the previous run was still active".
- With **Catch-up window** (`catchUpHours` in the schedule, 0–48, default 0), the
  latest missed slot runs once when the server starts within that many hours
  after it, as a **Catch-up** run ("Catch-up for 03:00"). Older missed slots are
  only recorded. No catch-up starts when a regular slot is due at the same time.

There is no automatic retry of failed runs; use Run now after inspecting a failure.

A backup run snapshots its definition and credential when queued. Restore requests
also snapshot their repository, destination, arguments and credential environment
when accepted, so later edits cannot redirect queued restores. Another run of the
same definition is rejected until the queued/running operation finishes or is
cancelled. Different backups queue behind each other. The per-backup timeout
starts when the run first holds its repository. On restart, backups,
initializations and restores that were queued, waiting or running become
**Interrupted**; inspect the repository before retrying. The service does not
break Borg locks or assume that an interrupted archive is complete. A normal
shutdown (SIGTERM) terminates running Borg processes with the same 60-second grace
period as a cancellation.

An index is bound to its repository identity. Changing a repository hides its old
index immediately, and the next backup rebuilds it from scratch. Reusing a removed
ID with a different repository likewise cannot expose its former index. Relative
filesystem repositories are anchored to the server working directory, including
during extraction.

Removing a source or destination retains repository archives, restored data,
existing indexes and run logs. It removes the affected managed restore listings
and their specific user grants. Removing a credential in use is rejected. The final enabled
administrator cannot be removed or disabled.

## Users, credentials and exclusion helpers

Open **Access** in the top bar (`/admin-access.html`) to add/edit/remove users and repository credentials.
New web passwords require at least twelve characters. A blank password or
passphrase field retains an existing secret; a separate checkbox explicitly
removes a stored repository passphrase. The browser clears secret fields after a
successful save. All management writes require JSON, a same-origin check and the
`X-Requested-With: borg-webgui` header. Revision numbers protect concurrent
configuration edits.

Administrators can configure sources, repositories, credentials and arbitrary
absolute paths available to the service account. This is a trusted operator role.
Other accounts receive independent per-backup grants:

| Permission | Allows |
| --- | --- |
| Browse | Read backup names, directory listings and the restore tree |
| Restore | Request extraction; see, cancel and read the logs of that backup's restores |
| Run | Start/cancel backup runs and read their run records/logs |
| Administrator | All backup permissions plus configuration and user administration |

A grant for `*` includes future backups. Web permissions do not change filesystem
permissions on restored data. Restores are saved as jobs, so these rules hold
across restarts; the user who requested a restore can always see, cancel and read
it. Restore logs written before `var/state.db` existed have no saved job and are
available only to administrators.

## Restores

A restore request becomes a job. Restores run one at a time per repository and in
parallel across repositories; each extracts into its own folder,
`RESTORE_DIRECTORY/ARCHIVE/USER-HANDLE`. **Cancel** in Jobs or in the restore tray (or
`POST /api/restores/JOB_ID/cancel`) is available to the requester, administrators
and users with the Restore permission for that backup. A queued restore, or one
waiting for its repository, is cancelled at once and leaves the queue. A running
`borg extract` receives SIGTERM and is killed after 60 seconds if it has not
exited; files extracted so far stay in the restore folder.

## Audit log

The access page shows the newest 100 audit entries (**Load more** for older ones);
`GET /api/admin/audit?before=ISO-TIME&limit=N` returns them to administrators.
Entries record the time, the acting user, the action and its target:

| Action | Recorded details |
| --- | --- |
| `source.save`, `source.delete` | Destination IDs, added and removed destinations |
| `destination.save`, `destination.delete` | Whether the destination was created |
| `user.save`, `user.delete` | Created, administrator and enabled flags, added/removed grants, whether the password changed |
| `credential.save`, `credential.delete` | Created, whether the passphrase changed or is set, SSH key file path |
| `backup.run`, `backup.cancel`, `initialize.run`, `initialize.cancel` | Job ID |
| `restore.request`, `restore.cancel` | Job ID and handle; for requests the archive, number of paths and first path |
| `session.login`, `session.logout` | Client address (sign-in only) |
| `session.failed` | Client address and method (`password` or `basic`); user and target are the name that was tried |
| `session.lockout` | Client address and the end of the lockout |

Passwords, password hashes and passphrases are never recorded. Scheduled and
catch-up runs are not user actions and appear only in the run history.

Exclusion templates cover Linux virtual filesystems/temp directories, rebuildable
application caches, trash/recycle bins, optional development dependencies, and the
service's own backup/restore outputs. The original supplied base and replacement
exclude lists are also available as optional templates, including their
site-specific paths. **Preview combined exclusions** shows the final patterns.
Automatic output and repository exclusions use literal Borg path prefixes. User
patterns retain their normal matching semantics. Local source runs automatically
exclude configured local repository paths, including sibling destinations under
the source directory. Databases,
virtual machines and application state may need their own quiescing/snapshot
workflow. Development dependencies are not excluded by default.

## Validation

`npm run check` runs native TypeScript 7 checking, typed ESLint, and regression
tests. Tests use temporary directories, simulated Borg and SSH commands, a local
socket relay, HTTP permission checks and DOM admin forms. With Borg 1 installed,
the suite also creates temporary repositories and verifies that manual and
scheduled destinations produce separate archives, apply exclusions, and retain
statistics across a restart. CI installs Borg for this test.
