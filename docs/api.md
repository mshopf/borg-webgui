# HTTP API

The web UI and scripts use the same JSON API under `/api`. This document is the
contract for the UI: what each route takes, returns and requires.

## Conventions

- **Authentication.** The web UI signs in with `POST /api/session` and then sends the
  `borg_session` cookie. Scripts send HTTP Basic credentials on every request. Without
  either, `/api/*` answers `401 { "error": "Authentication required" }` (with a Basic
  challenge, unless the request is from the UI, see below).
- **UI requests** carry `X-Requested-With: borg-webgui`. The server then never sends a
  Basic challenge, and accepts cookie-authenticated writes. `X-Borg-Admin: 1` is still
  accepted instead.
- **Writes** (`POST`, `PUT`, `DELETE`) must be `Content-Type: application/json` (else
  `415`) and, when the browser sends `Origin`, come from the same origin (else `403`).
  Cookie-authenticated writes and every `/api/admin` write need the UI header (else
  `403`). Writes without a body field still send `{}`.
- **Errors** are `{ "error": "message" }` with `400` (invalid input; the message lists
  each `path: problem`), `401`, `403` (not permitted), `404` (unknown, or not visible to
  this user), `409` (conflict: stale revision, object in use, job already active or no
  longer active, repository busy), `413` (a download larger than allowed), `415`, `429`
  (sign-in throttled or too many sign-ins at once; `Retry-After`), `503` (stopping).
- **Times** are ISO 8601 strings in UTC (`2026-12-04T03:00:00.000Z`). Archive names are
  `DESTINATION-YYYY-MM-DD-hhmmss` (UTC); browsing and restoring use the
  `YYYY-MM-DD-hhmmss` part.
- **Lists** of jobs and audit entries are oldest first unless stated otherwise.

## Access levels

Every source has a level per user: the higher of the user's entry for that source and
the entry for `*`. Levels are cumulative; administrators have every level everywhere.

| Level | Allows |
| --- | --- |
| `none` | Nothing; the source and its jobs do not exist for the user (`404` for jobs, `403` for destination routes) |
| `browse` | See the source in the overview, its archives, directory listings, schedule and backup/index jobs (state, statistics, stages) |
| `restore` | + request restores and downloads, see all restores, downloads and restore-folder cleanups of the source, cancel them and read their logs |
| `operate` | + start and cancel backups and index refreshes, read their logs |
| administrator | + `/api/admin`, repository initializations, checks and compactions and their jobs |

The requester of a restore or download can always see it, cancel it and read its log. Routes that
take a destination ID check the level of the destination's source; an ID that is not
a destination only matches the user's `*` level.

## Session

| Route | Body | Result |
| --- | --- | --- |
| `POST /api/session` | `{ user, password }` | `200` user, sets the cookie; `401`, `429` with `Retry-After` |
| `GET /api/session` | – | the signed-in user |
| `DELETE /api/session` | `{}` | `204`, ends the session |

A user is `{ id, revision, enabled, admin, access }`, where `access` maps source IDs
and `*` to levels, e.g. `{ "*": "browse", "fileserver": "restore" }`.

## Overview

`GET /api/overview` — everything the start page shows, filtered by access:

```jsonc
{
  "user": { "id": "jmeyer", "admin": false },
  "serverTimezone": "Europe/Berlin",
  "sources": [{
    "id": "fileserver", "name": "File server",
    "origin": { "type": "local" },            // or { "type": "ssh-pull", "host": "…" } or { "type": "external" }
    "access": "restore",                      // the user's level
    "destinations": [{
      "id": "fileserver-local", "name": "Local array",
      "kind": "backup",                       // "index" for external sources: runs refresh the restore index
      "repository": { "id": "local-array", "name": "Local array", "location": "/backup/borg/fileserver" },
      "enabled": true,
      "schedule": { "frequency": "daily", "timezone": "Europe/Berlin", "times": ["03:00"], "weekdays": [1,2,3,4,5,6,7], "monthdays": [1], "catchUpHours": 0,
                    "summary": "daily 03:00 (Europe/Berlin)" },
      "nextRun": "2026-12-05T02:00:00.000Z",  // null when disabled
      "lastJob": { "id", "kind", "state", "origin", "queuedAt", "startedAt", "finishedAt", "message", "statistics", "progress" },  // or null
      "lastSuccessAt": "2026-12-04T02:41:12.000Z",   // or null
      "days": [{ "date": "2026-11-05", "status": "ok" }, …],   // 30 local days (server timezone), oldest first
      "archives": 87,                         // archives in the restore index, null without one
      "lastArchiveBytes": 41234567890,        // original size of the last successful backup, or null
      "canRun": false                         // the user may run it (operate)
    }]
  }],
  "attention": [{
    "level": "error",                         // "error" first, then "warning"
    "kind": "failed",                         // see below
    "message": "File server → Local array: the last run failed",
    "detail": "Backup operation failed; see log",
    "target": { "sourceId": "fileserver", "destinationId": "fileserver-local", "jobId": "…" },   // repository items: { "repositoryId", "jobId"? }
    "actions": ["run", "log"]                 // what this user may do: run the destination, read the job's log, "check" the repository, "key-export"
  }],
  "restores": [ /* the 10 newest restores the user may see, newest first, as jobs */ ],
  "downloads": { "enabled": true, "maxBytes": null },   // whether selections may be downloaded as tar files, and the limit of their estimate
  "repositories": [{                          // administrators only
    "id", "name", "location", "credential",   // credential ID or null
    "hasPassphrase": true, "borgId": "5d17…", // borgId null until a backup reported it
    "maintenance": { "compact": "never", "checkEveryDays": 0, "verifyData": false }, "keyExportedAt": null,
    "lastCheckAt": "2026-12-01T05:42:10.000Z", "lastCheckResult": "ok",   // "ok" | "failed" | "incomplete" (timed out, interrupted) | null (never checked)
    "lastCheckJob": "…",                      // the job of the last check, or null
    "sizeBytes": 812345678901, "sizeAt": "…", // deduplicated size of all archives, from the last backup's `borg create --json`; null before
    "freeBytes": 1234567890, "totalBytes": 4000000000000, "spaceAt": "…",   // local repositories: their file system, read every 10 minutes; else null
    "spaceOutdated": false,                   // the last reading failed (not mounted, no answer within 10 s): the values are from spaceAt
    "destinations": [{ "id": "fileserver-local", "sourceId": "fileserver" }],
    "lock": { "holders": ["backup File server to Local array (create archive)"], "waiting": [] }
  }]
}
```

Day status: `running` (a job is active), else the best outcome of the day: `ok` (a
successful run, even after a failure), `warning` (exit code 1), `failed` (error,
interrupted or cancelled), `missed` (only skipped or missed slots), `none`.

Attention items of destinations: `failed` (error) when the newest finished run ended
with an error, was interrupted or timed out (runs cancelled by a user do not count); `missed` when the newest job is a missed or
skipped slot; `stale` when an enabled destination had no successful run for the stale
hours (`settings.notifications.staleHours`, else `stale_hours` of `server.json`, default
36) — counted from its last success, or from when the scheduler first saw it.

Attention items for administrators only: `failed` (error, target `{ sourceId, jobId }`)
when the last cleanup of a source's restore folders failed; of repositories: `failed`
(error) when the last compaction failed; `check-failed` (error) when
the last check failed, found problems, timed out or was interrupted; `check-overdue` when
`checkEveryDays` passed by more than a day since the last check (or since checks were
enabled) and no check is running (a queued or waiting check does not count); `low-disk` when a local repository's file system has less than
`low_disk_percent` (`server.json`, default 10) free; `key-not-exported` when the
repository's credential has a passphrase and its key was never exported.

## Browsing and restoring

| Route | Level | Result |
| --- | --- | --- |
| `GET /api/archives/:destination` | browse | `[null, "2026-11-30-030000", …]`: archive names of the restore index; position = archive number |
| `GET /api/data/:destination/PATH?revision=R` | browse | union view of all archives: `{ a, s, t, l, C, S, c: { NAME: node } }` |
| `GET /api/data/:destination/PATH?archive=N&cursor=C&revision=R` | browse | one archive, 200 entries per page: `{ c: { NAME: node }, next }` (`next` is the next cursor or null) |
| `POST /api/restore/:destination` | restore | body `{ archive, list }` → the restore handle (a JSON string) |
| `POST /api/restore/:destination/tar` | restore | body `{ archive, list, estimatedBytes? }` → `{ url }`: a one-time download link, valid for 60 seconds |
| `GET /api/restore/tar/:ticket` | restore | the selection as `DESTINATION-ARCHIVE.tar` (`application/x-tar`, streamed, `Content-Disposition: attachment`) |

A destination without a restore index answers `404`. Directory names in `c` start with
`/`; nodes have `s` size, `t` time, `l` link target, `C`/`S` file count and size of a
directory, `a` the archive numbers (negative: unchanged since), and `c: null` for an
unloaded directory. `archive` is a nonnegative integer, given once. The cursor is an
opaque string (`[A-Za-z0-9_-]`, at most 512 characters): leave it out or send `0` for
the first page, then send the previous page's `next`. A bOt index uses decimal
positions (sent as strings, so clients of integer cursors keep working), an SQLite
index other values; a cursor the answering index did not issue is `400`.

Pruning renumbers the archives, so archive numbers, histories and cursors belong to one
revision of the archive table. These responses carry it in the `X-Index-Revision`
header; a listing request with `revision` (optional) answers `409` when the index has a
different one meanwhile: load the archive names again and start over. The revision
also tells the indexes apart, so a switch of the served index is a `409` as well.

These requests read the index the destination serves (`servedIndex`, see
[backup-management.md](backup-management.md#sqlite-restore-index-shadow-mode)).
Administrators may name one with `?index=bot` or `?index=sqlite` on both routes, to
compare them; other users get `403`, and an index that is not open answers `404`.

`list` contains paths without a leading slash (`etc/hosts`, `home/alice/` for a whole
directory); no line breaks. The restore uses the destination's repository and
credential, and the source's restore directory and extract arguments as they are now;
later changes do not affect it. It extracts into
`DIRECTORY/DESTINATION/ARCHIVE/USER-HANDLE` (external sources:
`DIRECTORY/ARCHIVE/USER-HANDLE`). Its progress arrives as `job` events. With
`restore.keepDays` > 0, the folder is removed that many days after the restore finished
(a `cleanup` job, see below).

A **download** sends the same selection (the same Borg patterns) as a tar file from
`borg export-tar`, with `--strip-components` of the extract arguments (the others do not
apply). It takes two steps, so that the browser saves the file itself instead of holding
it in memory: `POST …/tar` checks access, the selection, the limit and the repository and
answers `{ url }`; `GET` on that URL (once, within 60 seconds, by the same user and, for
the web UI, the same session; otherwise `404`) checks access and the limit again and
streams the file. Scripts do the same with their Basic credentials:

```Shell
url=$(curl -su user:password -H 'Content-Type: application/json' \
  -d '{"archive":"2026-11-30-030000","list":["etc/hosts"]}' https://host/api/restore/fileserver-local/tar | jq -r .url)
curl -su user:password -OJ "https://host$url"
```

A download takes a shared repository lock: when the repository is busy for 30 seconds
(a backup, a check, or a program outside this server), it is refused with `409` and the
reason ("The repository is in use by …; request a restore instead"), by the `POST`
before a link is issued and, should it be busy again then, by the `GET`.
`download_max_bytes` in `server.json` limits downloads by the client's `estimatedBytes`
(`413` at the `POST` when larger; it may be left out when sizes are unknown) and by the
bytes actually sent: a larger tar stops Borg, ends the connection and leaves the job as an
error ("Over the download limit; request a restore"). `0` disables downloads (`403`); the
overview's and `/api/status`'s `downloads` say so. The `GET` answers errors before the
first byte with a short `text/plain` message (`409` busy or cancelled first, `413` over
the limit, `500` "The download failed; see the job log", with Borg's output in the job
log); a failure while streaming ends the connection, so the file is incomplete rather
than wrong. Each download is a `download` job of the requester (running while it streams;
`details` has the selection and the bytes sent), audited as `restore.download`.
Cancelling it, or closing the connection, stops Borg. Restore and download logs hide the
repository passphrase like backup logs.

A request body that is not valid JSON is answered `400` "Invalid JSON".

`GET /api/status`: browsable trees (`backups`: destination → archive count), the client
limits (`config`), `downloads` (as in the overview; the restore browser offers **Download
as .tar** only when enabled), and, for scripts, restore rows (`state`), `scheduled`
destinations and `backupRuns` (jobs the user may see, as in `/api/jobs`: repository
jobs only for administrators).

## Jobs

Backups, index refreshes (external sources), repository initializations, checks and
compactions, restores, downloads and cleanups of restore folders are jobs:

```jsonc
{
  "id": "6f1c…", "kind": "backup",           // "backup" | "index" | "initialize" | "check" | "compact" | "restore" | "download" | "cleanup"
  "destinationId": "fileserver-local",        // backup, index, restore, download (cleanups: only sourceId)
  "repositoryId": "local-array",              // initialize, check, compact
  "sourceId": "fileserver", "sourceName": "File server", "destinationName": "Local array",
  "archive": "fileserver-local-2026-12-04-020000",   // backups only
  "origin": "scheduled",                      // "manual" | "scheduled" | "catch-up"
  "requestedBy": "jmeyer",                    // manual jobs
  "state": "running",                         // queued | waiting | running | done | warning | error | cancelled | interrupted | skipped
  "queuedAt": "…", "startedAt": "…", "finishedAt": "…",
  "waitingSince": "…", "retryAt": "…",        // while waiting for the repository
  "exitCode": 0, "message": "Running: create archive",
  "slot": "…",                                // the scheduled time it belongs to
  "statistics": { "originalBytes", "compressedBytes", "deduplicatedBytes", "files" },
  "progress": { "files", "originalBytes", "compressedBytes", "deduplicatedBytes", "path", "updatedAt", "expectedFiles", "percent" },  // while a backup runs
  "stages": [{ "name": "create", "startedAt": "…", "finishedAt": "…", "exitCode": 0 }],   // connect, before-hook, create, after-hook, prune, compact, index, initialize, check
  "details": { "verifyData": true },          // checks: whether data was verified; downloads: { archive, paths, firstPath, bytes };
                                              // cleanups: { removed: [folders], missing }; restores: { cleanedAt } once their folder was removed;
                                              // backups and index refreshes: { repository } they were queued for
  "restore": { "handle": "3fa94c1e", "archive": "2026-12-01-030000", "paths": 2, "firstPath": "etc/hosts", "directory": "/restore/…" },  // restores
  "canOperate": true                          // the user may cancel it (while active) and read its log
}
```

`skipped` jobs are scheduled slots that did not run: missed while the server was
stopped, or skipped because the previous run was still active or the repository was
still in use at the next slot. They have no log. `interrupted` jobs were active when
the server stopped (ended by its shutdown, or found active at the next start). A check whose Borg reports problems (exit code 1) ends as `error`
("Repository check found problems; see log"). Scheduled checks, compactions and cleanups
have `origin: "scheduled"`.

A `cleanup` job runs daily at the maintenance time for each source with
`restore.keepDays` > 0 that has finished restores older than that: it removes their
folders (`…/ARCHIVE/USER-HANDLE`, and the archive folder when it is empty) and nothing
else; a folder that is not a directory is left alone. Each restore's folder is handled
once (`details.cleanedAt`). The job lists what it removed and is audited as
`restore.cleanup`; a folder that cannot be removed fails the job and is tried again the
next day.

| Route | Level | Result |
| --- | --- | --- |
| `GET /api/jobs?kind=K1,K2&destination=ID&before=TIME&limit=N` | as the job | the newest `limit` (1–500, default 100) visible jobs queued before `before`, oldest first; without `before` also every active one. `repository=ID` instead of `destination` selects the initializations, checks and compactions of a repository; `destination` never selects cleanups |
| `GET /api/jobs/:id` | as the job | the job; `404` when unknown or not visible |
| `POST /api/jobs/:id/cancel` | operate (backup, index), restore or requester (restore, download), restore (cleanup), admin (initialize, check, compact) | body `{}` → `{ cancelled: true }`; `409` when not active |
| `GET /api/jobs/:id/log` | as cancel | the log as `text/plain`; `404` when there is none |
| `GET /api/jobs/:id/log/stream` | as cancel | Server-Sent Events: `output` `{ text, truncated, available }` (the last 64 KiB), then `append` `{ text }`, then `end` `{ state }` when the job has finished |
| `POST /api/destinations/:id/run` | operate | body `{}` → `202` the queued job (a backup, or an index refresh for external sources); `409` when one is already queued or running |
| `GET /log/HANDLE.log` | as the restore | the log of a restore by its handle |

Pages continue with `before` = the `queuedAt` of the oldest job received; jobs sharing
that time are always delivered together. Backup, index and initialization jobs run one
at a time, and so do checks, compactions and cleanups, beside them; a queued one says
which job it waits for in `message`.

## Event stream

`GET /api/events` (`Accept: text/event-stream`) sends what changes, each event filtered
with the user's current levels. A comment line every 25 seconds keeps it open; it ends
when the session ends, the password changes or the user is disabled (checked before
every event). A followed job log ends as soon as the user may no longer read it. Reload the REST data after every
(re)connect, then apply events.

| Event | Data | Sent to |
| --- | --- | --- |
| `job` | `{ kind, job }` after every change of a job; restores also carry `restore`, a restore row as in `/api/status` | users who may see the job |
| `progress` | `{ id, destinationId, progress }` of a running backup, at most once a second | browse on its source |
| `schedule` | `{ nextRuns: { DESTINATION: time or null } }` when next run times change | the destinations of sources with browse |
| `config` | `{ changes: [{ collection, id, revision }] }` after every configuration change (`collection`: sources, repositories, credentials, users, settings); `revision` null = removed | everyone; administrators see every change, others only changes of sources they can browse and of their own user |

## Administration

Everything under `/api/admin` requires an administrator.

### Configuration

`GET /api/admin/config` → `{ sources, repositories, credentials, users, settings,
templates, serverTimezone }`. Credentials carry `hasPassphrase` instead of a
passphrase; users carry no password hash; settings carry `hasWebhookToken` and
`hasToken` instead of tokens. `templates` are the exclusion templates
`{ id, name, description, patterns }`.

Each object has a `revision`. Writes name the revision they read:

| Route | Body | Result |
| --- | --- | --- |
| `PUT /api/admin/sources/:id` | `{ revision, source }` | `{ revision, source, changes }` |
| `PUT /api/admin/repositories/:id` | `{ revision, repository }` | `{ revision, repository, changes }` |
| `PUT /api/admin/credentials/:id` | `{ revision, credential }` | `{ revision, credential, changes }` |
| `PUT /api/admin/users/:id` | `{ revision, user }` | `{ revision, user, changes }` |
| `PUT /api/admin/settings` | `{ revision, settings }` | `{ revision, settings, changes }` (settings always exist: `revision` is a number) |
| `DELETE /api/admin/…/:id` | `{ revision }` | `{ deleted: true, changes }` |

`revision: null` creates the object (`409` if it exists). A number must match the
stored revision (`409` "was changed meanwhile; reload before saving", or "no longer
exists"); edits of other objects never conflict. A `revision` inside the object is
ignored, so the object from `GET` can be sent back. The ID in the path must equal the
object's ID. `changes` lists every object the write changed (deleting a source also
changes the users that had access to it). Unknown objects in `DELETE` are `404`. An
object created after a deletion gets a revision above the deleted one's, so a stale
revision never matches its replacement. Adding a destination whose ID has job history of
another source is `409`.

**Source**

```jsonc
{
  "id": "fileserver", "name": "File server",
  "origin": { "type": "local" }
          | { "type": "ssh-pull", "host": "mail.example.org", "user": "root", "port": 22, "credential": "ssh-mail" }
          | { "type": "external" },
  "paths": ["/srv/projects", "/home"],        // absolute; at least one, none for external sources
  "exclude": { "templates": ["linux", "caches", "trash", "webgui"], "patterns": ["*/.snapshots"] },
  "options": { "oneFileSystem": true, "excludeCaches": true },
  "hooks": { "before": { "command": "lvcreate -s -n snap -L 5G vg/home && mount /dev/vg/snap /mnt/snap", "timeoutMinutes": 10 },
             "after": { "command": "umount /mnt/snap; lvremove -f vg/snap", "timeoutMinutes": 10 } },   // each null (default) or { command, timeoutMinutes 1–1440, default 10 }
  "restore": { "directory": "./restore", "keepDays": 0, "extractArgs": [] },   // keepDays 0–3650: remove restore folders that many days after the restore (0 = keep)
  "destinations": [{
    "id": "fileserver-local", "name": "Local array", "repository": "local-array",
    "enabled": false,
    "schedule": { "frequency": "daily", "timezone": "Europe/Berlin", "times": ["03:00"], "weekdays": [1,2,3,4,5,6,7], "monthdays": [1], "catchUpHours": 0 },
    "retention": { "enabled": true, "daily": 14, "weekly": 8, "monthly": 24, "yearly": 10 },
    "compression": "lz4",                     // lz4 | zstd,3 | zstd,6 | none
    "timeoutMinutes": 720, "index": true,
    "extraPatterns": [],                      // exclusions of this destination only
    "indexFile": "data/borg-backup-data-tree.bin"   // only migrated legacy trees
  }]
}
```

Missing fields get the defaults shown. Rules (`400` otherwise): IDs match
`[a-zA-Z0-9][a-zA-Z0-9._%-]{0,63}`; destination IDs are unique across all sources and
none is another's prefix followed by `-` (the prune glob `ID-*` must not match other
archives); every repository and credential named exists; two destinations of one
source use different repositories; destinations of external sources have no
`retention` and `compression` (managed ones always get them); `extractArgs` only
contains `--sparse`, `--numeric-ids` and `--strip-components N`; `indexFile` is named
`DESTINATION-data-tree.bin`; external sources have no hooks; a hook's command is one line
without control characters. A destination's ID is its archive prefix: to change it,
add a new destination. Removing a destination with an active job is `409`. Deleting a
source removes its destinations and every user's access entry for it; archives, restore
indexes and logs stay.

**Repository**

```jsonc
{ "id": "local-array", "name": "Local array", "location": "/backup/borg/fileserver",   // path (relative to the server) or Borg SSH address
  "credential": "local-key",                  // optional
  "borgId": "5d17…",                          // recorded from Borg; send it back unchanged, or null to clear it
  "maintenance": { "compact": "never", "checkEveryDays": 0, "verifyData": false },   // compact: never | after-prune | weekly
  "keyExportedAt": null }                     // set by the key export; cleared when the location changes
```

`borgId` is recorded from the first successful backup. A later backup that finds
another repository at the location fails before pruning ("the repository at … is not
the one this definition was created for"). Changing `location` clears it. Changing the
location or credential while a job of the repository (a backup into it, an
initialization, check or compaction) is active is `409`; deleting a repository used by
a destination, or with an active job, is `409`.

`maintenance`: `checkEveryDays` (0–3650, 0 = off) runs `borg check` (with `--verify-data`
when `verifyData`) at the maintenance time (`maintenance_time` in `server.json`, default
`05:00` server time) once that many calendar days passed since the last check started;
`compact: "weekly"` runs `borg compact` at the maintenance time on Sundays,
`"after-prune"` after every prune of a backup into it.

| Route | Body | Result |
| --- | --- | --- |
| `POST /api/admin/repositories/:id/initialize` | `{}` | `202` an `initialize` job: `borg init --encryption repokey-blake2`; the credential must have a passphrase |
| `POST /api/admin/repositories/:id/check` | `{ verifyData? }` | `202` a `check` job (default: the repository's `verifyData`); `409` when a check is active |
| `POST /api/admin/repositories/:id/key-export` | `{}` | `200` the output of `borg key export` as `ID.key` (`text/plain` attachment) and sets `keyExportedAt`; `409` with Borg's message when it fails (e.g. an unencrypted repository) |

**Credential**

```jsonc
{ "id": "local-key", "name": "Local array key", "sshIdentityFile": "/root/.ssh/id_ed25519",
  "passphrase": "…",                          // write only: sets it
  "clearPassphrase": true }                   // write only: removes it
```

Without `passphrase` or `clearPassphrase` the stored passphrase stays. Passphrases are
kept in `etc/secrets/credential-ID` and never returned; responses carry
`hasPassphrase`. A repository's credential provides the Borg passphrase (and an SSH key
for remote repositories); an SSH pull source's credential provides the SSH key for the
source host. Deleting a credential in use is `409`.

**User**

```jsonc
{ "id": "jmeyer", "enabled": true, "admin": false,
  "access": { "*": "none", "fileserver": "restore" },   // source IDs (existing) and *
  "password": "…" }                                     // write only, 12–1024 characters; required for new users
```

The server records `createdAt` when it creates a user (not returned): restores and
downloads requested before that time belong to an earlier account of the same name, so
the new account does not see, read or cancel them as their requester.

Disabling a user ends its sessions; a new password ends its other sessions (sessions
are bound to the password hash, so this holds even after a crash). The last
enabled administrator cannot be removed or disabled (`409`).

**Settings**

```jsonc
{ "notifications": {
    "email": ["ops@example.org"],             // recipients; sent with `sendmail -t -oi` (`sendmail_path` in server.json)
    "webhook": "https://hooks.example.org/backup",   // or null; receives every message as a JSON POST
    "webhookToken": "…",                      // write only: bearer token for the webhook (16–4096 visible ASCII characters)
    "clearWebhookToken": true,                // write only: removes it
    "staleHours": null,                       // 1–8760; null: `stale_hours` of server.json (default 36)
    "warnings": false },                      // also notify about runs that finished with warnings
  "metrics": {
    "enabled": false,                         // GET /metrics
    "token": "…", "clearToken": true } }      // write only: bearer token for /metrics
```

Missing fields get the defaults shown; tokens stay unless set or cleared (like
passphrases) and are kept in `etc/secrets/webhook-token` and `etc/secrets/metrics-token`.
Responses carry `notifications.hasWebhookToken` and `metrics.hasToken`. A configuration
change of the settings is `{ collection: "settings", id: "settings" }`.

`POST /api/admin/notifications/test` `{}` → `{ results: [{ channel: "email" | "webhook",
ok, error? }] }`: sends a test message through every configured channel; `409` when
none is configured.

### Notifications

Notifications report changes, never states: a problem begins (one message) and ends (one
message), evaluated after every finished job and every minute:

| Kind | Subject | Begins when | Ends when |
| --- | --- | --- | --- |
| `failed` | destination | its newest finished run failed (error, interrupted, timed out) | a run succeeds |
| `warning` | destination | its newest finished run had warnings (sent only with `warnings`) | a run finishes without |
| `missed` | destination | its newest job is a missed or skipped slot | a later run is queued |
| `stale` | destination | enabled, and no success for the stale hours | a success |
| `failed` | repository | its last compaction failed | a compaction succeeds |
| `failed` | source (with `keepDays`) | its last cleanup of restore folders failed | a cleanup succeeds |
| `check-failed` | repository | its last check failed, found problems, timed out or was interrupted | a check passes |
| `check-overdue` | repository | as the attention item | a check's `borg check` starts |
| `low-disk` | repository | as the attention item | enough free space |

Each condition gets at most one message an hour; a change within that hour is sent when
it is over, if it still holds; the hour counts from the dispatch, and a message whose
condition ended while it waited is not sent. What was delivered is kept in
`var/state.db`, so a restart sends what is still due and repeats nothing delivered. A problem whose begin reached no channel (none configured then, or
a warning without `warnings`) sends no end either. A removed destination or repository,
and a disabled destination's staleness, are forgotten without a message.

The webhook receives (the email has the same title, detail and times as text):

```jsonc
{ "event": "problem",                         // "problem" | "recovery" | "test"
  "kind": "failed", "level": "error",         // "error" | "warning"; "ok" for recoveries and tests
  "title": "File server → Local array: backup failed",
  "detail": "Backup operation failed; see log",   // recoveries: "Was: <title of the problem>"
  "since": "2026-12-04T03:10:02.000Z",        // problems: when it began
  "at": "2026-12-04T03:10:03.000Z", "server": "backup-host",
  "subject": { "type": "destination", "id": "fileserver-local", "name": "File server → Local array", "sourceId": "fileserver" },   // or "repository", "source"
  "jobId": "…" }                              // when a job shows the problem
```

It is sent with `Authorization: Bearer TOKEN` when a token is set, times out after 10
seconds and must answer `2xx`; redirects are not followed. sendmail must exit with 0
within 30 seconds. Failed deliveries are logged and audited as `notification.failed`.

### Metrics

`GET /metrics` (outside `/api`) answers `404` unless `settings.metrics.enabled`. It needs
`Authorization: Bearer TOKEN` (the metrics token) or a login (cookie or Basic) with
operate on at least one source. The token and administrators get everything; other users
the destinations of the sources they may operate, and no repository metrics. Prometheus
text format 0.0.4, gauges unless marked as counters; samples without a value are left out:

| Metric | Labels | Value |
| --- | --- | --- |
| `borg_webgui_destination_last_success_timestamp_seconds` | `source`, `destination` | end of the last run that was done or had warnings |
| `borg_webgui_destination_last_result` | `source`, `destination` | last finished run: 0 done, 1 warning, 2 failed, interrupted, cancelled or timed out |
| `borg_webgui_destination_last_duration_seconds` | `source`, `destination` | its duration |
| `borg_webgui_destination_last_archive_original_bytes`, `…_compressed_bytes`, `…_deduplicated_bytes`, `…_files` | `source`, `destination` | statistics of the last successful backup |
| `borg_webgui_repository_size_bytes` | `repository` | deduplicated size of all archives |
| `borg_webgui_repository_free_bytes` | `repository` | free space (local repositories) |
| `borg_webgui_repository_last_check_timestamp_seconds` | `repository` | end of the last check |
| `borg_webgui_repository_last_check_result` | `repository` | 0 passed, 2 failed, found problems, timed out or was interrupted |
| `borg_webgui_jobs_running`, `borg_webgui_jobs_waiting` | – | jobs running (downloads included); queued or waiting for their repository |
| `borg_webgui_browse_requests_total`, `borg_webgui_browse_seconds_total` (counters), `borg_webgui_browse_max_seconds` | `index` (`bot`, `sqlite`), `view` (`files`, `backup`) | restore listings read since the start, their total and longest duration; token and administrators only |

### Exclusion preview

`POST /api/admin/preview-exclusions` `{ source, destinationId? }` → the patterns
`borg create` would use for this (unsaved) source, with the destination's
`extraPatterns` when `destinationId` names one of its destinations: source patterns,
destination patterns, template patterns, the service's own output directories (`pp:`)
and, for local sources, every absolute repository location (`pp:`).

### Audit log

`GET /api/admin/audit?before=TIME&limit=N` → the newest entries
`{ id, at, user, action, target, detail }`, oldest first.

| Action | Detail |
| --- | --- |
| `source.save`, `source.delete` | created, destinations, added, removed, whether the hooks changed (never their commands) |
| `repository.save`, `repository.delete` | created, location, credential, whether the Borg ID was cleared |
| `credential.save`, `credential.delete` | created, whether the passphrase changed or is set, SSH key file |
| `user.save`, `user.delete` | created, admin, enabled, access entries added/removed, whether the password changed |
| `backup.run`, `index.run`, `initialize.run`, `check.run`, `*.cancel` | job ID (checks: `verifyData`) |
| `repository.key-export` | location, whether it was exported, Borg's message when not |
| `restore.request`, `restore.cancel` | job ID, handle; archive, number of paths and first path |
| `restore.download`, `download.cancel` | job ID; archive, number of paths and first path |
| `restore.cleanup` (user `system`, target the source) | job ID, number of folders removed, the first 100 of them, how many were already gone |
| `session.login`, `session.logout`, `session.failed`, `session.lockout` | client address (method, lockout end) |
| `config.migrate` (user `system`) | version migrated from, sources, repositories, moved passphrases, legacy trees, conflicts, access widened by the migration (`accessExpansions`) |
| `settings.save` | number of recipients, webhook host (never its path or query), whether tokens changed, stale hours, warnings, metrics |
| `notification.test` | each channel's result |
| `notification.failed` (user `system`, target the channel) | title of the message, error |

Passwords, hashes, passphrases and tokens are never recorded.
