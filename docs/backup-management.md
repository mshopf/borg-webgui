# Scheduled backup management

The server runs backups of local and SSH-pulled sources, keeps the restore indexes
and maintains the repositories. It supports Borg **1.x**, OpenSSH, and Linux/Unix
socket forwarding. Nothing runs until a destination's schedule is switched on or it
is run explicitly.

## Setup and configuration

```sh
npm ci
npm run build
npm run setup -- admin
npm start
```

`setup` reads a new administrator password from an interactive terminal without
echoing it, writes only an Argon2 hash, and creates `etc/server.json` if necessary.
It refuses to replace an existing user. A deployment that still has `config.js` is
converted first with `npm run setup -- migrate` (see
[migration](#migration-to-configuration-version-2)).

The primary files, relative to the server's working directory, are:

| File | Purpose |
| --- | --- |
| `etc/server.json` | Ports, cache limits, history retention, session and lockout settings, `stale_hours`, client confirmation thresholds |
| `etc/management.json` | Version 2: sources with their destinations, repositories, credentials (without passphrases) and users with their access levels |
| `etc/secrets/credential-ID` | The passphrase of a credential, exactly as entered (directory `0700`, files `0600`) |
| `etc/secrets/webhook-token`, `etc/secrets/metrics-token` | Bearer tokens of the notification webhook and of `/metrics` |
| `etc/management.v1.json`, `etc/server.v1.json` | The originals of a migrated configuration |
| `var/state.db` | SQLite database: jobs (backups, index refreshes, repository initializations, checks and compactions, restores), scheduled-slot records, repository sizes and check results, what notifications reported, the audit log and web sessions |
| `var/server.pid` | Process ID of the running server; a second server in the same directory refuses to start (the file of a server that died is taken over) |
| `log/backups/JOB_ID.log` | Readable Borg/SSH output (one progress summary a minute) and JSON statistics, with the passphrase redacted |
| `log/HANDLE.log` | Output of a restore request (`borg extract --list`) |
| `data/managed/ID-data-tree.bin` | Restore index of a destination (`TREE.repository.json` binds it to its repository) |
| `data/managed/ID-data-tree.sqlite` | SQLite restore index of a destination in [shadow mode](#sqlite-restore-index-shadow-mode), with its `-wal`/`-shm` files and its own `.repository.json` |

`var/state.db` is written in WAL mode; `state.db-wal` and `state.db-shm` belong to
it and must be kept (or backed up) together with it. Stop the server before
copying the files, or use `sqlite3 var/state.db ".backup copy.db"`. Earlier versions
kept runs in `var/backup-state.json`; it is imported on the first start and renamed
to `var/backup-state.json.migrated`, which can be deleted afterwards. Jobs that
finished more than `job_history_days` (`server.json`, default 400) ago and older audit
entries are removed, together with the logs of removed restores (so that a later
restore with the same handle starts with an empty log); other log files stay on disk.
What health is computed from stays: per destination (and repository), repository and
source the newest job, the newest finished one, the newest success and the newest
outcome that is not a user's cancellation. Restores of a source with `keepDays` stay
until the cleanup handled their folder. Records of scheduled slots, which keep a slot
from running twice, are kept for 60 days or `job_history_days`, whichever is longer.

Configuration and state files are written as mode `0600`; newly created private
directories use `0700`. Management saves are serialized, validated, and replaced
atomically. Every source, repository, credential and user has its own revision: a
save names the revision it read, so a stale edit gets a conflict instead of silently
losing another administrator's change, while edits of different objects never
conflict. A deleted object's revisions are not reused: `revisionFloor` in
`management.json` keeps the highest revision of any removed object, and a new object
starts above it. Passphrases are plaintext secrets in `etc/secrets`; they are never returned
by the API, written to logs or recorded in the audit log. A save writes new secret files
before the document and removes deleted ones after it; when the document cannot be
written, the secrets are put back. Secret files of a save interrupted by a crash
(`credential-ID` without a credential, temporary files) are removed at the next start.
Back up `etc` securely.

Set `BORG_WEBGUI_CONFIG_DIR` to use another directory for `server.json`,
`management.json` and `secrets`. The working directory still determines `var`, `log`,
`data` and relative paths. Run **one server instance per working directory**.

`etc/server.example.json` is a minimal server configuration. Invalid JSON or an
invalid management document stops startup instead of resetting permissions.

Use HTTPS for deployments that are accessed over a network. The status endpoint,
backup listings, and logs require authentication and are filtered by permissions.

### Sign-in and sessions

The web UI (`/`) shows its sign-in view whenever the server has no session for the
browser and continues where it was afterwards; `/?next=PATH` returns to `PATH` (a path on
this server) after signing in. **Sign out** is in the user menu at the top right.
A sign-in creates a session: the browser receives the cookie `borg_session`
(`HttpOnly`, `SameSite=Strict`, `Path=/`, and `Secure` when served over HTTPS), and
`var/state.db` stores only a SHA-256 hash of it with the user, times, client address
and user agent. A session ends after `session_idle_minutes` without a request
(default 480) and at the latest `session_max_days` after sign-in (default 7); the
cookie itself lasts until the browser is closed. Disabling or deleting a user ends
all of their sessions; a new password ends the user's other sessions. Each session is
bound to a fingerprint of the password hash it was started with, so a changed password
ends old sessions even if the server stopped before deleting them; sessions from
before this binding existed end once, after the upgrade. Open event and log streams
check the session, the account and the access level again before they send anything.

Scripts keep using HTTP Basic authentication on every request
(`curl -u user:password https://host/api/status`). A successful Basic verification is
remembered for five minutes. The API answers requests of the web UI (header
`X-Requested-With: borg-webgui`) and event streams with a plain 401, so the browser
never shows its own Basic-auth dialog.

Failed sign-ins, by form or Basic authentication, are counted per user name and per
client address in memory. From the fifth failure on, the next attempt must wait
1, 2, 4, … seconds (at most a minute); earlier attempts get `429` with
`Retry-After` without checking the password. Attempts still being checked count as
failures, so parallel requests cannot get past the delay. `login_lockout_failures`
failures (default 10) lock the user for `login_lockout_minutes` (default 15), also for
the correct password and for scripts. Counters are forgotten after a restart or when
no failure happened for the lockout period. At most four passwords are checked at
once (Argon2 takes 64 MiB each) and 32 more wait; further sign-ins get `429`. A
password changed or an account disabled while its password is being checked wins:
the attempt fails.

| API | Purpose |
| --- | --- |
| `POST /api/session` `{ "user", "password" }` | Sign in; returns the user (ID, administrator flag, access levels) |
| `GET /api/session` | The signed-in user, or 401 |
| `DELETE /api/session` `{}` | Sign out |

Every write must be JSON and, when the browser sends an `Origin`, come from the same
origin. Writes authenticated by the session cookie, and all `/api/admin` writes,
also need the header `X-Requested-With: borg-webgui`, which other sites cannot send;
the older `X-Borg-Admin: 1` is still accepted.

## Configuration model

- A **source** is what is backed up: absolute paths on this server (`local`), paths on
  another host pulled over SSH (`ssh-pull`), or archives another program writes
  (`external`; the server only keeps their restore index). Its exclusions, Borg
  options (one file system, cache tags), restore directory and extract arguments
  apply to all its destinations.
- A **destination** puts a source into one repository on its own schedule, with its
  own retention, compression, timeout and additional exclusions (`extraPatterns`). Its
  ID is the archive prefix (`ID-YYYY-MM-DD-hhmmss`) and the name of its restore index;
  to change it, add a new destination. Destination IDs are unique, and none may be
  another's prefix followed by `-`, so that a prune never matches another
  destination's archives. Two destinations of one source use different repositories
  (compared by their normalized location). A destination ID that still has job history
  of another source cannot be added (`409`), so that history never appears under the
  wrong source; it can be reused once that history is older than `job_history_days`.
- A **repository** is a Borg repository (`location`: a path, relative to the server's
  working directory, or a Borg SSH address) with an optional credential and
  maintenance settings (scheduled checks, compaction; see
  [repository maintenance](#repository-maintenance)). Several sources may share one.
- A **credential** holds a passphrase and/or an SSH identity file. A repository's
  credential provides the Borg passphrase (and the SSH key for remote repositories); an
  SSH pull source's credential provides the key for the source host.
- A **user** has an access level per source (see [access levels](#users-and-access-levels)).

New destinations start with scheduling disabled. **Run now**
(`POST /api/destinations/ID/run`) queues the destination with its saved
configuration. Repository initialization is a separate action on the repository
(`POST /api/admin/repositories/ID/initialize`) and requires a stored passphrase; new
repositories use `repokey-blake2` encryption. Existing repositories, including ones
with another encryption mode, are used without reinitialization. Export the key of an
encrypted repository (**Export key**, see [repository maintenance](#repository-maintenance))
and keep it separately according to your Borg recovery procedures.

Administrators edit this model in the web UI: **Sources** (each source with its
destinations, schedules and retention), **Repositories** (repositories, Initialize and
credentials) and **Access** (levels per user and source, users, the audit log); see the
README's [web UI](../README.md#using-the-web-ui). Each object is saved on its own with the revision it was read
at, so two administrators editing different objects never conflict; when the same
object was saved meanwhile, the UI keeps the draft and offers to reload. Passphrases and
passwords are write-only in the UI as in the API. Every setting is also available
through the API described in [api.md](api.md).

A backup run:

1. Create an archive named `ID-YYYY-MM-DD-hhmmss` (timestamp in UTC).
2. Use lz4 by default, no atime/BSD-flag recording, numeric ownership, one filesystem
   per source, and cache-tag exclusions. Compression and filesystem/cache options
   are editable. Source paths are passed as arguments, not interpolated shell code.
3. Check that the repository is the one the definition was created for (see
   [repository identity](#repository-identity)).
4. For exit codes 0 or 1, prune only archives named
   `ID-YYYY-MM-DD-hhmmss`. The defaults keep 14 daily, 8 weekly, 24 monthly and
   10 yearly archives. A failed create skips pruning and indexing. The source editor
   previews what these rules keep once the schedule has run for long enough (one
   archive per scheduled day, Borg's rules applied newest first): how many archives
   and how far back.
5. Optionally compact the repository to reclaim space (repository setting
   `maintenance.compact: "after-prune"`, off by default; `"weekly"` compacts at the
   maintenance time on Sundays instead).
6. Refresh the binary restore tree through `tree.js -c -a`; newly indexed backups
   appear in both restore views. Index failure makes the run fail even if the
   archive itself was created successfully. Logs distinguish these stages. In
   [shadow mode](#sqlite-restore-index-shadow-mode) the SQLite index follows; its
   failure is only a warning.

Local mode reads the filesystem on the server, or a filesystem already mounted
there. A repository's SSH host key must already be trusted by the service account.
Repository initialization is never automatic during a backup.

### Hooks

A source can run a command before and after `borg create` (`hooks.before`,
`hooks.after`, each `{ command, timeoutMinutes }`), e.g. to create and mount a snapshot
and to remove it again. Hooks are shell commands (`sh -c`) run as the service account,
usually root, so only administrators edit them (**Before backup** and **After backup** in
the source editor, each with its time limit; an empty command means no hook); the audit
log records that they changed, not the commands.

- **before** runs once the run holds its repository, right before `borg create`. A
  non-zero exit, or its time limit, ends the run as failed ("The before hook failed
  with exit code 3; nothing was backed up"); the after hook does not run then.
- **after** runs after `borg create` whenever the before hook succeeded (or there is
  none), also after a failed or cancelled create, so it can undo what the before hook
  did. Its failure turns a successful run into a warning ("Backup operation finished,
  but the after hook failed with exit code 1"); prune, compact and index still run.
- When Borg finds the repository locked by another program and the create is retried
  later, both hooks run again for each attempt.

Hooks get `BORG_WEBGUI_SOURCE`, `BORG_WEBGUI_DESTINATION`, `BORG_WEBGUI_ARCHIVE`,
`BORG_WEBGUI_HOOK` (`before` or `after`) and, after, `BORG_WEBGUI_CREATE_EXIT` (Borg's
exit code); never the repository passphrase. Their output appears in the run's log, and
they are stages of the run (`before-hook`, `after-hook`) with their durations and exit
codes. A hook that exceeds `timeoutMinutes` (default 10) is terminated.

Local sources run hooks on this server in a new private directory (`0700`, removed
afterwards). SSH pull sources run them on the source host, in the same SSH session as
the remote `borg create`: they are part of the script sent on SSH's stdin, read
`/dev/null` as their stdin, write their output to stderr, and run under `timeout`, which
the source host must provide (GNU coreutils or BSD). External sources have no hooks.

### External sources

An external source has no paths: another program (a cron job, another host) writes
its archives, named `DESTINATION-YYYY-MM-DD-hhmmss`. The server keeps their restore
index and serves restores. A run of its destination (scheduled, or **Run now**) is an
**index** job: `tree.js -c -a` reads the archive list with a shared repository lock,
like the index stage of a backup; there is no create, prune or compact, and the
destination has no retention or compression. A destination with `index: false` keeps
no index and never runs. `indexFile` keeps a migrated legacy tree where it is; it must
be named `DESTINATION-data-tree.bin`.

### SQLite restore index (shadow mode)

For the evaluation in [VALIDATE_SQLITE_FOR_INDEX.md](../VALIDATE_SQLITE_FOR_INDEX.md) a
destination can keep an SQLite index next to its bOt file. Both fields are set in
`management.json` or through the API; the destination form only shows them.

| Field | Values | Absent |
| --- | --- | --- |
| `indexFormats` | `["bot"]`, or `["bot", "sqlite"]` (shadow mode) | `["bot"]` |
| `servedIndex` | `"bot"`, or `"sqlite"` (needs `sqlite` in `indexFormats`) | `"bot"` |

In shadow mode the index stage refreshes bOt exactly as before (its failure fails the
run), then the SQLite index `ID-data-tree.sqlite` in a stage of its own, `index-sqlite`.
If its archives were bOt's before the refresh, `index-cli sync` removes and adds the same
archives (one transaction each, with a shared repository lock); otherwise (new, built
from another repository, unreadable, or behind after a failure) it is rebuilt by
converting the fresh bOt file, which takes no Borg access. An SQLite failure is logged
and ends the stage with exit code 1, a warning in **Jobs**; the run's result stays
bOt's. The stage counts towards the run's timeout, which matters for the first
conversion of a large index.

Such runs record in `details.index` (in `/api/jobs`), for `bot` and for `sqlite`: `ms`
(wall time of the index processes), `writeBytes` (their storage writes, `write_bytes` of
`/proc/PID/io`; null where unknown), `fileSize` (SQLite with its WAL), for SQLite
`converted` or the `added` and `removed` archive counts, and `error`.

`servedIndex: "sqlite"` lets every restore view read the SQLite index (bOt while it is not
open). The answers are the same; only pages of one backup are ordered by name instead
of first appearance. Administrators can compare both indexes with `?index=bot|sqlite`
([api.md](api.md#browsing-and-restoring)). Every listing request logs its index and
duration (`* api/data DESTINATION PATH sqlite 0.8 ms`); `/metrics` counts them per
index. SQLite reads block the server while they run: a directory with 200 000 entries
takes about 1.2 s with all versions and 0.4 s for a backup that holds only a few of them
(bOt: 1.6 s and 4 ms, without blocking other work). Turning shadow mode off keeps the
SQLite files; delete `ID-data-tree.sqlite*` to remove them or to force a rebuild.

### Repository identity

The first successful backup records the ID Borg reports for the repository
(`borgId`). When a later backup finds a different repository at that location — a
replaced disk, a changed mount — the run fails after `borg create` and before pruning
and indexing, with "The repository at … is not the one this definition was created
for". The new archive remains in that repository. If the replacement is intended,
clear the repository's Borg ID (`borgId: null`); changing the location clears it too.
Index jobs of external sources do not check it. Restore indexes are bound to the
repository location separately, as before.

### Repository maintenance

Repository jobs run at the **maintenance time**, `maintenance_time` in `server.json`
(`HH:MM`, server timezone, default `05:00`): choose a time after the nightly backups.
They run one at a time, beside backups, and wait for the repository like any other job
(an exclusive lock, so a backup into the same repository waits for them and vice versa).
A maintenance time missed while the server was not running is not caught up; the jobs
run at the next one. Each job claims the maintenance time together with its insertion
(per repository and action, or per source for cleanups), so one that could not be queued
is tried again within that minute, and none runs twice.

- **Checks**: with `maintenance.checkEveryDays` (0 = off), `borg check` runs once that
  many calendar days passed since the last check's `borg check` started (not since it was
  queued, as it may have waited for the repository); `verifyData` adds
  `--verify-data` (reads and decrypts every chunk: slow, but it finds corrupted data).
  Borg reports problems it found with exit code 1; such a check fails ("Repository check
  found problems; see log"). **Run check** (`POST /api/admin/repositories/ID/check`) starts
  one now (in the repository's editor, or from the overview's attention list). The result
  is recorded per repository (`lastCheckAt`, `lastCheckResult` in the overview, **Last
  check** in Repositories) and counts as the last check for the schedule; the job and the
  result are saved together. Checks time out after 7 days. A check that timed out or was
  interrupted (by a shutdown or a crash) leaves `lastCheckResult: "incomplete"`, which
  needs attention like a failed check until a check passes.
- **Compaction**: `maintenance.compact: "weekly"` runs `borg compact` at the maintenance
  time on Sundays.
- **Size**: every backup records the repository's deduplicated size (`unique_csize` of
  `borg create --json`).
- **Free space**: the free space of the file system holding a local repository is read
  every 10 minutes (remote repositories have none), each location on its own and for at
  most 10 seconds, so a hung mount delays nothing else. When a reading fails, the last one
  stays (marked outdated in the overview): low disk space stays reported until a reading
  shows enough space again.
- **Key export**: **Export key** (`POST /api/admin/repositories/ID/key-export`) downloads
  the output of `borg key export` as `ID.key` and records `keyExportedAt` (audited as
  `repository.key-export`). For `repokey` repositories the key is still protected by the
  passphrase; keep both, separately.

The overview shows administrators what needs attention: a failed or incomplete check, a
check overdue by more than a day (`checkEveryDays` + 1 days since the last check, or since
checks were enabled; it stays overdue until a check's `borg check` actually started, not
while the check is queued or waiting), less than `low_disk_percent` (`server.json`, default 10; 0 = off) free space,
and an encrypted repository (its credential has a passphrase) whose key was never
exported. Changing a repository's location starts afresh: its recorded size, check
result and key export belong to the old location.

### Notifications

Administrators set up notifications in the **Notifications** panel of **Access** (the
settings, `PUT /api/admin/settings`, see [api.md](api.md#configuration)): email
recipients, a webhook URL with an optional bearer token, the stale hours and whether
runs with warnings are reported. **Send test notification**
(`POST /api/admin/notifications/test`) shows whether each channel works.

Mail goes through the local MTA: `sendmail -t -oi` (path `sendmail_path` in
`server.json`, default `/usr/sbin/sendmail`), so the server's mail setup decides relays
and the sender. The webhook gets a JSON POST.

Notifications report changes: the first failure of a destination, not every failed run;
its recovery when a run succeeds again; a destination that becomes stale; a missed or
skipped slot; warnings (when enabled); a failed compaction; a check that fails or
becomes overdue; low disk space; each with a message when it is over. A condition gets
at most one message an hour, counted from when it was sent (a slow channel delays the
next one); what changed within that hour is sent when it is over, if it still holds, and
a message that waited behind slow deliveries is dropped if its condition ended meanwhile.
Conditions are evaluated after every finished job and once a minute. A message counts as
reported only once a delivery reached a channel; this is kept in `var/state.db`, so a
restart sends what was still due and does not repeat delivered messages (a crash during a
delivery may repeat that one).
Problems that existed before a channel was configured are not reported later.
Deliveries that fail are logged and appear in the audit log (`notification.failed`);
they never stop a job. `stale_hours` of `server.json` is the default for the stale hours
of the settings.

### Metrics

`GET /metrics` serves Prometheus metrics once enabled in the settings
(`metrics.enabled`, **Serve Prometheus metrics** in the same panel): per destination the last success time, last result and duration
and the statistics of the last backup; per repository its size, free space and last
check; and the number of running and waiting jobs. Prometheus authenticates with the
metrics token (`bearer_token` / `authorization` in its scrape configuration) or with a
user (`basic_auth`) that may operate at least one source; such users only see their
sources' destinations. See [api.md](api.md#metrics) for the metrics.

### Run history

Every job has a log; `GET /api/jobs/JOB_ID/log/stream` sends the last 64 KiB and
then follows it as it is written, `GET /api/jobs/JOB_ID/log` returns the complete
file. History includes job status, timing, archive size, compressed and deduplicated
bytes, and file count when Borg reports them. `GET /api/jobs?before=ISO-TIME&limit=N`
(at most 500) pages through it. `GET /api/overview` summarizes each destination: next
run, last job, last success, a 30-day grid and what needs attention (a failed last
run, a missed slot, or no success for the stale hours of the notification settings,
else `stale_hours`, default 36).

Exit code 1 appears as a warning. A failed run leaves other queued destinations
eligible to run. The server executes one backup, index refresh or initialization at
a time, and one check or compaction at a time beside them.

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

The web UI does not poll. It loads its data once and then follows one
Server-Sent-Events stream, `GET /api/events` (cookie or Basic authentication):

| Event | Data | Sent to |
| --- | --- | --- |
| `job` | `{ kind, job }` after every change of state or message | Users who may see the job (browse for backups and index refreshes; restore or the requester for restores; administrators for initializations) |
| `progress` | `{ id, destinationId, progress }` of a running backup, at most once per second | Browse on the source |
| `schedule` | `{ nextRuns }` when next run times change | The destinations of sources a user may browse |
| `config` | `{ changes }` after every configuration change | Everyone (administrators see every change, others the sources they can browse and their own user) |

Permissions are checked for every event, with the user's current access levels. A
comment line every 25 seconds keeps proxies from closing the stream; the stream
ends when its session ends. After a reconnect the UI reloads its data together with
the session, and it refreshes it every five minutes in case anything was missed; when
the user's access changed, it drops what it loaded under the old access (jobs, the
configuration) and shows only what the user may use now. Events that arrive while
data loads are applied again after it, so an older answer never undoes them. A reverse proxy must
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
and saved to the job every 30 seconds (also when no newer sample follows). Lock timeouts are recognized by Borg's
`msgid` `LockTimeout` (plain text as a fallback).

Each run records its `stages` (`{ name, startedAt, finishedAt, exitCode }`):
`connect` (pull mode, until the source host's Borg reaches the repository or starts
the before hook), `before-hook`, `create`, `after-hook`, `prune`, `compact`, `index`,
`index-sqlite` ([shadow mode](#sqlite-restore-index-shadow-mode)), `initialize` or
`check`; an index refresh of an external source has only `index` (and `index-sqlite`).
**Jobs** shows a running backup's progress bar, numbers and current path, the stages
with their durations once it has finished, and the log followed live with a Warnings
tab; the overview shows the percentage.

### Restores: downloads and cleanup

Besides a restore into the restore directory, a selection can be **downloaded as a
`.tar` file** (`POST /api/restore/DESTINATION/tar` answers a one-time link that the
browser opens and saves itself): `borg export-tar` streams it with the same selection
rules, while a shared lock keeps backups from changing
the repository meanwhile. When the repository stays busy for 30 seconds (a backup or
check, or a program outside this server holding Borg's lock), the download is refused
with the reason, and a restore is the alternative: it waits for the repository. Each
download is a job (the requester, the selection, the bytes sent) and audited.
`download_max_bytes` in `server.json` limits downloads by the size the browser
estimates for the selection and by the bytes actually sent; `0` turns downloads off. Downloads hold their lock and Borg
process while the browser receives the file; closing the browser or cancelling the job
ends them.

With `restore.keepDays` of a source (0 = keep forever; **Remove restores after** in the
source editor), a daily **cleanup** job at the
maintenance time removes the folders of that source's restores that finished more than
`keepDays` ago. It only removes folders that restore jobs created (as recorded in
`var/state.db`): `…/ARCHIVE/USER-HANDLE` of each restore, and the archive folder when
nothing else is left in it; anything else in the restore directory stays. A folder is
only removed when it lies below the source's current restore directory and every folder
on the way is a real directory, not a symbolic link. What was removed is listed in the job and the audit log
(`restore.cleanup`). Restores of such a source are kept in the job history until the
cleanup handled their folder, even beyond `job_history_days`. The example script in the
README (`find … -delete`) is not needed for sources with `keepDays`.

Restores run as root. Borg extracts into a folder that only root can enter (`0700`);
afterwards the server removes setuid and setgid bits of regular files and deletes device
nodes, FIFOs and sockets, without following symbolic links, lists each change in the
restore log, and only then gives the folder its normal mode. File capabilities
(`security.capability`) and other extended attributes are restored as Borg stored them,
so mount the restore directory `nosuid,nodev` (with `nosuid`, the kernel ignores file
capabilities, too). A restore is refused when its folder would not lie below the
source's restore directory, or when a folder on the way is a symbolic link.

## Remote/pull mode

In pull mode the server runs `borg create` on the source host over SSH, writing into
a repository on the server. The source host needs:

- Borg 1.x and `socat` in the remote account's PATH (and `timeout` for hooks);
- SSH key authentication from the server and permission to read the source paths;
- an SSH daemon that permits remote Unix-domain socket forwarding;
- sufficient remote Borg cache/config space and any required repository key.

The service creates a unique private local Unix socket. Each accepted connection
runs `borg serve --append-only --restrict-to-repository ABSOLUTE_REPOSITORY`.
OpenSSH forwards a unique remote socket to it using `-R`. On the source host,
Borg runs with a `BORG_RSH` command that connects to that socket through `socat`.
The repository path must be absolute on the server.

The command and optional repository passphrase go through SSH stdin. The
passphrase is absent from SSH process arguments and API responses. SSH is
noninteractive (`BatchMode`, strict existing host-key behavior) and fails if
forwarding cannot be established. Known-host entries and private-key files are
managed by the service account; an SSH agent can unlock encrypted identity files.
The identity file of the source's credential selects the key for this SSH
connection; the repository's credential provides the passphrase.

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
Month days that do not exist in a particular month are skipped. A timezone must be
known to both the scheduler and the browser; a destination whose schedule cannot be
computed anyway (a document written by an older version) is logged and skipped, and
the others run as usual. Disabled destinations, and external destinations without a
restore index, have no next run and are never stale.

The scheduler checks every ten seconds. It records each slot before queuing the
run, so a normal process restart in that minute does not repeat it. Repeated DST
wall-clock times run once at their first occurrence; missing times are skipped.
Every slot leaves a record in the run history:

- A slot that was due while the server was not running appears as **Skipped**,
  "Missed: the server was not running at 03:00 (Europe/Berlin)". The server looks
  back at most seven days, never before it first saw the destination and never
  before its current schedule took effect (`var/state.db` records when the schedule
  last changed), so an upgrade, a long outage or a schedule edit does not produce a
  flood of records or invent slots. When the clock goes back, the server logs it and
  measures downtime from the new time.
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
period as a cancellation; their jobs, and queued ones, end as **Interrupted**, not as
cancelled.

A backup or index refresh records the repository it was queued for. When a destination
moves to another repository, its health (last success, failures, stale, the 30-day
strip, the percent estimate) only counts runs into the new one, and stale counts from
the move; runs recorded before this version count for any repository.

An index is bound to its repository identity. Changing a repository hides its old
index immediately, and the next backup rebuilds it from scratch. Reusing a removed
ID with a different repository likewise cannot expose its former index. Relative
filesystem repositories are anchored to the server working directory, including
during extraction.

Removing a source or destination retains repository archives, restored data,
existing indexes and run logs. It removes the affected restore listings; removing a
source also removes every user's access entry for it. Removing a repository or
credential in use is rejected. The final enabled administrator cannot be removed or
disabled.

## Users and access levels

New web passwords require at least twelve characters. A credential keeps its stored
passphrase unless a new one is sent or `clearPassphrase` removes it. All management
writes require JSON, a same-origin check and the `X-Requested-With: borg-webgui`
header.

Administrators can configure sources, repositories, credentials and arbitrary
absolute paths available to the service account. This is a trusted operator role.
Other accounts have an access level per source; the entry `*` applies to every
source, including future ones, and the higher of a source's own entry and `*` counts:

| Level | Allows |
| --- | --- |
| none | Nothing; the source and its jobs are invisible |
| browse | The source in the overview, its archives, directory listings, schedule and backup jobs |
| restore | + request restores; see, cancel and read the logs of the source's restores |
| operate | + start and cancel backups and index refreshes, read their logs |
| administrator | Everything, plus configuration, users and repository initialization |

Web permissions do not change filesystem permissions on restored data. Restores are
saved as jobs, so these rules hold across restarts; the user who requested a restore
can always see, cancel and read it. Restore logs written before `var/state.db`
existed have no saved job and are available only to administrators.

### Exclusions

A source's exclusions apply to all its destinations; a destination adds its own
`extraPatterns`. Local sources always exclude this service's configuration directory
(`etc`, or the directory `BORG_WEBGUI_CONFIG_DIR` names: passphrases, password hashes),
its state directory `var` (session hashes, the audit log) and the local repositories,
whether or not the **webgui** template is selected; that template adds the logs,
restore indexes and restore directories. Back up `etc` separately and securely.

## Restores

A restore request becomes a job. Restores run one at a time per repository and in
parallel across repositories; each extracts into its own folder,
`RESTORE_DIRECTORY/DESTINATION/ARCHIVE/USER-HANDLE`. **Cancel** in Jobs or in the
restore tray (or `POST /api/jobs/JOB_ID/cancel`) is available to the requester,
administrators and users with the restore level on the source. A queued restore, or
one waiting for its repository, is cancelled at once and leaves the queue. A running
`borg extract` receives SIGTERM and is killed after 60 seconds if it has not
exited; files extracted so far stay in the restore folder.

## Migration to configuration version 2

The server migrates once at startup, before it reads `server.json`:

- `etc/management.json` version 1 (flat `backups[]`) becomes version 2. Backups are
  grouped into sources by `sourceId` (or their own ID). Exclusion patterns and
  templates shared by all destinations of a source belong to the source; the rest
  becomes each destination's `extraPatterns`. Options and the restore directory are
  taken from the first destination; differences are recorded in the audit entry.
  Repositories are de-duplicated by location and credential and named after their
  first destination; `compact` becomes `maintenance.compact: "after-prune"`.
  Grants become levels per source (`run` → operate, `restore` → restore, `browse` →
  browse; the highest wins; `*` stays `*`). Note that levels are cumulative: a user
  who could only run a backup may now also browse and restore it, and a level applies
  to every destination of its source. Every destination where a user gains rights is
  listed in the audit entry (`accessExpansions`: user, source, new level, the old
  grants per destination, what is added and why) and printed as an `Access widened: …`
  line by `npm run setup -- migrate` and in the server log; review them after the
  migration. Passphrases move to `etc/secrets`. Existing indexes and their repository
  bindings stay valid.
- The legacy restore trees in `server.json` (`data`, `borg_repo`) become external
  sources, one per tree, named after it, disabled (enable their schedule to let the
  server refresh the index instead of a cron job) and bound to their repository.
  `borg_args` become extract arguments; any argument outside the allowed ones stops
  the migration with a message naming it, and nothing is changed. `borg_backup_log`
  is dropped: the legacy log reader and its status lines are gone. A tree that was
  not enabled keeps its configuration but no index (`index: false`).

The originals stay as `etc/management.v1.json` and `etc/server.v1.json`, and the
audit log has a `config.migrate` entry. `config.js` is no longer evaluated; starting
with only `config.js` fails with a message naming `npm run setup -- migrate`, which
converts it (and refuses JavaScript hooks unless `--drop-hooks` is given). It
validates the whole conversion (settings, users, legacy trees) before it writes any
file; when an earlier attempt stopped after writing `server.json` but before
`management.json`, running it again still imports the users of `config.js`.

## Validation

`npm run check` runs native TypeScript 7 checking, typed ESLint, and regression
tests. Tests use temporary directories, simulated Borg and SSH commands, a local
socket relay, the migration of version 1 configurations, and every route under each
access level. The web UI is tested view by view in jsdom against a fake API and event
stream, and once end to end against the real server. With Borg 1 installed,
the suite also creates temporary repositories and verifies that manual and
scheduled destinations produce separate archives, apply exclusions, and retain
statistics across a restart. CI installs Borg for this test.
