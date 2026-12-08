# Validating SQLite as restore-index format

Status: **phases V1–V5 implemented** on branch `feature/sqlite_index_validation` and validated at
smoke and reduced scale on the development machine
([results](docs/sqlite-index-results-2026-12-07-reduced.md)). Still open: V0 (real `borg diff`
samples, criteria), V6 (the full run on a big machine) and V7 (real data and the shadow period).
Production defaults are unchanged. What differs from this plan is recorded under
[Implementation notes](#implementation-notes) at the end.

This plan describes how to build an SQLite-based restore index that runs *next to*
the existing binary offset tree (bOt0/bOt1, `tree.js` + `dbuffer.js`), how both are
driven from one CLI, and how to compare them on synthetic data at the scale of the
largest production backup set and afterwards on real data. Production defaults do
not change until the comparison has been evaluated.

Contents

1. Goal and decision
2. What is being compared
3. Parity contract
4. SQLite variant: design for parallel operation
5. Unified index CLI
6. Mock data suite (`bench/mockgen`)
7. Selection test tool (`bench/select-sim`)
8. Benchmark procedure
9. Real-data validation
10. Machine requirements and run time
11. Report and acceptance criteria
12. Work breakdown
13. Observations about bOt made while planning
14. Open questions

---

## 1. Goal and decision

The bOt format was tailored to three requirements, which remain the yardstick:

| Requirement | How bOt meets it today |
| --- | --- |
| Little disk space | Varint encoding, no per-version metadata (only the latest size/mtime/link per entry), names stored once per directory entry. |
| Cache-friendly selection browsing | Leaves are written before their directory, so a directory and its children are physically close; one seek per node, 512-byte reads. bOt1 adds a per-directory name index (binary search) and an implicit interval tree for backup-first paging. |
| Out-of-core build | `tree.js -i/-a` streams one archive listing, loads only the directories on the current path, writes a new file bottom-up; memory is bounded by the current directory. |

Known costs of bOt that motivate the comparison:

- Every added **or removed** archive rewrites the complete file (`.new` + rename).
  At 1.5 GB per tree, a daily backup with daily pruning writes ≥ 3 GB per day.
- Archive numbers are positional; removing an archive renumbers every node.
- History arrays store one varint **per archive in which an entry exists**, so the
  file grows with `files × archives` even for files that never change.
- Readers share one file cursor (`withTree` serializes all requests per tree).

The question to answer: **can SQLite meet the three requirements at least as well,
while making append/prune proportional to the changes instead of the tree size?**
The answer is decided only by measurements (§11), first on mock data (§6–8), then
on the real backup set (§9).

## 2. What is being compared

| Id | Format | Notes |
| --- | --- | --- |
| `bot` | bOt1 written by the current `tree.js` (`-i`, and `-m` where memory allows) | Baseline. bOt0 is not measured; it is only readable legacy. |
| `sq1` | SQLite, normalized schema (§4.3 V1) | Flexible queries, more indexes. |
| `sq2` | SQLite, clustered/packed schema (§4.3 V2) | Closest to bOt's locality: one B-tree row per entry, history packed in a BLOB. |
| `sq2d` | `sq2` built from **change lists** (borg diff) instead of full listings | Tests the O(changes) ingest path (§4.5). |
| `sq2f` | optional: `sq2` + per-version metadata | Only if historical sizes/mtimes are wanted (§14). Enables re-merging split versions. |

All SQLite variants store **the same information as bOt** unless marked otherwise,
so that sizes are comparable and the outputs can be checked for equality.

Expected trade-off (hypothesis to be confirmed, not a result):

- bOt costs ≈ `files × (name + metadata + archives-present)` bytes; at 100 archives
  the history array dominates for static files.
- SQLite costs ≈ `entries × (row + index overhead)` + `changes × small`; a file that
  never changes needs one presence run regardless of the number of archives.
- Break-even is therefore expected somewhere around a few dozen archives; below it
  bOt is smaller, above it SQLite may be smaller. B-tree page fill (≈ 70–90 %) and
  the lack of compression in SQLite work against it.

## 3. Parity contract

To run both formats in parallel and to validate correctness, the SQLite reader must
produce **the same API responses** as the bOt reader:

| Endpoint (server) | bOt function | Contract |
| --- | --- | --- |
| `GET /api/archives/:backup` | `entry.archives` | Identical array (index 0 is `null`; names are the timestamp part). |
| `GET /api/data/:backup/:path` (files first) | `browseFiles` | Identical JSON: node `{a,s,t,l,C,S,c}` and children with `a` arrays using **positional** archive numbers, signs as described below. |
| `GET /api/data/:backup/:path?archive=N&cursor=C` (backup first) | `browseArchive` | Same **set** of children with identical `{s,c,C,S}` after concatenating all pages; page order may differ (bOt orders by presence start, SQLite by name). The cursor becomes an opaque string (API change: accept a string, client already echoes `next`). |

Semantics to reproduce exactly (read from the current code; the differential test
in §4.8 is the authority):

- **Sign of history entries (files/links):** the first archive in which a version
  exists is negative, following archives with unchanged `(size, mtime, link)` are
  positive. Reappearing after a gap with the *same* metadata is positive (no new
  version). After removing an archive, the first remaining archive of a version
  becomes negative (`remove_archive`).
- **Directories:** a directory's array lists every archive in which it exists; in the
  current code every element ends up **negative** (see §13).
- **Latest metadata only:** `s`, `t`, `l` belong to the last added archive; if the
  removed archive held the only remaining occurrence of the latest version, bOt
  clears them (`tree.s = tree.t = tree.l = undefined`).
- **`C`/`S` on directories:** maximum over time of "number of entries below" and
  "sum of latest sizes below", computed over the union tree of all entries that are
  still in the index. In `-i` mode the maximum is taken after every added archive,
  in `-m` mode only once. Parity is defined against `-i` builds.
- Removing an archive never re-merges versions that were split by it (bOt has no
  per-version metadata). `sq1/sq2` keep this behaviour; only `sq2f` may merge.

## 4. SQLite variant: design for parallel operation

### 4.1 Principles

- No change to bOt files, `tree.js` behaviour or production defaults.
- One **reader interface** used by the server and the benchmark tools, implemented
  by both formats; one **builder interface** fed by the same listing stream.
- SQLite via the built-in `node:sqlite` (Node 24; SQLite 3.54 in the current
  runtime). No native add-on.
- Everything new lives in `index/` (TypeScript) and `bench/` (tools); `tree.js` gets
  at most an input-adapter change (§4.4).

### 4.2 Interfaces

```ts
// index/types.ts
export interface ListingEntry { type: 'd' | '-' | 'l' | string; path: string; size?: number; mtime?: number; link?: string; }
export interface ArchiveRef   { name: string; started?: number; }             // name = timestamp part, as today

export interface IndexBuilder {
    addArchive (archive: ArchiveRef, entries: AsyncIterable<ListingEntry>): Promise<BuildStats>;
    addArchiveFromChanges? (archive: ArchiveRef, changes: AsyncIterable<ChangeEntry>): Promise<BuildStats>;
    removeArchive (name: string): Promise<BuildStats>;
    close (): Promise<void>;
}
export interface IndexReader {
    readonly format: 'bot' | 'sqlite';
    archives (): (string | null)[];
    filesFirst (path: string): Promise<PublicNode | null>;                    // = browseFiles today
    snapshotPage (path: string, archive: number, cursor: string | null, limit: number): Promise<ArchivePage | null>;
    history? (path: string): Promise<PublicNode | null>;                     // single entry, for select-sim
    close (): Promise<void>;
}
```

`index/bot-reader.ts` wraps the existing `DBuffer` + `archive-browse.ts` code without
behaviour change. `index/sqlite-reader.ts` and `index/sqlite-builder.ts` are new.

### 4.3 Schemas

Common settings, all to be measured where marked:

```sql
PRAGMA page_size = 8192;          -- measured: 4096 / 8192 / 16384 / 65536
PRAGMA journal_mode = WAL;        -- bulk build mode: OFF (measured separately)
PRAGMA synchronous = NORMAL;
PRAGMA cache_size = -262144;      -- 256 MiB; measured: 64 MiB / 256 MiB / 2 GiB
PRAGMA temp_store = FILE;         -- keep RAM bounded during builds

CREATE TABLE meta    (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;     -- format version, repository identity
CREATE TABLE archive (ordinal INTEGER PRIMARY KEY,                         -- stable, never reused
                      name TEXT NOT NULL UNIQUE, started INTEGER, live INTEGER NOT NULL DEFAULT 1);
```

Archive ordinals are **stable**. Removing an archive sets `live = 0`; the reader maps
live ordinals to the positional numbers the API uses. Nothing is renumbered.

**V1 — normalized**

```sql
CREATE TABLE entry (id INTEGER PRIMARY KEY, parent INTEGER NOT NULL, name TEXT NOT NULL,
                    kind INTEGER NOT NULL,                 -- 0 file, 1 dir, 2 link, 3 other
                    size INTEGER, mtime INTEGER, link TEXT,-- latest metadata, as bOt
                    agg_count INTEGER, agg_size INTEGER,   -- C / S for directories
                    UNIQUE (parent, name));
CREATE TABLE presence (entry INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER,  -- ordinals; NULL = open
                       PRIMARY KEY (entry, first)) WITHOUT ROWID;
CREATE TABLE version_start (entry INTEGER NOT NULL, ordinal INTEGER NOT NULL,         -- negative history entries
                            PRIMARY KEY (entry, ordinal)) WITHOUT ROWID;
CREATE INDEX version_start_by_ordinal ON version_start (ordinal, entry);              -- O(changes) removal
```

**V2 — clustered and packed**

```sql
CREATE TABLE node (parent INTEGER NOT NULL, name TEXT NOT NULL,
                   dir_id INTEGER,                          -- only for directories
                   kind INTEGER NOT NULL, size INTEGER, mtime INTEGER, link TEXT,
                   agg_count INTEGER, agg_size INTEGER,
                   hist BLOB NOT NULL,                      -- packed presence runs + version starts
                   PRIMARY KEY (parent, name)) WITHOUT ROWID;
CREATE TABLE dir (id INTEGER PRIMARY KEY, parent INTEGER NOT NULL, name TEXT NOT NULL);  -- upward walks
CREATE TABLE changed (ordinal INTEGER NOT NULL, parent INTEGER NOT NULL,                  -- dirs with changes per archive
                      PRIMARY KEY (ordinal, parent)) WITHOUT ROWID;
```

- Children of a directory are one contiguous key range → one range scan per
  listing, comparable to bOt's locality.
- `hist` encoding: `uvarint runCount, (uvarint startDelta, uvarint length | open)*,
  uvarint startCount, (uvarint delta)*`. A never-changed file costs ≈ 3 bytes.
- Removal uses `changed` to visit only directories that had changes at the removed
  archive (plus the archive table update).
- Optional V2n: replace `name` by a name-dictionary id if names dominate the size
  (decided from `dbstat`/`page_count` data of the first full run).

### 4.4 Input adapters

Both builders consume the same normalized `ListingEntry` stream from:

1. `borg list --json-lines --format …` (as `tree.js` does today);
2. listing files `NAME.json`, `NAME.json.gz`, `NAME.json.zst` (zstd through
   `node:zlib`); `.bz2` stays supported but is too slow for benchmarks;
3. the mock generator (§6) through a pipe or a temporary file.

`tree.js` needs one small, behaviour-neutral change for the benchmark: accept `.gz`
and `.zst` listing files in `read_tree` in addition to `.json`/`.bz2`.

### 4.5 Ingest algorithms (SQLite)

All work for one archive is **one transaction**. Readers keep working during ingest
(WAL). A crash rolls back to the previous archive; no `.new` file, no rename, no
file watcher.

**Full listing (`sq1`, `sq2`)** — out-of-core like `tree.js -i`:

1. Allocate ordinal `o`. Walk the listing in Borg's order (directory, then its
   children, depth first). Keep a stack of `(dir id, seen-children set)` for the
   current path only; memory is bounded by the current directory, as in bOt.
2. For each entry: look up `(parent, name)`.
   - New → insert with presence `[o, open)`, version start `o`, latest metadata;
     add `+1` / `+size` to the pending aggregate deltas of all ancestors.
   - Existing, open presence run, same metadata → nothing to write.
   - Existing, closed presence → open a new run at `o` (same metadata: no version start).
   - Metadata changed → version start `o`, update latest metadata, size delta to ancestors.
3. When leaving a directory: close the open runs of children that were not seen in
   this archive (`last = previous live ordinal`); a vanished directory closes its
   whole subtree (cost proportional to the deleted subtree, as in bOt).
4. Apply aggregated ancestor deltas once per directory; `agg_* = max(agg_*, current)`.

Write volume is proportional to the **changes**, read volume to the listing size.

**Change list (`sq2d`)**: same updates, but driven by a list of added, removed and
modified paths with their new metadata. In production this would come from
`borg diff --json-lines PREV NEW` plus a filtered `borg list` for the changed paths
(Borg does not report the new size/mtime in every diff record; the exact record
format of the installed Borg version is captured in phase V0). The mock generator
emits the change list directly (§6.6). bOt cannot use this path.

**Removal**: mark the archive dead; for `sq1` visit `version_start_by_ordinal = o`,
for `sq2` the directories in `changed WHERE ordinal = o`; drop presence runs/version
starts that no longer contain a live archive; apply the bOt rules of §3 (latest
metadata, sign moves to the next live archive). Expected cost: O(changes at `o`).

### 4.6 Read queries

- Path resolution: one `(parent, name)` lookup per path component (both schemas).
- Files first: range scan of the directory's children; build `a` arrays from presence
  runs, version starts and the live-archive list.
- Backup first: keyset pagination `name > cursor ORDER BY name LIMIT 200`, filtered by
  presence at the requested ordinal. Wide directories (≥ 100 000 children) where few
  children exist in the requested archive are the known weak spot compared to the
  bOt1 interval tree; measured explicitly (workflow W5). If it fails the criteria,
  add a per-directory presence table only for directories above a size threshold.
- `node:sqlite` is synchronous. In the server, ordinary listings run inline
  (sub-millisecond to a few ms); anything that can exceed ~20 ms (wide directories,
  exact sizes) runs in a worker thread. The benchmark measures both inline latency
  and event-loop blocking.

### 4.7 Server integration (opt-in, shadow mode)

- `server.json` legacy trees: a `*-data-tree.sqlite` file is opened with the SQLite
  reader; `*-data-tree.bin` keeps using bOt.
- Managed destinations: new option `indexFormats: ["bot"]` (default) or
  `["bot", "sqlite"]` (**shadow mode**). The backup's index stage first updates bOt
  (authoritative, failure fails the run as today), then the SQLite index (failure is
  logged and recorded, never fails the run). Duration, bytes written and file size
  of both are stored in the run statistics, so the site collects comparison data
  from every real backup without risk.
- Admins can switch the serving reader per tree (`servedIndex: "bot" | "sqlite"`) and
  request either explicitly for A/B checks (`?index=sqlite`, admin only).
- Request timing per reader is logged for later comparison.

### 4.8 Correctness checks

- **Differential unit tests:** random small trees and random sequences of add/remove
  operations (fuzzing with a fixed seed set) built by `tree.js -i` and by every SQLite
  builder; all three endpoints of §3 must return identical results for every path and
  archive. This is the authority for the parity rules.
- **Existing fixtures:** run the current `test/archive-browse.test.js` scenarios
  against both readers.
- **Ground truth:** the mock generator knows every entry's true presence and versions
  (§6.7); sampled paths are checked against it.
- **Cross-format compare on big data:** `index compare` (§5) walks a sample of
  directories and archives in both indexes and reports any difference.

## 5. Unified index CLI

One entry point drives both formats, so every benchmark step and every manual check
uses the same commands. For `--format bot` the commands delegate to `tree.js` and the
existing reader; output is JSON (one document per command) for scripting.

```text
node dist/index-cli.js <command> --format bot|sqlite [--schema v1|v2] --index FILE [options]

  build     --listings DIR [--archives N] [--bulk]     build from listing files NAME.json[.gz|.zst] in name order
  add       --listing FILE | --changes FILE            add one archive (name from file name)
  add       --repo REPO --archive NAME                 add from borg list
  remove    --archive NAME                             remove one archive
  sync      --repo REPO --match REGEX                  like tree.js /REGEX: add missing, remove vanished archives
  archives                                             list archives (positional number, name, ordinal)
  ls        --path P [--archive N --cursor C --limit L]   files first, or one backup-first page
  history   --path P                                   history (a array) and metadata of one entry
  select    --paths-from FILE [--archive N]            available archives for a selection (UI semantics),
                                                       estimated count/size, restore pattern list
  stats                                                file size, page counts per table/index, archive count
  compare   --other-format F --other-index FILE [--sample N --seed S]   parity check between two indexes
  convert   --from-index BOT_FILE                      build an SQLite index from an existing bOt file (no Borg)
```

`convert` matters for real data: the site's existing bOt file (upgraded to bOt1 with
`tree.js -i`) can be converted without listing 80 archives again. It only carries
bOt's information, which is exactly what `sq1`/`sq2` store.

Every command prints `{ "ms": …, "cpuUserMs": …, "cpuSystemMs": …, "maxRssKiB": …,
"readBytes": …, "writeBytes": … }` (from `process.resourceUsage()` and
`/proc/self/io`) with `--metrics`, so the harness does not depend on parsing logs.

## 6. Mock data suite (`bench/mockgen`)

### 6.1 Purpose and principle

The generator produces exactly what both builders consume — **Borg listings**
(and change lists) for 4 spaces × 100 backups — without creating terabytes of files
and without running Borg. Index cost does not depend on file *contents*, only on
the listing, so this is sufficient for comparing index formats (the Borg side is
identical for both formats and is measured once on real data, §9).

### 6.2 Spaces

| Space | Character | Total size | Files | Directories | Depth | Name lengths |
| --- | --- | --- | --- | --- | --- | --- |
| `S1 research` | few huge files (HDF5, images, raw data) | 10 TB | 100 000 | ≈ 2 000 | ≤ 6 | long, structured (dates, run ids), 20–120 B |
| `S2 projects` | office, CAD, source trees | 6 TB | 5 000 000 | ≈ 300 000 | ≤ 15 | 4–80 B, mixed case |
| `S3 home` | home directories, dotfiles, caches, dependency trees | 4 TB | 20 000 000 | ≈ 1 500 000 | ≤ 30 | 1–255 B, UTF-8 (umlauts, CJK), long tail to 255 B |
| `S4 mail` | maildir-like, very wide directories (up to 200 000 entries) | 2 TB | 50 000 000 | ≈ 200 000 | ≤ 6 | 40–70 B maildir-style names |

Sizes follow per-space log-normal distributions scaled so the totals match; mtimes of
the initial state are spread over 10 years. Each space also contains: empty
directories, symlinks (including targets of 1–4095 bytes), files with names at the
255-byte limit, and paths up to 4 KB.

### 6.3 Change model per backup

For every backup `k = 2…100` and space, draw (log-uniform, seeded):

- `changedFiles_k ∈ [100, 20 000]`
- `changedBytes_k ∈ [100 MB, 10 GB]` — new sizes of the changed/added files are
  scaled so their sum matches `changedBytes_k`.

Operations within the change set (shares of `changedFiles_k`):

| Operation | Share | Effect on the index |
| --- | --- | --- |
| modify (size and mtime) | 70 % | new version |
| touch (mtime only) | 5 % | new version (metadata differs) |
| add new file | 12 % | new entry |
| delete file | 6 % | presence run closed |
| re-create previously deleted file, same metadata | 1 % | presence gap, **no** new version |
| re-create previously deleted file, new metadata | 1 % | presence gap + new version |
| add / delete directory subtree (10–2 000 files) | 3 % | many entries at once |
| rename/move a directory subtree (100–5 000 files) | 2 %, at most every ≈10th backup | delete + add of a whole subtree |

### 6.4 Change-frequency classes

Every file belongs to one class, assigned deterministically from its id. Class sizes
are derived from the total change budget `B = Σ changedFiles_k` (≈ 375 000 events on
average per space), not from the number of files, so the large spaces stay realistic
(> 99 % of their files never change):

| Class | Changes over 100 backups | Share of the budget | Example |
| --- | --- | --- | --- |
| never | 0 | — (all remaining files) | archives, old projects |
| once | exactly 1, at a random backup | 40 % | finished documents |
| few | 2–5 | 20 % | papers being revised |
| often | each backup with probability 0.1–0.3 | 5 % | active project files |
| always | every backup | 2 % (20–100 files) | logs, mailbox indexes, shell history |
| adds/deletes/renames | — | remaining 33 % | see §6.3 |

`changedFiles_k` is met by first taking all `always` files and the `often` draws,
then scheduled `once`/`few` events (scheduled at start so every file changes exactly
as often as its class says), then structural operations.

### 6.5 Listing format and order

- One JSON line per item, the fields `tree.js` reads plus `mode`:
  `{"type":"-","mode":"-rw-r--r--","path":"home/u0042/…","size":12345,"isomtime":"2025-03-01T12:34:56.000000","linktarget":""}`.
- Order like `borg create` traversal: a directory, then its contents depth first;
  child order is a stable pseudo-random permutation per directory (scandir-like, not
  sorted), unchanged between backups unless entries are added.
- Archive names `S3-2026-01-01-030000` … daily at 03:00 UTC, so `tree.js` file-name
  parsing works unchanged.
- Approximate listing size per archive: S1 15 MB, S2 0.7 GB, S3 2.8 GB, S4 7 GB
  (uncompressed). Listings are **never kept for all archives**: the harness generates
  archive `k`, feeds every format, then deletes it.

### 6.6 Change lists

For `sq2d`, the generator writes the change list of archive `k` against `k-1`:
`{"op":"add|modify|delete","path":…,"type":…,"size":…,"isomtime":…,"linktarget":…}`.
Record layout is chosen to be trivially convertible from the real
`borg diff --json-lines` + filtered `borg list` output captured in phase V0.

### 6.7 Determinism, state, truth

- Seeded PRNG per space (`--seed`); names derived from `(entry id, seed)` so they need
  no storage.
- State in typed arrays (parent dir, name seed, size, mtime, class, flags):
  ≈ 25 bytes per file → S4 ≈ 1.3 GB RAM. Child lists as CSR arrays, rebuilt when
  structure changes.
- `--checkpoint DIR` writes the state after each archive (S4 ≈ 1.3 GB, two kept), so
  a multi-day run can resume.
- `--truth FILE` writes ground truth for a seeded sample of paths (≈ 10 000 per
  space, biased towards deleted, re-created, often-changed and deep entries): every
  archive in which the path exists and every version boundary.
- `--scale F` multiplies files, directories, bytes and change counts (smoke tests:
  `0.001`), `--archives N` limits the backup count.

### 6.8 Generator commands

```text
node bench/mockgen.js --space S3 --archives 100 --seed 3 --out DIR [--changes] [--truth FILE] [--checkpoint DIR] [--scale F]
     # long-running; writes DIR/S3-…json(.zst) one archive at a time and waits
     # until the harness deletes it (or --keep N files exist) before writing the next
node bench/mockgen.js --space S3 --describe          # prints the space parameters and class sizes
```

Generator throughput is measured on its own first (target ≥ 1.5 M lines/s, i.e.
S4 ≤ 35 s per archive), so it never dominates the measured index steps; index
steps always read from a finished temporary file, not from the generator pipe.

### 6.9 Optional end-to-end check with real Borg (small)

`--materialize DIR` writes the S2 profile at `--scale 0.001` (≈ 5 000 files, sizes
capped at 4 KiB, mtimes set via `utimes`) and applies the change sets between
`borg create` runs (20 archives). Indexes built from `borg list` and from the
generator listing (with the same capped sizes) must be identical. This validates the
Borg adapter without terabytes of data.

## 7. Selection test tool (`bench/select-sim`)

Simulates what a user does in the restore UI and records, **for every step**, the
latency, the response size and the exact archives that are involved.

### 7.1 Workflows

| Id | Workflow | Steps |
| --- | --- | --- |
| W1 | Drill-down, files first | Root listing → choose a top-level directory (weighted by `C`) → descend 3–8 levels. At each level select the current directory as a whole and compute the archive options the UI would offer. |
| W2 | Find a deleted file | Pick from the truth sample a file deleted ≥ 20 backups ago at depth ≥ 4; navigate the path from the root; select it; compute archives containing it. |
| W3 | Mixed selection | At depth 3–6 select 1–3 subdirectories fully, 5–50 single files, then deselect one child inside a selected directory (partial selection); compute the archives in which **all** selected items exist, plus count/size estimate. |
| W4 | Drill-down, backup first | Choose the latest, a middle and the oldest archive; descend 3–8 levels; load all pages for directories ≤ 5 000 children, otherwise the first 3 pages. |
| W5 | Wide directory | The widest directories (S4: 100 000–200 000 entries): full files-first listing; backup-first paging through the whole directory at the latest and the oldest archive. |
| W6 | Restore plan | For the final selections of W1–W3: build the pattern list exactly as `server.ts` does, check it against the truth; SQLite only, informative: exact count/size at the chosen archive. |

Every workflow runs 200× per space with seeded random choices (W5: 20×).

### 7.2 "Archives involved" at each step

The tool contains a port of the UI logic in `public/listing.js`
(`find_available_archives`, `merge_ar`, `arToSelect`) and records for each step:

- the set of archives in which the current selection can be restored;
- the grouped options as the archive `<select>` would show them (runs of unchanged
  content merged);
- the estimated restore count and size (`C+1`, `S`/`s` as the UI computes them).

Results of `bot` and every SQLite variant must be identical (parity), and the
presence sets must match the generator's truth.

### 7.3 Commands and output

```text
node bench/select-sim.js --format bot|sqlite [--schema v2] --index FILE --truth FILE \
     --workflow W1..W6|all --runs 200 --seed 1 [--cold] [--concurrency 1|4|16] [--http URL] --out results.jsonl
```

- In-process mode uses `IndexReader` directly (pure index cost).
- `--http URL` drives a running server through the real API (Phase B, concurrency).
- `--cold` drops the page cache before each workflow run
  (`sync; echo 3 > /proc/sys/vm/drop_caches`, needs root; otherwise `vmtouch -e` on the
  index file) and starts a fresh reader.
- Output per step: workflow, run, step, path depth, children, response bytes,
  latency, archive set, grouped options, estimates. `bench/report` aggregates
  p50/p95/p99/max per workflow and step type.

## 8. Benchmark procedure

All steps are driven by `bench/run.js`, which runs every measured command as a
separate process under `/usr/bin/time -v` (wall, user, system, max RSS, file system
in/out) and additionally samples the work directory size every second to record the
**peak disk usage** (bOt `.new` copies, SQLite WAL/temp files). Results go to
`results/<run-id>/*.jsonl`; the report generator produces Markdown tables and CSV.

Each step runs with formats in a fixed order and, for timing-critical steps, 3
repetitions (median reported). Machine idle otherwise; page cache state recorded.

| Stage | What | Measured |
| --- | --- | --- |
| 0 Calibration | Machine data (CPU, RAM, disk model, `fio` sequential/random read), generator throughput per space | — |
| 1 Smoke | All spaces at `--scale 0.001`, 10 archives, all formats, `compare`, truth check | correctness only |
| 2 Generation | Per space, archives 1…100 sequentially: generate listing `k` (+ change list) → `bot` add (`tree.js -c -i FILE +listing`) → `sq1` add → `sq2` add → `sq2d` add. Separately: one-shot builds (`tree.js -m`, `index build --bulk`) where memory allows | per archive: time, CPU, max RSS, bytes read/written, file size after the step, peak disk; growth curves over k |
| 3 Fetching | At 100 archives: `select-sim` all workflows, warm and cold | latency p50/p95/p99/max per step type, bytes read, reader RSS, event-loop blocking |
| 4 Appending | Archives 101–110 with daily pruning (retention 14 d / 8 w / 24 m applied to the daily series, so several old archives are removed per day): add and remove measured separately; W1/W4 loop running concurrently to measure query latency during writes | per add/remove: time, bytes written, peak disk; query latency during writes |
| 5 Memory limits | Archive 111 add and W1/W4 under `systemd-run --scope -p MemoryMax=1G` and `2G` | success/failure, time, swap/page faults |
| 6 Server concurrency | Real server per format, `select-sim --http` with 1, 4, 16 parallel clients (W1+W4 mix) | throughput, latency percentiles |
| 7 Crash safety | `kill -9` of each builder at a random point during an add, then `compare` and a full W1 run | index still usable and equal to the state before the add |
| 8 Optional | Stage 3 repeated with the index on an HDD (if the site stores indexes on HDD) | cold latency |

Interpretation notes:

- `bot` add time includes the full rewrite; the report shows the per-archive cost as
  a function of tree size, which is the main hypothesis to test.
- Listing parsing is common to all full-listing formats; the report also shows the
  time of a "parse only" pass to separate parsing from index work.
- `sq2d` shows what the change-list path could save; whether real Borg can deliver
  change lists cheaply is decided in §9.

## 9. Real-data validation

After a positive mock result, on the site's largest backup set:

1. **Capture once (phase V0):** for 3 consecutive archives, record wall time and output
   size of `borg list --json-lines` and of `borg diff --json-lines` (Borg side cost);
   keep the listings compressed (`.json.zst`) for repeatable runs; keep a sample of
   the diff records to fix the change-list adapter format.
2. **Rebuild both indices** from the same listings: `tree.js` (bOt1) and `index build`
   (`sq2`, and `sq1` if still in the race). Additionally `index convert` from the
   upgraded bOt1 file to check that conversion and direct build agree.
3. **Compare:** `index compare` over all directories down to depth 4 and a random
   sample below; must report no difference.
4. **Use cases:** `select-sim` with paths sampled from the real index (no truth file;
   parity only), warm and cold, plus the HTTP concurrency stage.
5. **Shadow mode** (§4.7) on the managed destination for 2–4 weeks: every real backup
   updates both indexes and records their costs in the run statistics.

## 10. Machine requirements and run time

Real backup data is **not** needed for stages 1–8: the generator replaces the
archives, so the multi-terabyte spaces exist only as listings. Disk space is needed
for indexes, the current listing, checkpoints and the `.new` copy of bOt.

| Item | Estimate (largest space S4 / all spaces) |
| --- | --- |
| bOt file at 100 archives | ≈ 10 GB / ≈ 15 GB (≈ 200 B per file at 100 archives, extrapolated from 1.5 GB for 7 M files × 80 archives) |
| bOt peak during add | 2 × file size |
| SQLite files (sq1, sq2, sq2d) | to be measured; plan for ≈ 1–1.5 × bOt each |
| Current listing | 7 GB uncompressed (S4) |
| Generator checkpoints | 2 × 1.3 GB (S4) |
| **Recommended free space** | **≥ 250 GB on SSD** (≥ 100 GB absolute minimum when running spaces one after another and deleting finished indexes) |
| RAM | ≥ 16 GB, 32 GB recommended (generator 1.5 GB, builders bounded; `tree.js -m` for S3/S4 is expected to exceed any reasonable RAM and is skipped after a recorded failure) |
| CPU | ≥ 4 cores (formats run one after another; spaces may run in parallel on separate disks) |
| Root access | for dropping the page cache and cgroup memory limits |
| Borg | only for §6.9 and §9 |

Run time (rough, to be refined after stage 1): S4 add ≈ 5–15 min per archive and
format at full size → stage 2 for S4 alone ≈ 1–2 days for all formats; all stages
≈ 3–5 days of machine time. A **reduced profile** (S4 30 archives, S3 50, S1/S2 100)
gives first answers in about one day; the harness supports `--archives` per space
and resumes from checkpoints.

## 11. Report and acceptance criteria

The report (`results/<run-id>/report.md`) contains, per space and format:

- generation: total time, CPU, max RSS, bytes written, final size, peak disk; per-archive
  curves;
- appending: add and remove at 100+ archives (median of 10), bytes written;
- fetching: per workflow and step type p50/p95/p99 warm/cold, bytes read, reader RSS;
- parity and truth results; crash-safety results; memory-limit results;
- SQLite size breakdown per table/index.

Proposed criteria (to be confirmed before the run, §14):

| Criterion | Threshold for SQLite |
| --- | --- |
| Correctness | 100 % parity with bOt; 100 % agreement with truth presence sets |
| Space at 100 archives | ≤ 1.25 × bOt1 for every space |
| Append (add + prune of one day) | ≤ 50 % of bOt1 wall time and ≤ 25 % of bytes written |
| Fetch, warm | p95 ≤ 1.5 × bOt1 and ≤ 100 ms per UI step |
| Fetch, cold | p95 ≤ 2 × bOt1 and ≤ 1 s per UI step |
| Wide directories (W5) | ≤ 2 × bOt1 per page |
| Memory | add and queries succeed under `MemoryMax=2G` for S4 |
| Crash safety | index usable and unchanged after `kill -9` during add |

Decision rule: adopt SQLite if correctness, memory and crash safety pass and at
least two of space/append/fetch are better than bOt with none outside its threshold.
Otherwise keep bOt and consider the cheaper bOt improvements listed in §13.

## 12. Work breakdown

All work on branch `feature/sqlite_index_validation` (code under `index/` and `bench/`), no
change to production defaults.

| Phase | Content | Rough effort |
| --- | --- | --- |
| V0 | Capture real `borg diff`/`borg list` samples and timings; agree on criteria (§14) | 0.5 d |
| V1 | `IndexReader`/`IndexBuilder` interfaces, bOt adapter, CLI skeleton, `.gz/.zst` listing input in `tree.js` | 1 d |
| V2 | SQLite builders (V1, V2 schema, full listing, change list, removal), reader, differential fuzz tests against bOt | 4–5 d |
| V3 | Mock generator with classes, operations, truth, checkpoints, `--scale`; smoke profile in CI | 3 d |
| V4 | `select-sim` with UI-logic port, HTTP mode; `bench/run` harness and report generator | 3 d |
| V5 | Server integration: reader switch, shadow mode, metrics | 1–2 d |
| V6 | Full mock run on the big machine (not in CI), report | machine time 3–5 d |
| V7 | Real-data validation (§9) | 1 d + shadow period |

## 13. Observations about bOt made while planning

These affect the parity definitions; none is changed by this plan.

- Directory history arrays: `add_tree` pushes `-archive` for every archive in which a
  directory exists, and `consolidate_dirs` lets negative entries win, so directory
  arrays appear to never contain positive entries. The UI therefore shows every
  archive as its own group for directories. To be confirmed by the differential test.
- `C`/`S` depend on the build mode (`-i` takes the maximum after each archive, `-m`
  only once at the end).
- Symlink targets longer than ≈ 450 bytes do not fit the 512-byte read window
  (`read_tree`/`read_snapshot` throw "string not completely in cache").
- `read_archives` requires the whole archive table in the 1 MiB buffer, limiting a
  tree to ≈ 3 900 archives.
- Possible bOt improvements if SQLite is rejected: run-length encode history arrays
  (O(versions) instead of O(archives)), and append-only writing of changed subtrees
  with periodic compaction instead of a full rewrite per archive.

## 14. Open questions

1. Where do the indexes live at the site (SSD or HDD)? Decides whether stage 8 runs.
2. Are historical sizes/mtimes per version wanted in the UI? If yes, `sq2f` is
   measured too (extra space, enables re-merging split versions).
3. Are the thresholds in §11 acceptable, especially the 1.25 × space limit?
4. Which machine runs stage 6–8, and can it run as root (page cache, cgroups)?
5. Number of archives in production (≈ 80 today) and expected growth with pruning —
   the break-even point between the formats depends on it.

---

## Implementation notes

### V1 notes

- **Interfaces** (`index/types.ts`) follow §4.2 with these changes: builders take a `ListingSource`
  (`file` | `borg` | `entries`) instead of a bare iterable, so the bOt builder hands files and archive names
  to tree.js unchanged (entries are written to a temporary `NAME.json` first); `IndexBuilder.archives ()` was
  added for `sync`; readers expose `revision ()` (as trees.ts `indexRevision`) and accept
  `{ revision }` to fail with `IndexRevisionError` instead of answering for another archive table;
  `history (path)` addresses directories with a trailing `/` (`a/b/`), files and links without, `''` = root.
  The cursor is an opaque string: decimal array position (bOt), base64url of the last name (SQLite).
- `ListingEntry.type` has a fourth value `other` for devices, fifos and sockets: tree.js looks up (and thereby
  creates and marks present) their parent directories before it skips them; the builders do the same.
- **tree.js adapter**: `read_tree` streams `.json.gz`/`.json.zst` through `node:zlib` (errors reach readline via
  `stream.pipeline`); the two `+`/`-` parameter regexes accept the suffixes. The `/REGEX` archive-name regex is
  unchanged on purpose (Borg archive names ending in `.json.gz` stay rejected as before). Byte identity of the
  written trees for the three encodings is tested (`test/index-listing.test.js`).
- **CLI** (`index-cli.ts`): command table `commands`; exit 0 = success, 1 = `compare` found differences,
  2 = error. `build` uses `tree.js -c -m` for bot unless `--incremental`; `build --from-changes` uses
  `NAME.changes.json*` of the same directory for every archive after the first. `select` is left to V4.
  tree.js runs inside `index/run-metered.ts`, which writes the child's `process.resourceUsage ()` and
  `/proc/self/io` at exit; `--metrics` reports self + child (`readBytes`/`writeBytes` are `read_bytes`/
  `write_bytes`; `self` also lists `rchar`/`wchar` as `readChars`/`writeChars`, since `read_bytes` is 0 when cached).

### V2 notes

Findings about bOt semantics (confirming or correcting §3 and §13; each is covered by
`test/index-scenarios.test.js` or the fuzz tests):

- **Directory arrays are all negative — except the root's.** `add_tree` pushes `-N` for every present
  archive, and a directory always contains the archives of its children. The root is never added through
  `add_tree`: `consolidate_dirs` gives it the negative-wins union of its children at each add, and its own
  array then keeps those signs (and follows `remove_archive`). So the root has positive entries for archives
  where no top-level entry started a version (no top-level directory, no new or changed top-level file), and
  after a removal it can differ from its children's union until the next add, which ORs in the top-level
  starts the removal moved. SQLite stores the root's starts explicitly (kind 3) plus `meta.root_pending`.
- **Entries never leave the union.** `remove_archive` keeps entries with an empty `a` (files first lists them
  with `a: []`), and `C` keeps counting them. Hence `C` = number of union entries below a directory.
- **`C`/`S`**: tree.js -i re-evaluates `max` for every directory at every add. Equivalent incremental rule:
  keep the current sums (`cur_count`, `cur_size`); after an add only directories whose sums changed need the
  maximum (sums never exceed `C`/`S` otherwise, and a removal can only lower `cur_size` by clearing `s`).
- **Clearing `s/t/l`** (§3) confirmed. Consequence for change lists: if the removed archive was the latest,
  the entry stays present without metadata, and tree.js starts a new version at its next occurrence, which a
  change list (diff against the new latest archive) does not report. `addArchiveFromChanges` then fails with
  `ChangeListIncompleteError` (tracked in `meta.unknown_metadata`); callers use the full listing for that
  archive (`build --from-changes` and the tests do). Production could instead add those paths to the
  filtered `borg list` of the change source.
- **Removing the latest archive** must reopen runs that ended at the new latest archive, otherwise a change
  list against it misses entries that vanished only in the removed archive.
- **Listing anomalies**: a repeated record keeps the history of the first and the metadata of the second
  (reproduced). A directory revisited after the listing left it is an error in tree.js in most but not all
  cases (its writes are lazy); the SQLite builders report and skip every revisit. Borg never lists that way.
- **Not reproduced, documented bOt bugs**: files named like `Object.prototype` members (`constructor`,
  `toString`, `__proto__`, …) are dropped by tree.js ("missing .o in entry"); mtimes before 1970 are written
  as unsigned varints and read back as 0 (so such a file starts a new version in every archive); a missing
  `isomtime` gives `t: null` in bOt and no `t` in SQLite. The fuzz tests avoid these inputs.
- §13 "symlink targets > ≈450 bytes": no longer true, `read_string_avail` reads long targets (tested).
- JavaScript object key order (integer-like names first) is part of the files-first JSON; the SQLite reader
  sorts children with JavaScript string order and builds the object the same way. Backup-first pages are
  ordered by SQLite's binary (UTF-8) order, which differs from UTF-16 order only for astral characters.

Schema and algorithm deviations from §4.3/§4.5:

- Both schemas add `cur_count`/`cur_size` to directories. Kind 3 = directory with explicit version starts
  (root, and converted directories that have positive entries); other directories store no starts.
- V1 adds `presence_by_first` and `presence_by_last` (removal moves run bounds and reopens runs). V2's
  `changed` lists, per ordinal, the parents of children with a run start, run end (recorded under the end
  ordinal when the run is closed) or version start there, plus bounds and starts a removal moved.
- Archive names are unique among live archives only (re-adding a removed name works).
- Invariants: run bounds are live ordinals; an entry has an open run exactly when it is in the latest
  archive; removal moves bounds to the nearest live ordinal inside the run and drops empty runs.
- `hist` encoding: `uvarint header = runCount*4 + mode` (0 implicit starts, 1 explicit list, 2 single start
  at the first run's start), per run `first - previousEnd`, `0 | last - first + 1` (0 = open), explicit starts
  as count + deltas. 3 bytes for a file that never changed (ordinals < 128).
- Removal cost: V1 O(changes · log n) through the indexes; V2 the sum of the widths of the directories in
  `changed` (a wide directory with one change is scanned completely).
- `--bulk` (journal and synchronous off) gives up crash safety; the file is switched to WAL at close.


### V3 notes (mock generator)

The generator is `bench/mockgen.ts` and the `bench/mock-*.ts` modules next to it. How to use it,
the file formats and the measured numbers are in `bench/README.md`. Deviations from §6 and
decisions the plan left open:

- **Line format**: compact JSON with `type, mode, path, size, isomtime, linktarget`, as in §6.5.
  Borg 1.2 adds more fields and `", "` separators, and it escapes non-ASCII characters as `\uXXXX`.
  The mock writes UTF-8 directly, and `JSON.parse` gives the same values. Mtimes are whole seconds.
  Directory mtimes and all modes never change, so directories are never "modified". A symlink's
  `size` is its target length (as in Borg 1.2). No `"."` line is written.
- **Listing sizes** are 190–230 bytes per line, so S4 is ≈ 10.6 GB per archive instead of the
  estimated 7 GB (§6.5). Maildir names are 54 bytes, and every line carries about 110 bytes of
  fixed fields. zstd (level 1) shrinks them 4.7–7.3×.
- **§6.3 vs §6.4 shares**: the classes cover 67 % of the budget with modify/touch events (split
  70 : 5). The remaining 33 % goes to the structural operations in the §6.3 ratio
  12 : 6 : 1 : 1 : 3 : 2, with fractional credits carried over between archives. Scheduled
  once/few events are drawn in proportion to `changedFiles_k`, so class events follow each
  archive's budget.
- **Class files are capped at 25 % of the files.** S1 has 100 000 files but ≈ 375 000 change events,
  so its class shares shrink and structural operations fill the rest. Class files come from
  "active" directories covering twice their number. Structural operations never delete or move
  class files, so each one changes exactly as its class says (checked by the tests).
- **Paths never change owner**: deleted subtrees and renamed directories keep their old names
  reserved (tombstones). A path is therefore always the same entry, and the truth per path is
  exact. Re-creation brings back the same entry under its old name. Renames and moves keep the
  depth and name length, so paths never grow.
- **Path limits**: 4095-byte paths are possible only in S3. In S2 (15 levels × 255 bytes) the
  longest path is ≈ 3.6 KB; in S1 and S4 (depth 6) it is ≈ 1.5 KB. A protected "long-path probe"
  in every space reaches the longest path its depth allows and has 255-byte names and 1- and
  4095-byte link targets. Ordinary names are capped so that directory paths stay ≤ 3839 bytes.
- **Odd names** in S3 (0.05 %: trailing space, line break, tab, quote, backslash) exercise JSON
  escaping and the restore patterns. The materialize profile (S2) has none.
- **Truth semantics follow `tree.js`.** Links have only a target (no size or mtime), and a new
  version starts when it changes. Directory `versions` are presence-run starts; bOt marks every
  directory archive negative (§13). The truth has a header line with the archive names, and each
  record has `id` and `class`. The sample size is `max(100, 10 000 × scale)`.
- **Archive 1 has no change list**; a change-list build starts from listing 1. Change lists put
  deletes first (a directory stands for its subtree), then adds/modifies; both parts are sorted by
  path.
- **`--change-scale`** (default `--scale`) lets smoke tests raise the change counts at tiny scales.
  At small scales the subtree and rename size ranges have minimums (3–18 and 5–40 entries).
- **Child order**: initial order is a per-directory random permutation. New and moved entries are
  inserted at pseudo-random positions, and existing entries keep their relative order.
- **Throughput**: one JavaScript thread encodes 0.8–1.2 M lines/s (S2 once reached 1.5 M), below
  the 1.5 M target (§6.8). S4 at full scale therefore takes ≈ 50 s per archive instead of ≤ 35 s.
  About 40 % of the time goes to regenerating names from seeds, which the 25-bytes-per-entry
  budget requires, and about 30 % to copying bytes into lines. With zstd (level 1, on the thread
  pool) a run reaches ≈ 0.5–1.0 M lines/s. Parallel encoding of disjoint subtrees in workers would be
  the next step. It is not needed for correctness, because index steps read finished files (§6.8).
- **State**: 24–25 bytes per entry in typed arrays (measured), CSR child lists merged once per
  archive. RSS is ≈ 42 bytes per entry (S4 ≈ 2.1 GB at full scale instead of 1.3 GB), counting
  the per-archive copy of the child list and the headroom for new entries. Checkpoints are
  directories with one file per array and are about as large as the state (S4 ≈ 1.2 GB).
- **Materialize (§6.9)**: S2 profile with sizes ≤ 4 KiB, no probe chain, files written with
  mode, size and `utimes`. The test uses 4 archives at scale 0.0002 (≈ 1 000 files, < 5 s) instead
  of 20 at 0.001. `tree.js -m` built from `borg list` and from the generated listings prints the
  same tree.
- **`.json.gz`/`.json.zst`** listings are read by `tree.js` through the input adapter of §4.4 (phase V1);
  the generator tests still feed `tree.js` plain `.json`.

### V4 notes (select-sim, harness, report)

The tools are `bench/select-sim*.ts`, `bench/run*.ts`, `bench/report*.ts` and the `select` command of
`index-cli.ts`; usage is in `bench/README.md`. Deviations from §5, §7, §8 and §11, and decisions the
plan left open:

- **UI logic is not ported.** select-sim and `index-cli select` load the compiled restore-page
  modules `public/app/selection.js` and `versions.js` at run time (`createRoot`, `addChildren`,
  `select`, `summarize`, `fromOptions`, `selectedPaths`). The plan's `find_available_archives` /
  `merge_ar` / `arToSelect` are now `summarize` / `mergeArchives` / `fromOptions`. Counts follow
  `summarize`: each partly selected directory on the way to the selection counts 1. A step's
  `sizeKnown` is computed for the oldest "From" option (with no option chosen it is always true).
- **W4**: a backup-first page does not say how many children a directory has. The rule "all pages
  up to 5 000 children, else 3 pages" therefore uses the directory's `C` from its parent's page, an
  upper bound on its children. A complete directory also loads its files-first listing
  (`decorate`), because the current restore page does that in one-backup mode.
- **W5** takes the five directories with most children from an SQLite index (`GROUP BY parent`).
  Without one it runs a best-first search by `C`. The harness passes the same list to every pass.
- **W6**: "exact count/size at the chosen archive" walks backup-first pages of the first SQLite
  reader (≤ 20 000 entries). The count is exact. The size is the sum of the *latest* sizes, because
  no format keeps per-version sizes (`sq2f` is not built). The chosen archive is the newest one that
  contains the selection. The restore patterns are checked against the truth with a matcher for
  Borg 1.2's `pf:`/`pp:`/`re:` semantics; it translates Python `\UXXXXXXXX` escapes and Python's `$`.
- **W2** relaxes "deleted ≥ 20 backups ago" when there are fewer archives (largest gap ≤ a third of
  them, then any deleted file). Without truth it uses a random walk; each step records how the file
  was found (`pick`).
- **Parity** compares the JSON of every response and of every derived selection (archives, options,
  estimates) between the first reader and each other reader. Pages are compared as sets after the
  directory has been paged to the end; the part a workflow did not page is fetched untimed.
- **Truth after removals**: positional numbers are mapped by archive name. A version start in a
  removed archive moves to the next remaining archive of that version (bOt's rule). Latest metadata
  is only checked when the path's last archive is still there, because bOt clears it otherwise. A
  truth file written after a later archive is accepted; paths that first appear after the index's
  newest archive are skipped.
- **Cold runs**: `/proc/sys/vm/drop_caches` is read-only in this container (root in a namespace).
  select-sim then drops each index file from the page cache with `dd if=FILE iflag=nocache count=0`
  (POSIX_FADV_DONTNEED, no root needed; checked with `fincore`) and reopens the readers. The summary
  records the method.
- **Event-loop blocking** is measured two ways. Each call records how long it held the event loop
  before yielding (`sync`; for the synchronous SQLite reader that is the whole call). Each workflow
  also records `monitorEventLoopDelay`, which includes the tool's own parity and truth work.
- **Harness**: the generator runs in the harness process (`runGenerator` hook), so it never runs
  while a step is measured. Every measured step is a separate process. GNU time is not installed
  here, so CPU, RSS and I/O come from the CLI's `--metrics` (`process.resourceUsage`,
  `/proc/self/io`, tree.js through `run-metered`). Each format has its own directory with `TMPDIR`
  pointing into it, so the peak-disk sampling (every 200 ms, not every second) also sees SQLite
  temporary files and bOt's `.new` copy. A "parse only" process per archive separates parsing from
  index work. The generator produces one more archive than stage 4 needs (A + 11); stages 5 and 7
  add it to copies of the indexes.
- **Stage 4 pruning** applies Borg 1.2.4's `prune_split` (`bench/run-retention.ts`), including
  "keep the oldest archive if a rule keeps fewer than asked", in UTC. With 40 daily archives the
  first day removes 22 of them, later days one each. bOt removes one archive per `tree.js -i` run
  (a full rewrite each), which is what `tree.js -a` does as well.
- **Stage 5** needs `systemd-run`; this container has neither systemd nor a writable cgroup tree, so
  it is recorded as skipped.
- **Stage 6** starts `dist/server.js` with a configuration generated through `ManagementStore`
  (external source, destination = space, `indexFile` = the bOt index, browse user with a random
  password passed only in the environment). The reduced runs of V4 served bOt only. Since V5, the
  SQLite formats run too, each in shadow mode with `servedIndex: sqlite` (bOt and SQLite file
  hard-linked into the server's directory); a server that falls back to bOt fails the step.
- **Stage 7** kills the CLI's whole process group, because the bOt CLI runs tree.js as a child
  process that a plain `kill -9` of the CLI would leave running. After the kill it opens the file
  read-only in a fresh process, as a reader would. If that fails, a read-write open recovers the
  file (SQLite), and the test continues with `quick_check`, `compare` and W1 parity against the copy
  from before.
- **Bug found and fixed (phase V1/V2 code)**: `applyOptions` (`index/sqlite-schema.ts`) spread the
  options over the defaults, so `undefined` values replaced them. The CLI passes every flag, given or
  not, so every SQLite index built by `index-cli` had a rollback journal, 4 KiB pages and the default
  cache instead of WAL, 8 KiB and 256 MiB. The tests that open builders directly were not affected.
  Size and speed figures taken with the CLI before this fix are therefore for that configuration.
- **Finding (crash safety and readers)**: in rollback-journal mode, a file left with a hot journal by
  `kill -9` cannot be opened read-only (`SQLITE_READONLY_ROLLBACK`, 776) until a read-write
  connection rolls it back. The server's reader opens read-only, so it would fail after a builder
  crash. In WAL mode (the default, now actually used), a fresh read-only connection opens a killed
  file and sees the state before the add, also with several MB of uncommitted frames in the WAL.
  Keep WAL for production indexes.
- **Event-loop delay needs a yield between requests.** The SQLite reader answers with settled
  promises, so a whole workflow ran as one macrotask: no timer fired, and `monitorEventLoopDelay`
  reported 0. select-sim now yields (`setImmediate`) after every reader call, as a server does
  between requests. The first reduced run measured S1 before this fix (its cold event-loop delay is
  "not measured" in the report). From S2 on, the fixed `select-sim.js` was swapped into the run's
  copy of the build (commit 5beb9be).
- **W6 blocks the event loop.** The exact-count walk (up to 20 000 entries of backup-first pages,
  synchronously in SQLite) took up to 118–379 ms per space (S2–S4, cold, all SQLite formats), all of
  it on the event loop. An exact count in the server must run in a worker thread, as §4.6 already
  proposes. The report leaves W6 out of the event-loop delay because its untimed selection rebuild
  does not yield either.
- **Crash window.** At these scales an add's dirty pages fit in SQLite's 256 MiB cache until the
  commit, so every kill of stage 7 hit before the first WAL frame (`-wal` 0 bytes). A manual test
  (S3 at scale 0.01, first add, `--cache-kib 1024`, killed with 2.9 and 7.6 MB of uncommitted WAL
  frames) showed a fresh read-only open and the state before the add. The full run exercises this
  path naturally (transactions larger than the cache). A stage-7 variant with a small cache would
  cover it at small scale too; it is not implemented.

### V5 notes (server integration)

§4.7 adapted to configuration version 2 (legacy `server.json` trees no longer exist; their
external sources are ordinary destinations). Operator documentation:
`docs/backup-management.md#sqlite-restore-index-shadow-mode`.

- **Configuration**: destination fields `indexFormats` (`["bot"]` or `["bot", "sqlite"]`, any
  order, `bot` required) and `servedIndex` (`"bot"` | `"sqlite"`), both **optional**: absent means
  the default, so existing documents, API responses and plans stay byte for byte as they were and
  nothing needs migrating. `servedIndex: "sqlite"` without `sqlite` in `indexFormats` is rejected
  by `managementSchema` (400 from the API). Changes are source saves: new source revision and the
  usual `source.save` audit entry. The destination form shows a read-only hint and keeps the fields.
- **Files**: `ID-data-tree.sqlite` next to `treeFile` (`sqliteFile` in `backup-index.ts`), schema
  v2, bound by its own sidecar `ID-data-tree.sqlite.repository.json` (same format as bOt's).
- **Reader switch** (`trees.ts`): one `TreeIndex` per destination with a `BotReader` (the old
  `TreeEntry`, still serialized with `withTree` on it, reloaded by the unchanged file watcher;
  `max_cache_entries` is read per call as before, `BotReader` now accepts a function) and, when
  configured and bound, a `SqliteReader`. `served` is the configured reader, or bOt while the SQLite
  index is not open (logged). SQLite needs no watcher: commits show through `data_version`; a
  rebuilt file (new inode) is reopened by `RestoreTrees.sync`, which the index stage calls.
  `indexRevision` moved to `index/revision.ts` (re-exported by `trees.ts`), so that the readers do
  not import the server's modules (that would have been an import cycle).
- **API**: the cursor is a string `[A-Za-z0-9_-]{1,512}`; absent or `0` is every reader's first
  page. bOt cursors stay decimal positions (now at most 15 digits instead of `MAX_SAFE_INTEGER`;
  larger positions cannot exist in bOt), SQLite cursors get an `s` prefix at the API layer, so a
  cursor of one reader is a 400 at the other instead of a wrong page. `next` is a JSON string for
  both (old clients pass it through `String()` anyway). The revision header of bOt is unchanged;
  SQLite's is `sha256("sqlite:" + revision)`, so switching the served reader is a 409 for clients
  that send `revision` (the web client always does). The reader's own revision is passed to
  every call, so an archive table that changes between the check and the read is a 409 as well.
  `?index=bot|sqlite` works on `/api/archives` and `/api/data` (403 for non-administrators, 404
  when that reader is not open); the archive list still ignores other parameters. The web client
  sends `0` for the first page (unchanged URLs) and echoes `next` as an opaque string.
- **Timing**: the one log line per browse request moved to the end of the request and carries
  the reader and the duration (`* api/data DEST PATH sqlite 0.8 ms`). `/metrics` (token and
  administrators) has `borg_webgui_browse_requests_total`, `…_seconds_total` (counters, a new
  type in the exposition) and `…_max_seconds` per `index` and `view` (`files`, `backup`).
- **Shadow mode in the index stage**: bOt runs exactly as before, only wrapped in
  `index/run-metered.js` (shadow mode only) for its `write_bytes`. The SQLite index is then
  updated by `index-cli.js` child processes (no event-loop blocking in the server, separate
  `/proc` counters): **incrementally** (`sync`, shared repository lock, waiting in
  `RepositoryLocks` like bOt but without the retry loop for outside locks) only if its archive
  table equaled bOt's *before* tree.js ran — then both apply the same removals and additions in
  the same order and stay equal, including `C`/`S`, which depend on the order of operations;
  **otherwise** (missing, foreign, unreadable, or out of step after any failure) it is rebuilt by
  `convert` from the fresh bOt file into a temporary file in the same directory, which replaces
  the old file after its sidecar was removed and its `-wal`/`-shm` were deleted. Deviation from
  the brief: no `sync` after `convert`, because the conversion already holds bOt's archive set and
  a sync could only make it differ from bOt (an archive created in between); the next run syncs.
- **Warnings**: an SQLite failure (including a missed lock deadline or a cancellation during
  its stage) is logged (`Warning: the SQLite restore index (shadow mode) was not updated: …`)
  and ends the `index-sqlite` stage with exit code 1 (shown as a warning stage); the run keeps
  bOt's exit code, state and message, so health, notifications and metrics are unaffected. The
  SQLite stage counts towards the run's timeout, but a timeout during it only stops that stage
  (the engine reports `optional ()` once bOt is current), so the run keeps bOt's result. A
  first conversion that does not fit into the rest of the time limit starts over in every run; raise
  the destination's `timeoutMinutes` for it.
- **Run statistics**: `details.index.{bot,sqlite}` of the job (shadow mode only):
  `ms` (wall time of the index processes, measured by the engine, without waiting for locks),
  `writeBytes` (`write_bytes` of the index process: tree.js, or index-cli including SQLite's WAL
  and checkpoint writes; children such as `borg list` are not counted), `fileSize` (SQLite with
  its WAL), for SQLite `converted` or `added`/`removed`, and `error`.
- **Measured** (this machine, XFS on NVMe, warm cache; `scratchpad` script, not a test): one
  directory with 200 000 maildir-like files in 3 archives (the third holds only 10 of them):

  | Request | bOt | SQLite (inline) |
  | --- | --- | --- |
  | files first, the 200 000-entry directory | 1575 ms | 1236 ms |
  | files first, its parent (root) | 769 ms | < 0.1 ms |
  | backup-first page 1 (200 children) | 7.1 ms | 0.8 ms |
  | all 1000 pages of one archive | 5.7 s | 0.86 s |
  | backup-first page 1, archive with 10 of 200 000 present | 3.6 ms | 441 ms |

  bOt reads are asynchronous (other requests proceed, those of the same tree wait); SQLite
  blocks the event loop for the whole call. Ordinary directories take well under a
  millisecond, but wide directories block for 0.4–1.2 s. **No worker thread yet**: before
  serving SQLite for maildir-like trees, move `filesFirst` of directories above a size threshold
  and sparse backup-first pages (the §4.6 weak spot) to a worker, or add the per-directory
  presence table of §4.6. Index stage on the same listings (half the files change per archive,
  archive 3 drops 99.995 %): first run bOt build 4.3 s / 33.6 MB written vs. SQLite convert
  2.7 s / 15.4 MB; adding archive 3: bOt 2.6 s / 16.9 MB vs. SQLite sync 7.2 s / 49.4 MB;
  removing archive 1: bOt 2.9 s / 16.7 MB vs. SQLite 7.2 s / 49.4 MB; files 16.9 MB (bOt) and
  15.3 MB (SQLite). These change sets are extreme; realistic ones are the subject of V6/V7.

### Results on the development machine

Full tables: `docs/sqlite-index-results-2026-12-07-reduced.md`. Runs on 2026-12-07: stage 1 (smoke)
and two reduced profiles. The first is S1 0.1, S2 0.02, S3 0.01, S4 0.005 (10 k–251 k entries per
archive), with 40 archives plus 10 appended days with pruning, in 1 h 15 min. The second has twice
those scales, in 2 h 9 min. Both cover stages 0 and 2–7 (stage 5 not available here; stage 6 bOt
only). **Reduced profiles do not decide the question (§10–11)**; they show the following tendencies:

- Correctness: every check equal. The checks were exhaustive `compare` in the smoke stage,
  `compare` of every directory after pruning, and select-sim parity and truth on all workflows.
  There were 0 differences and 0 truth mismatches, and the sq2d listing fallback was never needed.
- sq2 is 0.54–0.75 × bOt in size at 40 archives and does not grow with archives. sq1 is
  1.21–1.63 × (fails 1.25 × in S1 and S4).
- Append with daily pruning (S2–S4): sq2 ≤ 0.12 × bOt's time and ≤ 0.10 × its bytes, sq2d ≤ 0.04 × time.
  bOt pays a full rewrite for every add and every removal (S4 ×1: 9 s per add, 5 s per removal, 60 MB).
- Fetch: sq2/sq2d files-first p95 2–7 ms warm or cold, against up to 190 ms for bOt in directories
  with many children. W5 pages are 0.05–0.13 × bOt. sq1 stays within the criteria but is 10× slower
  than sq2 when cold.
- The synchronous reader blocks the event loop for at most 5–30 ms per request (sq2). The W6 exact
  count blocks for up to 0.4 s and needs a worker thread.
- Crash safety: 32 kills, all unchanged and recoverable (the kills hit before any WAL frame; see the
  V4 notes). Memory limits: not tested (no systemd/cgroups in this container).
- Open for the full run: memory limits, indexes larger than RAM (cold reads against real disks),
  the SQLite server path (phase V5), crashes during WAL writes, and whether costs stay linear (×1 → ×2:
  1.75–2.0× for 2× entries).
