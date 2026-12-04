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
  longer active), `415`, `429` (sign-in throttled; `Retry-After`), `503` (stopping).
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
| `restore` | + request restores, see all restores of the source, cancel them and read their logs |
| `operate` | + start and cancel backups and index refreshes, read their logs |
| administrator | + `/api/admin`, repository initializations, checks and compactions and their jobs |

The requester of a restore can always see it, cancel it and read its log. Routes that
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
  "repositories": [{                          // administrators only
    "id", "name", "location", "credential",   // credential ID or null
    "hasPassphrase": true, "borgId": "5d17…", // borgId null until a backup reported it
    "maintenance": { "compact": "never", "checkEveryDays": 0, "verifyData": false }, "keyExportedAt": null,
    "lastCheckAt": "2026-12-01T05:42:10.000Z", "lastCheckResult": "ok",   // "ok" | "failed" | null (never checked)
    "lastCheckJob": "…",                      // the job of the last check, or null
    "sizeBytes": 812345678901, "sizeAt": "…", // deduplicated size of all archives, from the last backup's `borg create --json`; null before
    "freeBytes": 1234567890, "totalBytes": 4000000000000, "spaceAt": "…",   // local repositories: their file system, read every 10 minutes; else null
    "destinations": [{ "id": "fileserver-local", "sourceId": "fileserver" }],
    "lock": { "holders": ["backup File server to Local array (create archive)"], "waiting": [] }
  }]
}
```

Day status: `running` (a job is active), else the best outcome of the day: `ok` (a
successful run, even after a failure), `warning` (exit code 1), `failed` (error,
interrupted or cancelled), `missed` (only skipped or missed slots), `none`.

Attention items of destinations: `failed` (error) when the newest finished run ended
with an error, was interrupted or timed out; `missed` when the newest job is a missed or
skipped slot; `stale` when an enabled destination had no successful run for
`stale_hours` (`server.json`, default 36) — counted from its last success, or from when
the scheduler first saw it.

Attention items of repositories, for administrators only: `check-failed` (error) when
the last check failed or found problems; `check-overdue` when `checkEveryDays` passed by
more than a day since the last check (or since checks were enabled) and no check is
active; `low-disk` when a local repository's file system has less than
`low_disk_percent` (`server.json`, default 10) free; `key-not-exported` when the
repository's credential has a passphrase and its key was never exported.

## Browsing and restoring

| Route | Level | Result |
| --- | --- | --- |
| `GET /api/archives/:destination` | browse | `[null, "2026-11-30-030000", …]`: archive names of the restore index; position = archive number |
| `GET /api/data/:destination/PATH` | browse | union view of all archives: `{ a, s, t, l, C, S, c: { NAME: node } }` |
| `GET /api/data/:destination/PATH?archive=N&cursor=C` | browse | one archive, 200 entries per page: `{ c: { NAME: node }, next }` (`next` is the next cursor or null) |
| `POST /api/restore/:destination` | restore | body `{ archive, list }` → the restore handle (a JSON string) |

A destination without a restore index answers `404`. Directory names in `c` start with
`/`; nodes have `s` size, `t` time, `l` link target, `C`/`S` file count and size of a
directory, `a` the archive numbers (negative: unchanged since), and `c: null` for an
unloaded directory. `archive` and `cursor` are nonnegative integers given once.

`list` contains paths without a leading slash (`etc/hosts`, `home/alice/` for a whole
directory); no line breaks. The restore uses the destination's repository and
credential, and the source's restore directory and extract arguments as they are now;
later changes do not affect it. It extracts into
`DIRECTORY/DESTINATION/ARCHIVE/USER-HANDLE` (external sources:
`DIRECTORY/ARCHIVE/USER-HANDLE`). Its progress arrives as `job` events.

`GET /api/status` is the data of the classic main page (`index.html`): browsable trees
(`backups`: destination → archive count), restore rows (`state`), `scheduled`
destinations and `backupRuns` (jobs).

## Jobs

Backups, index refreshes (external sources), repository initializations, checks and
compactions, and restores are jobs:

```jsonc
{
  "id": "6f1c…", "kind": "backup",           // "backup" | "index" | "initialize" | "check" | "compact" | "restore"
  "destinationId": "fileserver-local",        // backup, index, restore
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
  "stages": [{ "name": "create", "startedAt": "…", "finishedAt": "…", "exitCode": 0 }],
  "details": { "verifyData": true },          // checks: whether data was verified
  "restore": { "handle": "3fa94c1e", "archive": "2026-12-01-030000", "paths": 2, "firstPath": "etc/hosts", "directory": "/restore/…" },  // restores
  "canOperate": true                          // the user may cancel it (while active) and read its log
}
```

`skipped` jobs are scheduled slots that did not run: missed while the server was
stopped, or skipped because the previous run was still active or the repository was
still in use at the next slot. They have no log. `interrupted` jobs were active when
the server stopped. A check whose Borg reports problems (exit code 1) ends as `error`
("Repository check found problems; see log"). Scheduled checks and compactions have
`origin: "scheduled"`.

| Route | Level | Result |
| --- | --- | --- |
| `GET /api/jobs?kind=K1,K2&destination=ID&before=TIME&limit=N` | as the job | the newest `limit` (1–500, default 100) visible jobs queued before `before`, oldest first; without `before` also every active one. `repository=ID` instead of `destination` selects the initializations, checks and compactions of a repository |
| `GET /api/jobs/:id` | as the job | the job; `404` when unknown or not visible |
| `POST /api/jobs/:id/cancel` | operate (backup, index), restore or requester (restore), admin (initialize, check, compact) | body `{}` → `{ cancelled: true }`; `409` when not active |
| `GET /api/jobs/:id/log` | as cancel | the log as `text/plain`; `404` when there is none |
| `GET /api/jobs/:id/log/stream` | as cancel | Server-Sent Events: `output` `{ text, truncated, available }` (the last 64 KiB), then `append` `{ text }`, then `end` `{ state }` when the job has finished |
| `POST /api/destinations/:id/run` | operate | body `{}` → `202` the queued job (a backup, or an index refresh for external sources); `409` when one is already queued or running |
| `GET /log/HANDLE.log` | as the restore | the log of a restore by its handle |

Pages continue with `before` = the `queuedAt` of the oldest job received; jobs sharing
that time are always delivered together. Backup, index and initialization jobs run one
at a time, and so do checks and compactions, beside them; a queued one says which job
it waits for in `message`.

## Event stream

`GET /api/events` (`Accept: text/event-stream`) sends what changes, each event filtered
with the user's current levels. A comment line every 25 seconds keeps it open; it ends
when the session ends or the user is disabled. Reload the REST data after every
(re)connect, then apply events.

| Event | Data | Sent to |
| --- | --- | --- |
| `job` | `{ kind, job }` after every change of a job; restores also carry `restore`, the main page's row | users who may see the job |
| `progress` | `{ id, destinationId, progress }` of a running backup, at most once a second | browse on its source |
| `schedule` | `{ nextRuns: { DESTINATION: time or null } }` when next run times change | the destinations of sources with browse |
| `config` | `{ changes: [{ collection, id, revision }] }` after every configuration change; `revision` null = removed | everyone; administrators see every change, others only changes of sources they can browse and of their own user |

## Administration

Everything under `/api/admin` requires an administrator.

### Configuration

`GET /api/admin/config` → `{ sources, repositories, credentials, users, templates,
serverTimezone }`. Credentials carry `hasPassphrase` instead of a passphrase; users
carry no password hash. `templates` are the exclusion templates
`{ id, name, description, patterns }`.

Each object has a `revision`. Writes name the revision they read:

| Route | Body | Result |
| --- | --- | --- |
| `PUT /api/admin/sources/:id` | `{ revision, source }` | `{ revision, source, changes }` |
| `PUT /api/admin/repositories/:id` | `{ revision, repository }` | `{ revision, repository, changes }` |
| `PUT /api/admin/credentials/:id` | `{ revision, credential }` | `{ revision, credential, changes }` |
| `PUT /api/admin/users/:id` | `{ revision, user }` | `{ revision, user, changes }` |
| `DELETE /api/admin/…/:id` | `{ revision }` | `{ deleted: true, changes }` |

`revision: null` creates the object (`409` if it exists). A number must match the
stored revision (`409` "was changed meanwhile; reload before saving", or "no longer
exists"); edits of other objects never conflict. A `revision` inside the object is
ignored, so the object from `GET` can be sent back. The ID in the path must equal the
object's ID. `changes` lists every object the write changed (deleting a source also
changes the users that had access to it). Unknown objects in `DELETE` are `404`.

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
  "hooks": { "before": null },                // reserved; only null is accepted
  "restore": { "directory": "./restore", "keepDays": 0, "extractArgs": [] },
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
`DESTINATION-data-tree.bin`. A destination's ID is its archive prefix: to change it,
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

Disabling a user ends its sessions; a new password ends its other sessions. The last
enabled administrator cannot be removed or disabled (`409`).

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
| `source.save`, `source.delete` | created, destinations, added, removed |
| `repository.save`, `repository.delete` | created, location, credential, whether the Borg ID was cleared |
| `credential.save`, `credential.delete` | created, whether the passphrase changed or is set, SSH key file |
| `user.save`, `user.delete` | created, admin, enabled, access entries added/removed, whether the password changed |
| `backup.run`, `index.run`, `initialize.run`, `check.run`, `*.cancel` | job ID (checks: `verifyData`) |
| `repository.key-export` | location, whether it was exported, Borg's message when not |
| `restore.request`, `restore.cancel` | job ID, handle; archive, number of paths and first path |
| `session.login`, `session.logout`, `session.failed`, `session.lockout` | client address (method, lockout end) |
| `config.migrate` (user `system`) | version migrated from, sources, repositories, moved passphrases, legacy trees, conflicts |

Passwords, hashes and passphrases are never recorded.
