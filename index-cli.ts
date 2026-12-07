/**
 * Unified restore-index CLI (VALIDATE_SQLITE_FOR_INDEX.md §5): drives the bOt format (tree.js) and the
 * SQLite formats with the same commands. One JSON document per command on stdout, diagnostics on stderr.
 * Exit codes: 0 success, 1 `compare` found differences, 2 error.
 *
 *   node dist/index-cli.js COMMAND --index FILE [--format bot|sqlite] [--schema v1|v2] [--metrics] [options]
 *
 * New commands are entries of `commands`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BotBuilder } from './index/bot-builder';
import { compareReaders } from './index/compare';
import { convertFromBot } from './index/convert';
import { archiveNameFromChanges, archiveNameFromListing, isListingFile } from './index/listing';
import { combineMetrics, processMetrics } from './index/metrics';
import { detectFormat, openReader } from './index/open';
import { SqliteBuilder, type SqliteBuilderOptions } from './index/sqlite-builder';
import { readSchema, SCHEMA_IDS, type SqliteSchema } from './index/sqlite-schema';
import { syncIndex } from './index/sync';
import { loadUi, selectPaths } from './bench/select-sim-ui';
import type { BuildStats, IndexBuilder, IndexFormat, IndexReader, ResourceMetrics } from './index/types';

const FLAGS = new Set (['metrics', 'bulk', 'force', 'incremental', 'full', 'from-changes', 'strict', 'verbose']);

/** Parsed `--name value` options and `--flag`s. */
export class Args {
    private values = new Map<string, string> ();
    private flags = new Set<string> ();
    constructor (argv: string[]) {
        for (let i = 0; i < argv.length; i++) {
            const arg = argv[i] ?? '';
            if (!arg.startsWith ('--')) throw Error ('unexpected argument ' + arg);
            const name = arg.slice (2);
            if (FLAGS.has (name)) { this.flags.add (name); continue; }
            const value = argv[++i];
            if (value === undefined) throw Error ('--' + name + ' needs a value');
            this.values.set (name, value);
        }
    }
    flag (name: string): boolean { return this.flags.has (name); }
    string (name: string): string | undefined { return this.values.get (name); }
    required (name: string): string {
        const value = this.values.get (name);
        if (value === undefined) throw Error ('--' + name + ' is required');
        return value;
    }
    number (name: string): number | undefined {
        const value = this.values.get (name);
        if (value === undefined) return undefined;
        const number = Number (value);
        if (!Number.isFinite (number)) throw Error ('--' + name + ' must be a number');
        return number;
    }
}

/** Format of `--index`: given, detected from an existing file, or derived from the options/name. */
export function indexFormat (args: Args, file = args.required ('index')): IndexFormat {
    const given = args.string ('format');
    if (given !== undefined) {
        if (given !== 'bot' && given !== 'sqlite') throw Error ('--format must be bot or sqlite');
        return given;
    }
    if (fs.existsSync (file)) {
        const detected = detectFormat (file);
        if (detected) return detected;
    }
    if (args.string ('schema') !== undefined) return 'sqlite';
    return file.endsWith ('.bin') ? 'bot' : 'sqlite';
}

function schemaOption (args: Args): SqliteSchema | undefined {
    const schema = args.string ('schema');
    if (schema === undefined) return undefined;
    if (schema !== 'v1' && schema !== 'v2') throw Error ('--schema must be v1 or v2');
    return schema;
}

function sqliteOptions (args: Args): SqliteBuilderOptions {
    const journalMode = args.string ('journal-mode')?.toUpperCase ();
    const synchronous = args.string ('synchronous')?.toUpperCase ();
    if (journalMode !== undefined && !['WAL', 'DELETE', 'TRUNCATE', 'OFF', 'MEMORY'].includes (journalMode)) throw Error ('bad --journal-mode');
    if (synchronous !== undefined && !['OFF', 'NORMAL', 'FULL'].includes (synchronous)) throw Error ('bad --synchronous');
    return { schema: schemaOption (args), pageSize: args.number ('page-size'), cacheKiB: args.number ('cache-kib'),
        journalMode: journalMode as SqliteBuilderOptions['journalMode'], synchronous: synchronous as SqliteBuilderOptions['synchronous'],
        bulk: args.flag ('bulk'), strict: args.flag ('strict') };
}

function openBuilder (args: Args): IndexBuilder {
    const file = args.required ('index');
    if (indexFormat (args, file) === 'bot') return new BotBuilder (file, { strict: args.flag ('strict'), verbose: args.flag ('verbose'), lockWait: args.string ('lock-wait') });
    return SqliteBuilder.open (file, sqliteOptions (args));
}

async function withBuilder<T> (args: Args, action: (builder: IndexBuilder) => Promise<T>): Promise<T> {
    const builder = openBuilder (args);
    try { return await action (builder); }
    finally { await builder.close (); }
}
async function withReader<T> (args: Args, action: (reader: IndexReader) => Promise<T>, file = args.required ('index'), format = indexFormat (args, file)): Promise<T> {
    const reader = await openReader (file, format);
    try { return await action (reader); }
    finally { await reader.close (); }
}

/** Child metrics reported by builder steps (bOt: tree.js), summed for `--metrics`. */
let childMetrics: ResourceMetrics | undefined;
function noteChild (stats: BuildStats): BuildStats {
    if (stats.child) childMetrics = childMetrics ? { ...combineMetrics (childMetrics, stats.child), ms: childMetrics.ms + stats.child.ms } : stats.child;
    return stats;
}

function removeIndex (file: string): void {
    for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync (file + suffix, { force: true });
}

function describe (args: Args, format: IndexFormat): Record<string, unknown> {
    return { index: args.required ('index'), format };
}

/** Repository of `--repo`, or `BORG_WEBGUI_INDEX_REPO` like tree.js. */
function repository (args: Args): string {
    const repo = args.string ('repo') ?? process.env.BORG_WEBGUI_INDEX_REPO;
    if (!repo) throw Error ('--repo (or BORG_WEBGUI_INDEX_REPO) is required');
    return repo;
}

interface Command { usage: string; run (args: Args): Promise<unknown> }

/** Paths of a `select` request: one per line (directories end with `/`), or a JSON array for names with line breaks. */
function readPaths (file: string): string[] {
    const text = fs.readFileSync (file === '-' ? 0 : file, 'utf8');
    if (text.trimStart ().startsWith ('[')) {
        const value: unknown = JSON.parse (text);
        if (!Array.isArray (value) || !value.every (item => typeof item === 'string')) throw Error (file + ': expected a JSON array of paths');
        return value;
    }
    return text.split ('\n').map (line => line.replace (/\r$/, '')).filter (line => line !== '');
}

/** The commands. */
export const commands: Record<string, Command> = {
    build: {
        usage: '--listings DIR [--archives N] [--bulk] [--incremental] [--from-changes] [--force]   build from NAME.json[.gz|.zst] in name order',
        async run (args) {
            const file = args.required ('index');
            const format = indexFormat (args, file);
            const directory = args.required ('listings');
            let listings = fs.readdirSync (directory).filter (name => isListingFile (name) && !name.includes ('.changes.') && archiveNameFromListing (name) !== null).sort ();
            const limit = args.number ('archives');
            if (limit !== undefined) listings = listings.slice (0, limit);
            if (fs.existsSync (file)) {
                if (!args.flag ('force')) throw Error (file + ' exists (use --force to replace it)');
                removeIndex (file);
            }
            const paths = listings.map (name => path.join (directory, name));
            if (format === 'bot' && !args.flag ('incremental')) {
                const builder = new BotBuilder (file, { strict: args.flag ('strict'), verbose: args.flag ('verbose') });
                const stats = noteChild (await builder.build (paths));
                return { ...describe (args, format), mode: 'one-shot', archives: paths.length, ...stats };
            }
            return withBuilder (args, async builder => {
                const steps: unknown[] = [];
                const changes = args.flag ('from-changes') && builder.addArchiveFromChanges ? new Map (fs.readdirSync (directory)
                    .filter (name => archiveNameFromChanges (name) !== null).map (name => [archiveNameFromChanges (name), path.join (directory, name)])) : null;
                let previous: string | undefined;
                for (const listing of paths) {
                    const name = archiveNameFromListing (path.basename (listing)) ?? '';
                    const changeFile = changes?.get (name);
                    let stats: BuildStats;
                    if (changeFile && previous !== undefined && builder.addArchiveFromChanges) {
                        stats = await builder.addArchiveFromChanges ({ name }, { kind: 'file', path: changeFile }, { base: previous });
                        steps.push ({ archive: name, changes: true, ...stats });
                    } else {
                        stats = noteChild (await builder.addArchive ({ name }, { kind: 'file', path: listing }));
                        steps.push ({ archive: name, ...stats });
                    }
                    console.error (`${name}: ${Math.round (stats.ms)} ms`);
                    previous = name;
                }
                return { ...describe (args, format), schema: builder.schema, mode: 'incremental', archives: paths.length, steps };
            });
        }
    },
    add: {
        usage: '--listing FILE | --changes FILE [--base NAME] | --repo REPO --archive NAME   add one archive',
        async run (args) {
            return withBuilder (args, async builder => {
                const listing = args.string ('listing'), changes = args.string ('changes'), archive = args.string ('archive');
                let stats: BuildStats, name: string | null;
                if (listing !== undefined) {
                    name = archiveNameFromListing (listing);
                    if (name === null) throw Error (listing + ' is not named [PREFIX-]YYYY-MM-DD-HHMMSS.json[.gz|.zst]');
                    stats = await builder.addArchive ({ name }, { kind: 'file', path: listing });
                } else if (changes !== undefined) {
                    name = archiveNameFromChanges (changes);
                    if (name === null) throw Error (changes + ' is not named [PREFIX-]YYYY-MM-DD-HHMMSS.changes.json[.gz|.zst]');
                    if (!builder.addArchiveFromChanges) throw Error ('the ' + builder.format + ' format cannot add change lists');
                    stats = await builder.addArchiveFromChanges ({ name }, { kind: 'file', path: changes }, { base: args.string ('base') });
                } else if (archive !== undefined) {
                    name = archiveNameFromListing (archive);
                    if (name === null) throw Error (archive + ' is not named [PREFIX-]YYYY-MM-DD-HHMMSS');
                    stats = await builder.addArchive ({ name }, { kind: 'borg', repository: repository (args), archive, lockWait: args.string ('lock-wait') });
                } else throw Error ('add needs --listing, --changes or --archive');
                return { ...describe (args, builder.format), schema: builder.schema, archive: name, ...noteChild (stats) };
            });
        }
    },
    remove: {
        usage: '--archive NAME   remove one archive',
        async run (args) {
            const name = args.required ('archive');
            return withBuilder (args, async builder => ({ ...describe (args, builder.format), schema: builder.schema, archive: name, ...noteChild (await builder.removeArchive (name)) }));
        }
    },
    sync: {
        usage: '--repo REPO --match REGEX [--lock-wait S]   like tree.js /REGEX: add missing, remove vanished archives',
        async run (args) {
            const match = args.required ('match');
            const repo = repository (args);
            return withBuilder (args, async builder => {
                if (builder instanceof BotBuilder) {
                    return { ...describe (args, 'bot'), ...noteChild (await builder.sync (repo, match, args.string ('lock-wait'))), archives: (await builder.archives ()).length };
                }
                const result = await syncIndex (builder, { repository: repo, match: new RegExp (match), lockWait: args.string ('lock-wait'),
                    onStep: (action, name) => console.error (action + ' ' + name) });
                return { ...describe (args, builder.format), schema: builder.schema, ...result };
            });
        }
    },
    archives: {
        usage: '   list archives (positional number, name, ordinal)',
        async run (args) {
            const file = args.required ('index');
            const format = indexFormat (args, file);
            const names = await withReader (args, reader => Promise.resolve (reader.archives ()), file, format);
            let ordinals: number[] = names.map ((_, i) => i).slice (1);
            if (format === 'sqlite') {
                const db = new DatabaseSync (file, { readOnly: true });
                try { ordinals = (db.prepare ('SELECT ordinal FROM archive WHERE live = 1 ORDER BY ordinal').all () as { ordinal: number }[]).map (row => row.ordinal); }
                finally { db.close (); }
            }
            return { ...describe (args, format), archives: names.slice (1).map ((name, i) => ({ number: i + 1, name, ordinal: ordinals[i] ?? null })) };
        }
    },
    ls: {
        usage: '--path P [--archive N [--cursor C] [--limit L]]   files first, or one backup-first page',
        async run (args) {
            const directory = args.string ('path') ?? '';
            const archive = args.number ('archive');
            return withReader (args, async reader => {
                const result = archive === undefined ? await reader.filesFirst (directory)
                    : await reader.snapshotPage (directory, archive, args.string ('cursor') ?? null, args.number ('limit'));
                return { ...describe (args, reader.format), path: directory, archive, revision: reader.revision (), result };
            });
        }
    },
    history: {
        usage: '--path P   history and latest metadata of one entry (directories end with /)',
        async run (args) {
            const entry = args.required ('path');
            return withReader (args, async reader => ({ ...describe (args, reader.format), path: entry, result: await reader.history (entry) }));
        }
    },
    select: {
        usage: '--paths-from FILE|- [--archive N]   archives a selection can be restored from (restore page logic), estimates, patterns',
        async run (args) {
            const paths = readPaths (args.required ('paths-from'));
            const archive = args.number ('archive');
            const ui = await loadUi ();
            return withReader (args, async reader => ({ ...describe (args, reader.format), revision: reader.revision (), ...await selectPaths (ui, reader, paths, archive) }));
        }
    },
    stats: {
        usage: '   file size, page counts per table/index, archive count',
        async run (args) {
            const file = args.required ('index');
            const format = indexFormat (args, file);
            const size = (suffix: string) => { try { return fs.statSync (file + suffix).size; } catch { return 0; } };
            if (format === 'bot') {
                const archives = await withReader (args, reader => Promise.resolve (reader.archives ().length - 1), file, format);
                return { ...describe (args, format), fileSize: size (''), archives };
            }
            const db = new DatabaseSync (file, { readOnly: true });
            try {
                const schema = readSchema (db);
                const one = (sql: string) => Object.values (db.prepare (sql).get () ?? {})[0] as number;
                const tables = db.prepare (`SELECT name, count (*) AS pages, sum (pgsize) AS bytes, sum (payload) AS payload, sum (unused) AS unused
                    FROM dbstat GROUP BY name ORDER BY bytes DESC`).all ();
                return { ...describe (args, format), schema, id: SCHEMA_IDS[schema], fileSize: size (''), walSize: size ('-wal'),
                    pageSize: one ('PRAGMA page_size'), pageCount: one ('PRAGMA page_count'), freelistCount: one ('PRAGMA freelist_count'),
                    archives: one ('SELECT count (*) FROM archive WHERE live = 1'), removedArchives: one ('SELECT count (*) FROM archive WHERE live = 0'),
                    entries: one (schema === 'v1' ? 'SELECT count (*) FROM entry' : 'SELECT count (*) FROM node'), tables };
            } finally { db.close (); }
        }
    },
    compare: {
        usage: '--other-index FILE [--other-format F] [--full] [--depth D] [--sample N] [--archives K] [--histories H] [--seed S]   parity check',
        async run (args) {
            const other = args.required ('other-index');
            const otherFormat = args.string ('other-format');
            if (otherFormat !== undefined && otherFormat !== 'bot' && otherFormat !== 'sqlite') throw Error ('--other-format must be bot or sqlite');
            return withReader (args, async reader => {
                const otherReader = await openReader (other, otherFormat ?? null);
                try {
                    const histories = args.number ('histories');
                    const result = await compareReaders (reader, otherReader, { full: args.flag ('full'), depth: args.number ('depth'), sample: args.number ('sample'),
                        archives: args.number ('archives'), histories: histories === -1 ? Infinity : histories, seed: args.number ('seed'), maxDifferences: args.number ('max-differences') });
                    if (result.differences.length) process.exitCode = 1;
                    return { ...describe (args, reader.format), other, otherFormat: otherReader.format, equal: result.differences.length === 0, ...result };
                } finally { await otherReader.close (); }
            });
        }
    },
    convert: {
        usage: '--from-index BOT_FILE [--schema v1|v2] [--force]   build an SQLite index from an existing bOt file',
        async run (args) {
            const file = args.required ('index');
            if (args.string ('format') === 'bot') throw Error ('convert writes an SQLite index');
            if (fs.existsSync (file)) {
                if (!args.flag ('force')) throw Error (file + ' exists (use --force to replace it)');
                removeIndex (file);
            }
            const stats = await convertFromBot (args.required ('from-index'), file, sqliteOptions (args));
            return { ...describe (args, 'sqlite'), schema: schemaOption (args) ?? 'v2', from: args.required ('from-index'), ...stats };
        }
    }
};

function usage (): string {
    return ['Usage: node dist/index-cli.js COMMAND --index FILE [--format bot|sqlite] [--schema v1|v2] [--metrics]',
        '       SQLite: [--page-size B] [--cache-kib K] [--journal-mode M] [--synchronous S] [--bulk]',
        ...Object.entries (commands).map (([name, command]) => '  ' + name.padEnd (9) + command.usage)].join ('\n');
}

/** Runs one command line; returns the exit code. */
export async function main (argv: string[]): Promise<number> {
    const [name, ...rest] = argv;
    const command = name === undefined ? undefined : commands[name];
    if (!command) {
        console.error (usage ());
        return 2;
    }
    const start = performance.now ();
    try {
        const args = new Args (rest);
        const result = await command.run (args) as Record<string, unknown>;
        const output = args.flag ('metrics') ? { command: name, ...result, metrics: { ...combineMetrics (processMetrics (start), childMetrics), self: processMetrics (start), child: childMetrics } }
            : { command: name, ...result };
        process.stdout.write (JSON.stringify (output) + '\n');
        return typeof process.exitCode === 'number' ? process.exitCode : 0;
    } catch (error) {
        console.error ('* ' + (error instanceof Error ? error.message : String (error)));
        return 2;
    }
}

if (require.main === module) {
    main (process.argv.slice (2)).then (code => { process.exitCode = code; }, (error: unknown) => { console.error (error); process.exitCode = 2; });
}
