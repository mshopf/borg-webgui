# Benchmark tools

Tools for `VALIDATE_SQLITE_FOR_INDEX.md`. They are compiled with the server (`npm run build`) to
`dist/bench/`. None of them is used by the server.

## Mock data generator (`mockgen`, plan §6)

`mockgen` writes what the index builders consume, Borg listings and change lists, for four synthetic
backup sets ("spaces") of up to 100 archives each. It does not create files and does not run Borg.
It also writes ground truth for a sample of paths. Everything is deterministic for a given `--seed`.

### Commands

```text
node dist/bench/mockgen.js --space S1|S2|S3|S4 --out DIR [options]   generate archives 1…N
node dist/bench/mockgen.js --space S3 --describe [--scale F --archives N --seed S]
node dist/bench/mockgen.js --space S3 --throughput [--scale F --archives N --compress zst]
node dist/bench/mockgen.js --space S2 --scale 0.001 --archives 20 --materialize DIR [--out DIR2 --keep 1]
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--space` | (required) | `S1` research, `S2` projects, `S3` home, `S4` mail |
| `--archives N` | 100 (3 for `--throughput`) | number of archives |
| `--seed S` | 1 | all random choices derive from `(seed, space, archive)` |
| `--scale F` | 1 | multiplies files, directories, bytes and change counts (`0.001` for smoke runs) |
| `--change-scale F` | `--scale` | multiplies change counts only; small test runs use a larger value so that every operation occurs |
| `--out DIR` | | listings `DIR/S3-2026-01-01-030000.json`, one per archive |
| `--compress none\|gz\|zst` | `none` | `.json`, `.json.gz` or `.json.zst` (gzip level 1, zstd level 1) |
| `--changes` | off | also `DIR/NAME.changes.json[.gz\|.zst]` for archives 2…N |
| `--truth FILE` | | ground truth for sampled paths, rewritten after every archive |
| `--truth-sample N` | `max(100, 10 000 × scale)` | sample size |
| `--checkpoint DIR` | | state after each archive; a later run with the same options resumes |
| `--checkpoint-every N` | 1 | checkpoint only every N archives (and after the last) |
| `--keep N` | | before producing an archive, wait until fewer than N listings of the space are in `--out` |
| `--materialize DIR` | | keep `DIR/projects` equal to the current archive (S2 profile, sizes ≤ 4 KiB) |
| `--quiet` | | no progress lines (JSON on stderr, one per archive) |

Archive k is named `SPACE-YYYY-MM-DD-030000`, daily from 2026-01-01 (k = 1). The timestamp
part is what `tree.js` and the index use as archive name. `tree.js` reads the `.json` files
directly (`tree.js -c -i FILE-data-tree.bin +DIR/S3-2026-01-01-030000.json`). It reads `.gz`
and `.zst` once its input adapter (plan §4.4) is in place.

A harness usually runs the generator in the background with `--keep 1` (or 2). For each archive it
waits for the listing to appear, feeds it to every format, and then deletes the listing (and its
change list). Every file is written under a hidden temporary name (`.NAME.tmp`) and renamed when
complete. The change list is renamed before the listing, so it is already there when the listing
appears. Only listing files count for `--keep`; change lists do not.

In-process use (tests, harness): `runGenerator (options, { afterArchive (report, state) {…} })`
from `dist/bench/mockgen.js`. The hook runs after archive k is complete; a rejected hook stops the run.

### Spaces (full scale, `--describe` prints the scaled values)

| Space | Files | Dirs | Bytes | Depth | Names | Special |
| --- | --- | --- | --- | --- | --- | --- |
| S1 research | 100 000 | 2 000 | 10 TB | ≤ 6 | structured, 20–120 B (dates, run ids, extensions) | very large files (log-normal σ 2.0) |
| S2 projects | 5 000 000 | 300 000 | 6 TB | ≤ 15 | mixed case words, 4–80 B, inner spaces | paths up to ≈ 3.6 KB |
| S3 home | 20 000 000 | 1 500 000 | 4 TB | ≤ 30 | 1–255 B, UTF-8 (umlauts, CJK, Hangul, emoji), dotfiles, hashes | paths of exactly 4095 bytes; 0.05 % odd names (trailing space, `\n`, `\t`, `"`, `\`) |
| S4 mail | 50 000 000 | 200 000 | 2 TB | ≤ 6 | maildir `time.MusecPpidQn.host:2,FS`, 40–70 B | files only in leaf directories; directories with 80 000–200 000 entries |

Every space has empty directories, symlinks with 1- to 4095-byte targets, and names at the 255-byte
limit. A "long-path probe" (a chain of directories with long names) reaches the longest path the
depth limit allows. Depth is the number of path components including the file name. File sizes
are log-normal, scaled so that they sum to the space's total. 0.5–5 % of files are empty. Initial
mtimes are spread over the ten years before the first archive, skewed towards recent ones.

### Change model (plan §6.3, §6.4)

For archives k = 2…N, `changedFiles_k ∈ [100, 20 000]` and `changedBytes_k ∈ [100 MB, 10 GB]`
are drawn log-uniformly and multiplied by the change scale and the scale. The budget is
B = Σ changedFiles_k (≈ 375 000 at full scale). Class sizes follow from B, and `--describe`
prints them:

| Class | Files | Changes |
| --- | --- | --- |
| always | 2 % of B / (N−1), 20–100 at full scale | every archive |
| often | 5 % of B / (0.2 × (N−1)) | each archive with a per-file probability of 0.1–0.3 |
| few | 20 % of B / 3.5 | 2–5 distinct archives, scheduled at the start |
| once | 40 % of B | one archive, scheduled at the start |
| never | all others | none |

Scheduled archives are drawn in proportion to `changedFiles_k`, so large change sets get more
class events. A class event is a modify (new size and mtime, 70 of 75) or a touch (mtime only, 5 of
75). A modified symlink gets a new target. The rest of `changedFiles_k` goes to structural
operations, shared 12 : 6 : 1 : 1 : 3 : 2:

- add a file;
- delete a file;
- re-create a deleted file with the same metadata (a presence gap without a new version);
- re-create a deleted file with new metadata;
- add or delete a directory subtree (10–2 000 files);
- rename or move a directory subtree (100–5 000 files), at most every 10th archive.

New and changed files get mtimes between the previous and the current archive. Their sizes are
scaled so that the sum matches `changedBytes_k`.

Class files are never deleted or moved, so each one changes exactly as often as its class says.
They come from "active" directories that cover twice the class files, so most subtrees are free
of class files and can be deleted or renamed. Class files are capped at 25 % of the files. Only
S1 reaches the cap, because its 100 000 files are fewer than its 375 000 change events. There
the class shares shrink and structural operations take the rest.

A renamed or deleted directory keeps its old name reserved (a tombstone). No later entry ever takes
over a path that belonged to another entry. A deleted file comes back under its old name only
by re-creation. Directory mtimes and all modes stay constant, so directories never appear as
modified.

### Listing format

One JSON line per entry: a directory, then its contents depth first. Children keep a stable
pseudo-random (scandir-like) order between archives. New entries are inserted at pseudo-random
positions. The archive root (`research`, `projects`, `home`, `mail`) is the first line. No `"."`
line is written. (`tree.js` skips one; Borg writes it only for `borg create … .`.)

```json
{"type":"-","mode":"-rw-r--r--","path":"home/…/notes.txt","size":12345,"isomtime":"2025-03-01T12:34:56.000000","linktarget":""}
{"type":"l","mode":"lrwxrwxrwx","path":"home/…/current","size":17,"isomtime":"2025-03-01T12:34:56.000000","linktarget":"../lib/current-x"}
{"type":"d","mode":"drwxr-xr-x","path":"home/…/src","size":0,"isomtime":"2019-07-10T08:00:00.000000","linktarget":""}
```

These are the fields `tree.js` reads, plus `mode`. Borg 1.2 prints more fields and `", "`
separators, and it escapes non-ASCII characters as `\uXXXX`. The generator writes UTF-8 directly,
and `JSON.parse` returns the same strings. Mtimes are whole seconds. A symlink's size is its target
length (as in Borg 1.2), and directories have size 0.

### Change list (`NAME.changes.json`, archives 2…N)

The list describes archive k relative to archive k−1. Applying it to listing k−1 gives listing k
(as a set of entries with metadata); the tests check this for every archive.

```json
{"op":"delete","path":"projects/Old/Archive","type":"d"}
{"op":"add","path":"projects/New","type":"d","mode":"drwxr-xr-x","size":0,"isomtime":"…","linktarget":""}
{"op":"modify","path":"projects/Plan.docx","type":"-","mode":"-rw-r--r--","size":4711,"isomtime":"…","linktarget":""}
```

- All deletes come first, then adds and modifies. Both parts are sorted by path (JavaScript string
  order), so a directory always comes before its contents.
- `delete` carries only `op`, `path` and `type`. A deleted directory is a single record, and its
  whole subtree goes with it. A renamed directory is a delete of the old path plus adds for the new
  path and every entry below it.
- `add` and `modify` carry the complete listing fields. An added subtree lists the directory and
  every entry in it. `modify` is used only for files and links whose size, mtime or target changed.
- Archive 1 has no change list. A change-list builder (`sq2d`) starts from listing 1.

### Truth file (`--truth FILE`)

The first line is a header; then one line per sampled path, sorted by path:

```json
{"truth":1,"space":"S3","seed":3,"scale":0.001,"changeScale":0.001,"archives":["S3-2026-01-01-030000","…"]}
{"path":"home/…/a.txt","type":"-","id":4711,"class":"few","archives":[1,2,3,7,8],"versions":[1,7],"size":120,"mtime":1767225600000,"link":null}
```

- `archives`: the archives (1-based generation numbers; `archives[k-1]` in the header is the name of
  archive k) in which the path exists. In an index built from all archives in order, these are the
  positional archive numbers. After removals, map the numbers through the names.
- `versions`: the archives in which a new version starts. These are the negative entries of
  `tree.js`'s history arrays. For files, a version starts when size or mtime differs from the path's
  previous occurrence, also after a gap; for links, when the target differs. For directories,
  `versions` lists the first archive of each presence run. `tree.js` marks every archive of a
  directory negative (plan §13), so compare directories by presence only.
- `size`, `mtime` (milliseconds, as `tree.js` stores `t`) and `link` are the latest values, from the
  last archive in which the path exists. `tree.js` keeps size and mtime only for files and only the
  target for links; other values are `null`.
- `id` (generator entry id) and `class` (`never`, `once`, `few`, `often`, `always`) help debugging.
  A renamed directory's entries appear under both paths with the same `id`.

The sample has `max(100, 10 000 × scale)` entries plus later additions. 40 % are uniform, 20 % deep
(depth ≥ the 75th percentile), and 20 % class files. The last 20 % are "favored" never-class files,
which single deletes, re-creations and subtree operations prefer. The long-path probe is included,
and new entries join the sample at the same rate. A path never changes owner (tombstones), so the
truth per path is exact. The tests compare it with the listings and with `tree.js -p`.

### Checkpoints (`--checkpoint DIR`)

After an archive (and after its files are in place), the complete state is written to
`DIR/ckpt-NNNNNN/`. It holds one binary file per typed array (`parent.bin`, `nameSeed.bin`, …,
`children.bin`) and `state.json` (options, schedules, pools, credits, truth sample, truth
records). The directory is written as `.ckpt-NNNNNN.tmp` and renamed. The two newest checkpoints
are kept; directories are 0700. A run with the same options (space, seed, scale, change scale,
archives, size cap, truth sample) resumes after the newest checkpoint; other options are refused.
The resumed run continues byte-identically, which the tests check. Archives up to the checkpoint
count as consumed, so their files are not written again.

### Materialized S2 tree (plan §6.9)

`--materialize DIR` keeps `DIR/projects` equal to the current archive. Archive 1 is created from
the listing; for later archives the change list is applied. Files get their listed size (content
is filler), mode and mtime (`utimes`, `lutimes` for links). The profile caps sizes at 4 KiB. It
has no long-path probe, so absolute paths stay short, and S2 has no odd names (Borg patterns
cannot reproduce trailing whitespace or line breaks everywhere). Directory mtimes are whatever the
file system sets; `tree.js` ignores them. After each archive, run
`borg create REPO::S2-2026-01-0k-030000 projects` in `DIR`. Then delete the listing (`--keep 1`
handshake), or use the `afterArchive` hook. The test does this for 4 archives at scale 0.0002. It
checks that `tree.js -m` builds from `borg list` and from the generated listings print the same
tree (`tree.js -p`).

### Memory, disk and speed

Measured on the development machine (4 cores, Node 24, one thread). Full-scale values are
extrapolated linearly in the number of entries.

| Space | Entries (full) | State (typed arrays) | Listing per archive (uncompressed / zstd) | Encoding speed | Time per archive (none / zst) |
| --- | --- | --- | --- | --- | --- |
| S1 | 0.10 M | 2.5 MB | 22 MB / ≈ 4 MB | 0.4–0.9 M lines/s (short listing, JIT warm-up) | < 1 s |
| S2 | 5.3 M | 130 MB | 1.0 GB / ≈ 0.15 GB | 0.8–1.5 M lines/s | ≈ 4–7 s / ≈ 6–11 s |
| S3 | 21.5 M | 530 MB | 4.9 GB / ≈ 0.7 GB | 0.8–1.2 M lines/s | ≈ 18–27 s / ≈ 35–45 s |
| S4 | 50.2 M | 1.2 GB | 10.6 GB / ≈ 2.3 GB | 0.9–1.1 M lines/s | ≈ 45–55 s / ≈ 70–100 s |

The ranges show the spread between runs on the shared machine. For S4, scale 0.4 (20 M entries)
was measured directly: build 31.7 s, 24.0 bytes per entry in arrays, RSS 856 MiB, step 82–86 ms per
archive, encoding 0.92–1.02 M lines/s (205 MB/s).

- **Memory**: the typed arrays take 24–25 bytes per entry (measured: 24.0 for S4, 24.7 for S1/S3).
  On top of that come the change-list and truth structures (small) and, once per archive, the
  rebuilt child list (+4 bytes per entry while it is merged) and the headroom for new entries.
  Measured RSS is ≈ 42 bytes per entry (S4 at 20 M entries: 856 MiB), so plan ≈ 2.1 GB for S4 at
  full scale.
- **Checkpoints** are about as large as the state (S4 ≈ 1.2 GB each, two kept).
  `--checkpoint-every` reduces the write volume.
- **Listings** are about 190–230 bytes per line, more than the plan's estimate (S4 7 GB). Maildir
  names are 54 bytes, and every line carries about 110 bytes of fixed fields. zstd (level 1) shrinks
  them 4.7× (S4) to 7.3× (S3). With `--keep 1`, at most one listing (plus its change list) is on disk.
- **Speed**: the plan's target of 1.5 M lines/s is not reached by one JavaScript thread.
  - About 40 % of the time goes to regenerating names from their seeds (a PRNG and a pattern per
    name; the names are not stored, to keep the state at 25 bytes per entry).
  - About 30 % goes to copying bytes into the line: prefix, path, size, mtime and the fixed fields.
  - The rest is the depth-first walk and chunk handling.
  - Compression runs on the thread pool and overlaps only partly with encoding. With zstd a
    run reaches ≈ 0.5–1.0 M lines/s, with gzip ≈ 0.3–0.45 M lines/s.
  - Per archive, the state step (change model, CSR merge) costs well under a second at full scale.
    Building the initial tree takes ≈ 1.6 s per million entries (S4 ≈ 80 s).
  - Parallel encoding is the remaining option. Workers would encode disjoint subtrees and the
    writer would concatenate the results in order; the child order makes that deterministic.
  - At the measured speed, the generator is still small next to the index steps (minutes per
    archive and format for S4). The harness reads finished files, so generator speed affects only
    total wall time, not the measurements.

`--throughput` reports these numbers for any space and scale: build time, bytes per entry,
RSS, lines/s, and MB/s. With `--compress`, it also runs an end-to-end pass with compression.

### Tests

`test/mockgen.test.js` runs in about 12 s. It generates all four spaces at small scale (ten
archives) and checks the following:

- determinism, and resume from a checkpoint after a simulated crash;
- that every class file changes exactly as scheduled and nothing else is modified;
- the change-list round trip for every archive;
- the truth against the listings and against `tree.js -p`;
- the depth-first order (also through `tree.js -i`);
- the edge cases of each space;
- the CLI (compression, `--describe`, `--throughput`, `--keep`);
- with Borg 1, the materialized S2 tree.

## Selection test tool (`select-sim`, plan §7)

`select-sim` replays what people do in the restore page and records every step: the latency per
reader, the response size, and the archives the selection involves. The selection logic is the
restore page's own. The compiled modules `public/app/selection.js` and `versions.js` (built by
`npm run build`) are loaded at run time, not ported.

```text
node dist/bench/select-sim.js --index FILE [--format bot|sqlite] [--label L]
      [--other-index FILE [--other-format F] [--other-label L]]...
      [--truth FILE] [--workflow W1,…,W6|all] [--runs 200] [--seed 1] [--cold] [--concurrency 1|4|16]
      [--out steps.jsonl [--append]] [--wide PATH]... [--bot-cache 5000]
      [--loop-until FILE | --duration S] [--pause-ms MS] [--follow]
BENCH_USER=… BENCH_PASSWORD=… node dist/bench/select-sim.js --http URL --backup DESTINATION [--label L] …
```

| Workflow | Steps |
| --- | --- |
| W1 | root listing, then 3–8 levels down (subdirectories chosen by `C`); each level is selected as a whole and summarized |
| W2 | a file deleted ≥ 20 archives ago at depth ≥ 4 from the truth sample (fewer archives: the largest gap available; without truth: a random walk), navigated from the root and selected |
| W3 | at depth 3–6: 1–3 subdirectories and 5–50 files selected, then one child of a selected subdirectory deselected |
| W4 | one backup (latest, middle or oldest, by run); 3–8 levels down by backup-first pages: every page for directories with `C` ≤ 5 000, otherwise 3 pages; a complete directory also loads its files-first listing (`decorate`, as the restore page does) |
| W5 | the five widest directories (from an SQLite index, else a best-first search by `C`): files-first listing, then every page at the newest and the oldest archive containing it |
| W6 | the final selection of W1/W2/W3 run i: restore patterns (`restore-patterns.ts`), checked against the truth with Borg 1.2 pattern semantics, and the exact entry count and latest size at the newest archive (first SQLite reader, backup-first walk, ≤ 20 000 entries) |

Every workflow runs `--runs` times (W5 a tenth of it) with random choices from `(seed, workflow, run)`.

- **Readers.** `--index` drives the navigation. Every `--other-index` gets the same requests in a
  fixed order, and the responses and the selections derived from them are compared (**parity**).
  Backup-first pages are compared as sets once all pages are loaded. A directory the workflow pages
  only partly is paged to the end untimed for this. Labels default to `bot`, `sq1`, `sq2`.
- **Truth** (`--truth`, the generator's file): every listed child that is in the sample is checked.
  The checks cover its history (positional numbers mapped by archive name, version starts moved to
  the next remaining archive after removals) and its latest size, mtime and link when its last
  archive is still there. Listings and complete pages must contain every sampled child.
- **`--cold`**: before each run, the index files are dropped from the page cache and the readers
  are reopened. This uses `echo 3 > /proc/sys/vm/drop_caches` when writable, else
  `dd if=FILE iflag=nocache count=0` per file (POSIX_FADV_DONTNEED; no root needed). The summary
  names the method (`evict`).
- **Event loop**: each in-process call records `sync`, the time until the call first yields. The
  SQLite reader is synchronous, so that is its whole call. select-sim yields to the event loop after
  every reader call, as a server does between requests. `monitorEventLoopDelay` then gives
  p50/p99/max per workflow. It includes the tool's own work (truth and parity checks), and for W6
  the unyielding exact-count walk.
- **Loop mode** (`--loop-until FILE`, `--duration S`, with `--pause-ms` between runs and `--follow`
  to reopen replaced bOt files) is used by the harness during index writes. A run whose archive
  table changed under it ends with `revision changed`.
- **HTTP** (`--http URL --backup ID`): signs in with `POST /api/session` like the web UI (session
  cookie, `X-Requested-With: borg-webgui`). The credentials come from `BENCH_USER`/`BENCH_PASSWORD`
  and are never printed. Every request names the archive table revision, and cursors are echoed as
  received.

Output: one JSON line per step (`--out`): `w, run, step, type` (`ff`, `page`, `decorate`, `select`,
`partial`, `plan`, `exact`), `path, depth, archive, page, children, bytes, ms{label}, sync{label}`,
selection `sel{archives, options, count, size, sizeKnown, from}`, `parity`, `truth[checked,
mismatches]`, `t`. A summary goes to stdout: latency per workflow, reader and step type, event loop,
parity, truth, errors, and the process's RSS and bytes read. Exit code 1 means parity differences
or truth mismatches.

`node dist/index-cli.js select --index FILE --paths-from FILE|- [--archive N]` resolves a list of
paths the same way: one per line, or a JSON array. Directories end with `/`. It prints the archives
the selection can be restored from, the "From" options with names, the estimates, `restorable` for
`--archive`, and the restore patterns.

## Benchmark harness (`run`, plan §8) and report (`report`)

```text
node dist/bench/run.js --profile smoke|reduced|full [--run-id ID] [--results DIR] [--spaces S1,S2]
      [--stages 0,2,3,…] [--archives N|S1=N,…] [--scale F|S1=F,…] [--formats bot,sq1,sq2,sq2d]
      [--runs N] [--cold-runs N] [--after-runs N] [--crash-runs N] [--server-runs N]
      [--append-days N] [--clients 1,4,16] [--seed S]
node dist/bench/report.js results/ID [--out FILE] [--title TEXT]
```

The results go to `results/<run-id>/` (git-ignored). A run with the same id resumes: the generator
continues from its checkpoint, each index is asked which archives it already holds, and finished
stages are listed in `state.json`. Settings that change the generated data (scale, archives, seed,
appended days) cannot change within a run id.

| Stage | What the harness does | Result files |
| --- | --- | --- |
| 0 | machine data (`machine.json`: CPU, memory, disks, RAID, tools, privileges), a 1 GiB disk test (sequential and random 4 KiB reads, cache dropped as for `--cold`), generator throughput per space | `machine.json`, `calibration.jsonl` |
| 1 | smoke: per space 10 archives at scale 0.001 (change scale 0.01) into every format, `compare` (all directories, archives and histories) and select-sim parity + truth; again after removing two archives | `smoke.jsonl`, `fetch-S?-built.jsonl` |
| 2 | archives 1…A: listing k from the generator, a parse-only pass, then `index-cli add` per format (bot = `tree.js -c -i`, sq2d from the change list, falling back to the listing when the builder asks for it), each a separate process with `--metrics`, `/usr/bin/time -v` if installed, and the format's directory sampled every 200 ms for the peak disk use; after A: `stats` per format and the one-shot builds `tree.js -c -m` and `build --bulk` (reduced profile) | `generation.jsonl`, `sizes.jsonl` |
| 3 | at A: select-sim warm (every format in one pass: parity and truth) and cold (one pass per format) | `fetch.jsonl`, `fetch-S?-warm.jsonl`, `fetch-S?-cold-F.jsonl` |
| 4 | archives A+1…A+10: per format add, then prune by Borg 1.2 rules (`--keep-daily 14 --keep-weekly 8 --keep-monthly 24`, `bench/run-retention.ts`), every add and removal measured; a W1/W4 select-sim loop (one run every 25 ms) on the same index meanwhile; then `stats`, `compare` and select-sim parity + truth on the pruned indexes | `append.jsonl`, `append-queries-S?-F.jsonl`, `fetch-S?-after-prune.jsonl` |
| 5 | archive A+11 and W1/W4 on copies under `systemd-run --scope -p MemoryMax=1G/2G`; recorded as skipped where systemd-run is missing | `memory.jsonl` |
| 6 | `dist/server.js` in a temporary directory with a generated configuration (external source, destination = space, a browse user with a random password), select-sim `--http` with 1/4/16 clients (W1 + W4), once per format. bot: `indexFile` = the bot index. SQLite formats: shadow mode with `servedIndex: sqlite`, the bot and SQLite files hard-linked into `server-F/index/` (the SQLite WAL checkpointed first); the run fails if the server falls back to bOt | `server.jsonl`, `server-S?-F-C.jsonl` |
| 7 | per format on copies: a clean add of A+11 (its time), then the same add killed with SIGKILL (process group) at 10–90 % of that time; a fresh read-only open, SQLite `quick_check`, `compare` with the copy from before, select-sim W1 parity against it, and the add again (compared with the clean add) | `crash.jsonl`, `crash-S?-F.jsonl` |

| Profile | Spaces | Archives | Stages | select-sim runs (warm / cold) | Compare |
| --- | --- | --- | --- | --- | --- |
| `smoke` | all at scale 0.001 | 10 | 1 | 20 | all |
| `reduced` | S1 0.1, S2 0.02, S3 0.01, S4 0.005 (≈ 10 k, 106 k, 215 k, 250 k entries) | 40 + 10 + 1 | 0, 2–7 | 100 / 30 | every directory |
| `full` | all at scale 1 | 100 + 10 + 1 | 0, 2–7 | 200 / 200 | sample |

`reduced` is sized for the development machine (4 threads, 7 GB RAM) and takes about 2–3 hours. Its
results check the tools and show tendencies. They do not decide the question (plan §10–11). The
plan's own reduced profile (full scale, S4 30, S3 50, S1/S2 100 archives) is
`--profile full --archives S1=100,S2=100,S3=50,S4=30`.

**What the full run needs** (plan §10): ≥ 250 GB free on SSD, preferably the disk the site keeps
its indexes on (≥ 100 GB if spaces run one after another and finished work directories are
deleted). It also needs ≥ 16 GB RAM (32 GB recommended; the generator holds ≈ 2.1 GB for S4) and
≥ 4 cores. Root is needed for `drop_caches` (the `dd` fallback works without), and systemd for
the memory limits of stage 5. Plan 3–5 days of machine time. Copy the build out of the checkout so
that rebuilding does not change a running benchmark: `dist/`, `public/app/`, `etc/templates/`,
`tree.js`, `dbuffer.js`, `package.json`, and a link to `node_modules`. Set `BENCH_COMMIT` to the
commit. Run `report` when it is done.

The report (`results/<id>/report.md`, plus `generation.csv`, `sizes.csv`, `append.csv` and
`fetch.csv`) has the machine data, correctness, generation (totals and growth per archive),
sizes per SQLite table and index, appending, fetching warm and cold per workflow and step
(p50/p95/p99/max), event-loop blocking, server, memory limits, crash safety, and the criteria of §11
per SQLite variant and space (PASS/FAIL/n.a.). It also lists the commands. A profile other than
`full` is marked as not deciding the question.

Tests: `test/select-sim.test.js` (≈ 10 s) runs select-sim on S3 at scale 0.0005 with 5 archives:
parity of bot, sq2 and sq2d and truth on every workflow, again after removing two archives and
cold. It also covers the CLI, the `select` command and the W6 pattern matcher.
`test/bench-run.test.js` (≈ 1 s) covers the retention rule, measured processes and the report
on a fixture.
