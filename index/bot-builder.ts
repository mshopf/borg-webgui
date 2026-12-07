/**
 * The bOt builder behind the index interface: runs tree.js as a child process exactly as production
 * does (`-c -i FILE +LISTING`, `-i FILE -NAME`, `-c -a FILE /REGEX`; `-c -m` for one-shot builds) and
 * reports its time, resource use and the resulting file size.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { openTreeEntry } from './bot-reader';
import { archiveNameFromListing } from './listing';
import type { ArchiveRef, BuildStats, IndexBuilder, ListingSource, ResourceMetrics } from './types';

/** tree.js of this checkout. */
export const TREE_JS = path.resolve (__dirname, '../../tree.js');
const METERED = path.resolve (__dirname, 'run-metered.js');

export interface BotBuilderOptions {
    /** `-s`: stop at listing anomalies. */
    strict?: boolean;
    /** Extra environment for tree.js (Borg passphrase etc. are inherited). */
    env?: NodeJS.ProcessEnv;
    /** Seconds Borg waits for a repository lock (`BORG_WEBGUI_LOCK_WAIT`). */
    lockWait?: string;
    /** Forward tree.js's progress output to stderr (default: only on failure). */
    verbose?: boolean;
}

/** Result of one tree.js run. */
export interface TreeRun { code: number; stderr: string; metrics?: ResourceMetrics }

export class BotBuilder implements IndexBuilder {
    readonly format = 'bot';
    readonly schema = 'bot';
    constructor (readonly file: string, private options: BotBuilderOptions = {}) {
        if (!/(^|\/)[^/]*-data-tree\.bin$/.test (file)) throw Error ('a bOt index file must be named NAME-data-tree.bin: ' + file);
    }

    async archives (): Promise<string[]> {
        if (!fs.existsSync (this.file)) return [];
        const entry = await openTreeEntry (this.file);
        try { return entry.archives.filter ((name): name is string => name !== null); }
        finally { await entry.db.close (); }
    }

    /** Runs tree.js with `args`; resolves with its exit code, stderr and resource use. */
    async run (args: string[], env: NodeJS.ProcessEnv = {}): Promise<TreeRun> {
        const directory = await fs.promises.mkdtemp (path.join (os.tmpdir (), 'index-metrics-'));
        const metricsFile = path.join (directory, 'metrics.json');
        try {
            const child = spawn (process.execPath, [METERED, metricsFile, TREE_JS, ...(this.options.strict ? ['-s'] : []), ...args], {
                stdio: ['ignore', 'ignore', 'pipe'],
                env: { ...process.env, ...this.options.env, ...env, ...(this.options.lockWait ? { BORG_WEBGUI_LOCK_WAIT: this.options.lockWait } : {}) }
            });
            const chunks: Buffer[] = [];
            child.stderr.on ('data', (chunk: Buffer) => {
                chunks.push (chunk);
                if (this.options.verbose) process.stderr.write (chunk);
            });
            const code = await new Promise<number> ((resolve, reject) => {
                child.on ('error', reject);
                child.on ('close', status => resolve (status ?? 1));
            });
            let metrics: ResourceMetrics | undefined;
            try { metrics = JSON.parse (await fs.promises.readFile (metricsFile, 'utf8')) as ResourceMetrics; } catch { /* killed */ }
            return { code, stderr: Buffer.concat (chunks).toString ('utf8'), metrics };
        } finally {
            await fs.promises.rm (directory, { recursive: true, force: true });
        }
    }

    private async checked (args: string[], env?: NodeJS.ProcessEnv): Promise<BuildStats> {
        const start = performance.now ();
        const result = await this.run (args, env);
        if (result.code !== 0) {
            if (!this.options.verbose) process.stderr.write (result.stderr);
            throw Error ('tree.js ' + args.join (' ') + ' failed with exit code ' + String (result.code));
        }
        let fileSize: number | null = null;
        try { fileSize = (await fs.promises.stat (this.file)).size; } catch { /* removed */ }
        return { ms: performance.now () - start, entriesRead: null, entriesSkipped: null, rowsWritten: null, fileSize, child: result.metrics };
    }

    async addArchive (archive: ArchiveRef, source: ListingSource): Promise<BuildStats> {
        if (source.kind === 'file') {
            const name = archiveNameFromListing (source.path);
            if (name !== archive.name) throw Error (`listing ${source.path} is archive ${String (name)}, not ${archive.name}`);
            return this.checked (['-c', '-i', this.file, '+' + source.path]);
        }
        if (source.kind === 'borg') {
            if (archiveNameFromListing (source.archive) !== archive.name) throw Error (`archive ${source.archive} is not ${archive.name}`);
            return this.checked (['-c', '-i', this.file, '+' + source.archive],
                { BORG_WEBGUI_INDEX_REPO: source.repository, ...(source.lockWait ? { BORG_WEBGUI_LOCK_WAIT: source.lockWait } : {}) });
        }
        // tree.js reads files or Borg only: write the entries as a listing first.
        if (archiveNameFromListing (archive.name + '.json') !== archive.name) throw Error ('tree.js needs an archive name YYYY-MM-DD-HHMMSS: ' + archive.name);
        const directory = await fs.promises.mkdtemp (path.join (os.tmpdir (), 'index-listing-'));
        try {
            const file = path.join (directory, archive.name + '.json');
            const out = fs.createWriteStream (file, { mode: 0o600 });
            for await (const entry of source.entries) {
                const line = entry.type === 'other' ? { type: '?', path: entry.path }
                    : { type: entry.type, path: entry.path, size: entry.size, isomtime: entry.mtime === undefined ? undefined : new Date (entry.mtime).toISOString ().slice (0, -1), linktarget: entry.link };
                if (!out.write (JSON.stringify (line) + '\n')) await new Promise<void> (resolve => { out.once ('drain', () => resolve ()); });
            }
            await new Promise<void> ((resolve, reject) => { out.end ((error?: Error | null) => error ? reject (error) : resolve ()); });
            return await this.checked (['-c', '-i', this.file, '+' + file]);
        } finally {
            await fs.promises.rm (directory, { recursive: true, force: true });
        }
    }

    async removeArchive (name: string): Promise<BuildStats> {
        return this.checked (['-i', this.file, '-' + name]);
    }

    /** One-shot build of a new file from listing files (`tree.js -c -m FILE +L1 +L2 …`). */
    async build (listings: string[]): Promise<BuildStats> {
        return this.checked (['-c', '-m', this.file, ...listings.map (file => '+' + file)]);
    }

    /** `tree.js -c -a FILE /REGEX`: adds missing and removes vanished archives of a repository. */
    async sync (repository: string, match: string, lockWait?: string): Promise<BuildStats> {
        return this.checked (['-c', '-a', this.file, '/' + match], { BORG_WEBGUI_INDEX_REPO: repository, ...(lockWait ? { BORG_WEBGUI_LOCK_WAIT: lockWait } : {}) });
    }

    async close (): Promise<void> { /* nothing open between runs */ }
}
