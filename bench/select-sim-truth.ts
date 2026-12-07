/**
 * Ground truth of the mock generator (`mockgen --truth`, bench/README.md) against index responses:
 * expected histories in positional archive numbers (also after archives were removed, with the bOt
 * rules of the parity contract), latest metadata, completeness of listings and pages, and a matcher
 * for the Borg patterns of a restore (W6).
 */
import fs from 'node:fs';
import readline from 'node:readline';
import type { PublicNode } from '../index/types';

export interface TruthHeader { truth: number; space: string; seed: number; scale: number; archives: string[] }
export interface TruthRecord {
    path: string;
    type: string;
    id?: number;
    class?: string;
    /** Generation numbers (1-based) of the archives containing the path. */
    archives: number[];
    /** Generation numbers where a new version starts (directories: presence-run starts). */
    versions: number[];
    size: number | null;
    mtime: number | null;
    link: string | null;
}

/** The timestamp part of an archive name, as the index stores it. */
export function archiveTimestamp (name: string): string {
    return /(\d{4}-\d{2}-\d{2}-\d{6})$/.exec (name)?.[1] ?? name;
}
/** Parent of a listing path (`a/b/c` → `a/b`, `a` → ``). */
export function listingParent (path: string): string {
    const slash = path.lastIndexOf ('/');
    return slash < 0 ? '' : path.slice (0, slash);
}

/** One mismatch between a response and the truth. */
export interface TruthIssue { path: string; what: 'history' | 'metadata' | 'missing' | 'absent' | 'present'; archive?: number; expected?: unknown; actual?: unknown }
export interface TruthTally { checked: number; issues: TruthIssue[] }

export class Truth {
    readonly byPath = new Map<string, TruthRecord> ();
    readonly byParent = new Map<string, TruthRecord[]> ();
    constructor (readonly header: TruthHeader, records: TruthRecord[]) {
        for (const record of records) {
            this.byPath.set (record.path, record);
            const parent = listingParent (record.path);
            let list = this.byParent.get (parent);
            if (!list) this.byParent.set (parent, list = []);
            list.push (record);
        }
    }

    static async load (file: string): Promise<Truth> {
        let header: TruthHeader | undefined;
        const records: TruthRecord[] = [];
        const lines = readline.createInterface ({ input: fs.createReadStream (file, 'utf8'), crlfDelay: Infinity });
        for await (const line of lines) {
            if (line.trim () === '') continue;
            const value = JSON.parse (line) as Partial<TruthHeader> & Partial<TruthRecord>;
            if (header === undefined) {
                if (value.truth !== 1 || !Array.isArray (value.archives)) throw Error (file + ' is not a truth file');
                header = value as TruthHeader;
            } else records.push (value as TruthRecord);
        }
        if (!header) throw Error (file + ' is empty');
        return new Truth (header, records);
    }

    /** The truth seen through an index's archive table, or `null` if the index holds archives the truth does not know. */
    bind (archives: readonly (string | null)[]): TruthView | null {
        const generation = new Map<string, number> ();
        this.header.archives.forEach ((name, i) => generation.set (archiveTimestamp (name), i + 1));
        const position = new Map<number, number> ();
        for (let p = 1; p < archives.length; p++) {
            const k = generation.get (archives[p] ?? '');
            if (k === undefined) return null;
            position.set (k, p);
        }
        return new TruthView (this, position);
    }
}

/** Expected index state of truth paths for one archive table. */
export class TruthView {
    constructor (readonly truth: Truth, private position: Map<number, number>) {}

    /**
     * The history array the index must return: live archives in positional numbers; for files and links
     * the first live archive of each version is negative (a removed version start moves to the next live
     * archive of that version), directories are negative everywhere.
     */
    expectedHistory (record: TruthRecord): number[] {
        const live = record.archives.filter (k => this.position.has (k));
        if (record.type === 'd') return live.map (k => -(this.position.get (k) ?? 0));
        const starts = new Set<number> ();
        record.versions.forEach ((start, i) => {
            const end = record.versions[i + 1] ?? Infinity;
            const first = record.archives.find (k => k >= start && k < end && this.position.has (k));
            if (first !== undefined) starts.add (first);
        });
        return live.map (k => (starts.has (k) ? -1 : 1) * (this.position.get (k) ?? 0));
    }
    /** Whether the latest metadata is defined: the path's last archive is still in the index. */
    metadataKnown (record: TruthRecord): boolean {
        const last = record.archives.at (-1);
        return last !== undefined && this.position.has (last);
    }
    /** Generation numbers of the archives in the index, ascending. */
    generations (): number[] { return [...this.position.keys ()].sort ((a, b) => a - b); }
    /** Whether generation `k` is in the index. */
    live (k: number): boolean { return this.position.has (k); }
    presentAt (record: TruthRecord, archive: number): boolean {
        return record.archives.some (k => this.position.get (k) === archive);
    }

    private metadataIssue (record: TruthRecord, node: PublicNode, withTime: boolean): TruthIssue | null {
        if (!this.metadataKnown (record)) return null;
        if (record.type === '-' && (node.s !== (record.size ?? undefined) || (withTime && node.t !== (record.mtime ?? undefined)))) {
            return { path: record.path, what: 'metadata', expected: { s: record.size, t: withTime ? record.mtime : undefined }, actual: { s: node.s, t: withTime ? node.t : undefined } };
        }
        if (record.type === 'l' && withTime && node.l !== (record.link ?? undefined)) return { path: record.path, what: 'metadata', expected: { l: record.link }, actual: { l: node.l } };
        return null;
    }

    /** Checks a files-first listing of `directory` (listing path, no trailing `/`): every sampled child and completeness. */
    checkListing (directory: string, children: Record<string, PublicNode>, tally: TruthTally): void {
        const latest = this.generations ().at (-1) ?? 0;
        for (const record of this.truth.byParent.get (directory) ?? []) {
            // A truth file written after a later archive also lists paths the index cannot know yet.
            if ((record.archives[0] ?? Infinity) > latest) continue;
            const name = record.path.slice (directory === '' ? 0 : directory.length + 1);
            const key = record.type === 'd' ? '/' + name : name;
            const node = Object.hasOwn (children, key) ? children[key] : undefined;
            tally.checked++;
            if (!node) { tally.issues.push ({ path: record.path, what: 'missing' }); continue; }
            const expected = this.expectedHistory (record);
            const actual = node.a ?? [];
            if (expected.length !== actual.length || expected.some ((value, i) => value !== actual[i])) {
                tally.issues.push ({ path: record.path, what: 'history', expected, actual });
                continue;
            }
            const issue = this.metadataIssue (record, node, true);
            if (issue) tally.issues.push (issue);
        }
    }

    /** Checks children of `directory` present in `archive`; `complete`: all pages were loaded. */
    checkPage (directory: string, archive: number, children: Record<string, PublicNode>, complete: boolean, tally: TruthTally): void {
        for (const record of this.truth.byParent.get (directory) ?? []) {
            const name = record.path.slice (directory === '' ? 0 : directory.length + 1);
            const key = record.type === 'd' ? '/' + name : name;
            const node = Object.hasOwn (children, key) ? children[key] : undefined;
            const present = this.presentAt (record, archive);
            if (!node && (!complete || !present)) continue;
            tally.checked++;
            if (!node) { tally.issues.push ({ path: record.path, what: 'absent', archive }); continue; }
            if (!present) { tally.issues.push ({ path: record.path, what: 'present', archive }); continue; }
            const issue = this.metadataIssue (record, node, false);
            if (issue) tally.issues.push (issue);
        }
    }
}

/** Python's `re` syntax as restore-patterns.ts writes it, in JavaScript: `\UXXXXXXXX` escapes and `$` (end or before a final newline). */
function pythonRegex (source: string): RegExp {
    let out = '';
    for (let i = 0; i < source.length; i++) {
        const char = source[i] ?? '';
        if (char === '\\' && source[i + 1] === 'U' && /^[0-9a-fA-F]{8}$/.test (source.slice (i + 2, i + 10))) {
            out += '\\u{' + source.slice (i + 2, i + 10).replace (/^0+(?=.)/, '') + '}';
            i += 9;
        } else if (char === '\\') {
            out += char + (source[i + 1] ?? '');
            i++;
        } else if (char === '$') out += '(?=\\n?$)';
        else out += char;
    }
    return new RegExp (out, 'u');
}
/** Python's `os.path.normpath` for relative POSIX paths, enough for patterns without `.`/`..` components. */
function normpath (path: string): string {
    const parts = path.split ('/').filter (part => part !== '' && part !== '.');
    return (path.startsWith ('/') ? '/' : '') + (parts.join ('/') || '.');
}

/**
 * Whether Borg 1.2 extracts `path` (a listing path) with a pattern file: the first matching `+`/`-`/`!`
 * line decides, `pf:` is an exact path, `pp:` a path with everything below, `re:` a regular expression
 * (`search`), and `!*`/`-*` exclude everything else.
 */
export function patternMatcher (patterns: string): (path: string) => boolean {
    const rules: { include: boolean; test: (path: string) => boolean }[] = [];
    for (const raw of patterns.split ('\n')) {
        // Borg strips trailing whitespace of pattern-file lines and skips empty and comment lines.
        const line = raw.replace (/\s+$/, '');
        if (line === '' || line.startsWith ('#')) continue;
        const include = line[0] === '+';
        if (!include && line[0] !== '-' && line[0] !== '!') throw Error ('unsupported pattern line ' + line);
        const body = line.slice (1).trimStart ();
        if (body.startsWith ('pf:')) {
            const pattern = normpath (body.slice (3)).replace (/^\/+/, '');
            rules.push ({ include, test: path => path === pattern });
        } else if (body.startsWith ('pp:')) {
            const pattern = (normpath (body.slice (3)).replace (/\/+$/, '') + '/').replace (/^\/+/, '');
            rules.push ({ include, test: path => (path + '/').startsWith (pattern) });
        } else if (body.startsWith ('re:')) {
            const regex = pythonRegex (body.slice (3));
            rules.push ({ include, test: path => regex.test (path) });
        } else if (body === '*' || body === 'sh:*' || body === 'fm:*') rules.push ({ include, test: () => true });
        else throw Error ('unsupported pattern ' + body);
    }
    return path => rules.find (rule => rule.test (path))?.include ?? true;
}
