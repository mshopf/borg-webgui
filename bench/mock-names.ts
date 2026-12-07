// Names, symlink targets and modes of mock entries. Everything is recomputed from (seed, byte length,
// type) whenever a listing is written, so the generator stores 5 bytes per name instead of the name.
import { NameRng, hash32, mix32 } from './mock-random';
import type { NameStyle } from './mock-space';

export const TYPE_FILE = 0;
export const TYPE_LINK = 1;
export const TYPE_DIR = 2;
export const MAX_NAME = 255;
export const MAX_PATH = 4095;

const encode = (words: readonly string[]): Uint8Array[] => words.map (word => Buffer.from (word, 'utf8'));

const RESEARCH_WORDS = encode (['sample', 'detector', 'calib', 'scan', 'tomo', 'dark', 'flat', 'raw', 'proc', 'recon', 'p07', 'p21',
    'id11', 'spectra', 'xrd', 'saxs', 'waxs', 'powder', 'crystal', 'batch', 'series', 'alpha', 'beta', 'gamma', 'pilatus', 'eiger',
    'lambda', 'temp', 'pressure', 'strain', 'map', 'fit', 'export', 'image', 'frame', 'stack', 'meta', 'summary', 'analysis',
    'reduced', 'corrected', 'insitu', 'operando', 'cell', 'anode', 'cathode', 'heating', 'cooling', 'ramp', 'hold']);
const RESEARCH_EXT = encode (['.h5', '.hdf5', '.tif', '.tiff', '.raw', '.nxs', '.dat', '.csv', '.png', '.json', '.cbf', '.npy', '.log', '.txt']);
const PROJECT_WORDS = encode (['Project', 'Plan', 'Report', 'Final', 'Draft', 'Budget', 'Meeting', 'Notes', 'Main', 'Window', 'Util',
    'Helper', 'Test', 'Config', 'Assembly', 'Part', 'Drawing', 'Model', 'Design', 'Review', 'Offer', 'Invoice', 'Contract', 'Spec',
    'Proposal', 'Minutes', 'Summary', 'Data', 'Export', 'Import', 'Build', 'Release', 'Module', 'Service', 'Client', 'Server', 'Api',
    'Core', 'Common', 'Legacy', 'Archive', 'Backup', 'Old', 'New', 'Copy', 'Scan', 'Figure', 'Table', 'Chapter', 'Thesis', 'Paper']);
const PROJECT_EXT = encode (['.docx', '.xlsx', '.pptx', '.pdf', '.cpp', '.h', '.hpp', '.c', '.py', '.js', '.ts', '.java', '.dwg', '.dxf',
    '.step', '.stl', '.txt', '.md', '.json', '.xml', '.png', '.jpg', '.zip', '.tex', '.bib', '.m', '.sldprt', '.ipt']);
const HOME_WORDS = encode (['bashrc', 'cache', 'config', 'local', 'share', 'mozilla', 'thunderbird', 'node_modules', 'lib', 'bin', 'src',
    'Downloads', 'Desktop', 'Dokumente', 'Bilder', 'Musik', 'Videos', 'Übersicht', 'Bücher', 'Rechnungen', 'Fotos', 'Urlaub', 'Prüfung',
    'Größe', 'café', 'naïve', 'résumé', 'mañana', '文档', '写真', '音楽', '下载', '桌面', '项目', '資料', '日本語', '中文', '한국어',
    'index', 'package', 'readme', 'setup', 'history', 'session', 'profile', 'thumbnails', 'Trash', 'snap', 'vscode', 'venv']);
const HOME_EXT = encode (['.txt', '.jpg', '.png', '.pdf', '.mp3', '.json', '.js', '.py', '.sh', '.conf', '.log', '.db', '.sqlite',
    '.tar.gz', '.zip', '.md', '.odt', '.html', '.css', '.so', '.o', '.pyc', '.ini', '.xml']);
const HOME_CHARS = encode (['ä', 'ö', 'ü', 'Ä', 'Ö', 'Ü', 'ß', 'é', 'è', 'à', 'ç', 'ñ', 'ø', 'å', '文', '档', '写', '真', '音', '乐',
    '資', '料', '日', '本', '語', '한', '국', '어', '😀', '🎉']);
const MAIL_HOSTS = encode (['mx', 'mail', 'imap', 'smtp', 'relay', 'gw', 'host', 'node', 'example', 'uni', 'campus', 'cluster', 'lan',
    'org', 'net', 'de', 'com', 'eu', 'th', 'cs', 'srv', 'int']);
const MAIL_DIRS = encode (['Maildir', '.INBOX', '.Sent', '.Drafts', '.Trash', '.Junk', '.Archive', '.Lists', 'cur', 'new', 'tmp',
    '.Templates', '.Projects', '.Family', '.Travel', '.Receipts', '.Newsletter']);
const LINK_WORDS = encode (['lib', 'share', 'bin', 'usr', 'opt', 'data', 'current', 'latest', 'shared', 'common', 'release', 'build',
    'python3', 'site-packages', 'node_modules', 'include', 'etc', 'default', 'config', 'cache', 'store', 'nix', 'gnu', 'local']);

const LOWER = Buffer.from ('abcdefghijklmnopqrstuvwxyz');
const ALNUM = Buffer.from ('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
const HEX = Buffer.from ('0123456789abcdef');
const SEPARATORS = Buffer.from ('_- .');
const RUN = Buffer.from ('_run');
const VERSION = Buffer.from ('_v');
const PAREN = Buffer.from (' (');
const MAILDIR_M = Buffer.from ('.M');
const MAILDIR_INFO = Buffer.from (':2,');
const MAILDIR_FLAGS = Buffer.from ('FRST');
const ODD = ['trailing space', 'line break', 'tab', 'quote', 'backslash'] as const;

const FILE_MODES = encode (['-rw-r--r--', '-rw-r--r--', '-rw-r--r--', '-rw-r--r--', '-rw-r--r--', '-rw-r--r--', '-rw-rw-r--', '-rwxr-xr-x', '-rw-------', '-rw-r-----']);
const DIR_MODES = encode (['drwxr-xr-x', 'drwxr-xr-x', 'drwxr-xr-x', 'drwxr-xr-x', 'drwxr-xr-x', 'drwx------', 'drwxrwxr-x', 'drwxr-x---']);
const LINK_MODE = Buffer.from ('lrwxrwxrwx');

const HEX_JSON = Buffer.from ('0123456789abcdef');

function wordAt (words: readonly Uint8Array[], index: number): Uint8Array {
    const word = words[index % words.length];
    if (word === undefined) throw new Error ('empty word table');
    return word;
}

/** Generates names of one naming style into a scratch buffer and writes them JSON-escaped. */
export class NameWriter {
    readonly scratch = new Uint8Array (MAX_PATH + 16);
    private readonly rng = new NameRng ();
    /** Target of the name being generated; len and limit are absolute positions in it. */
    private dst: Uint8Array = this.scratch;
    private len = 0;
    private limit = 0;
    private readonly oddLimit: number;
    private readonly typeSalt: number[];
    private readonly extensions: readonly Uint8Array[] | undefined;
    private readonly separators: number;

    /** `oddShare`: share of names with trailing spaces, line breaks, tabs, quotes or backslashes. */
    constructor (readonly style: NameStyle, private readonly salt: number, oddShare: number) {
        this.oddLimit = Math.floor (oddShare * 4294967296);
        this.typeSalt = [0, 1, 2].map (type => hash32 (salt, type, 31));
        this.extensions = style === 'research' ? RESEARCH_EXT : style === 'projects' ? PROJECT_EXT : style === 'home' ? HOME_EXT : undefined;
        this.separators = style === 'projects' || style === 'home' ? 4 : 2;
    }

    /** Whether the name of this seed is one of the rare odd names (needs JSON escapes, defeats some Borg patterns). */
    isOdd (seed: number): boolean { return this.oddLimit > 0 && hash32 (this.salt, seed, 77) < this.oddLimit; }

    /** Appends bytes up to the limit; a cut never splits a UTF-8 sequence. */
    private put (bytes: Uint8Array): void {
        const s = this.dst;
        let n = bytes.length;
        if (n > this.limit - this.len) {
            n = this.limit - this.len;
            while (n > 0 && ((bytes[n] ?? 0) & 0xc0) === 0x80) n--;
        }
        for (let i = 0; i < n; i++) s[this.len++] = bytes[i] ?? 0;
    }
    private putByte (byte: number): void { if (this.len < this.limit) this.dst[this.len++] = byte; }
    /** Zero-padded decimal digits (value < 2^31); written backwards, then cut at the limit. */
    private putDigits (value: number, digits: number): void {
        const s = this.dst;
        let v = value | 0;
        for (let i = this.len + digits - 1; i >= this.len; i--) {
            const q = (v / 10) | 0;
            s[i] = 48 + v - q * 10;
            v = q;
        }
        this.len = Math.min (this.len + digits, this.limit);
    }
    private putChars (table: Uint8Array, count: number): void {
        for (let i = 0; i < count; i++) this.putByte (table[this.rng.below (table.length)] ?? 120);
    }
    private putWord (words: readonly Uint8Array[]): void { this.put (wordAt (words, this.rng.u32 ())); }
    /** Puts a multi-byte UTF-8 character only if it fits completely, an ASCII letter otherwise. */
    private putUtf8 (char: Uint8Array): void {
        if (this.len + char.length <= this.limit) this.put (char);
        else this.putByte (LOWER[this.rng.below (26)] ?? 120);
    }

    /** Fills scratch[0, len) with the raw UTF-8 bytes of the name and returns len. */
    raw (type: number, seed: number, len: number): number {
        this.fill (this.scratch, 0, type, seed, len);
        return len;
    }

    /** Generates the raw UTF-8 bytes of a name into dst[base, base + len). */
    private fill (dst: Uint8Array, base: number, type: number, seed: number, len: number): void {
        const rng = this.rng;
        rng.reset (mix32 ((seed ^ (this.typeSalt[type] ?? 0)) >>> 0));
        this.dst = dst;
        this.len = base;
        let ext: Uint8Array | undefined;
        if (type === TYPE_FILE) {
            const table = this.extensions;
            if (table !== undefined && (this.style !== 'home' || rng.below (4) !== 0)) {
                const candidate = wordAt (table, rng.u32 ());
                if (candidate.length + 2 <= len) ext = candidate;
            }
        }
        this.limit = base + len - (ext?.length ?? 0);
        // Repeat the style's pattern until the name is long enough; the last part is cut at the limit.
        for (let round = 0; this.len < this.limit; round++) {
            if (round > 0) this.putByte (SEPARATORS[rng.below (this.separators)] ?? 95);
            this.pattern (type, round);
        }
        if (ext !== undefined) {
            this.limit = base + len;
            this.put (ext);
        }
        this.repair (dst, base, len, type);
    }

    private pattern (type: number, round: number): void {
        const rng = this.rng;
        switch (this.style) {
        case 'research':
            if (round === 0 && type !== TYPE_DIR) {
                this.putDigits (2014 + rng.below (12), 4); this.putByte (45);
                this.putDigits (1 + rng.below (12), 2); this.putByte (45);
                this.putDigits (1 + rng.below (28), 2); this.putByte (95);
                this.putWord (RESEARCH_WORDS); this.put (RUN); this.putDigits (rng.below (100000), 5);
            } else if (rng.below (3) === 0) {
                this.putWord (RESEARCH_WORDS); this.putByte (45); this.putDigits (rng.below (10000), 4);
            } else {
                this.putWord (RESEARCH_WORDS);
            }
            break;
        case 'projects': {
            const words = 1 + rng.below (3);
            for (let i = 0; i < words; i++) {
                const word = wordAt (PROJECT_WORDS, rng.u32 ());
                const lower = rng.below (3) === 0;
                for (let j = 0; j < word.length; j++) {
                    const byte = word[j] ?? 120;
                    this.putByte (lower && byte >= 65 && byte <= 90 ? byte + 32 : byte);
                }
            }
            const variant = rng.below (6);
            if (variant === 0) { this.put (VERSION); this.putDigits (1 + rng.below (9), 1); }
            else if (variant === 1) { this.put (PAREN); this.putDigits (1 + rng.below (9), 1); this.putByte (41); }
            else if (variant === 2) { this.putByte (45); this.putDigits (rng.below (10000), 4); }
            break;
        }
        case 'home': {
            const kind = rng.below (10);
            if (round === 0 && kind === 0) { this.putByte (46); this.putWord (HOME_WORDS); }
            else if (kind <= 2) this.putChars (HEX, 8 + rng.below (32));
            else if (kind <= 4) {
                const n = 2 + rng.below (8);
                for (let i = 0; i < n; i++) this.putUtf8 (wordAt (HOME_CHARS, rng.u32 ()));
            } else if (kind <= 5) this.putChars (ALNUM, 3 + rng.below (12));
            else this.putWord (HOME_WORDS);
            break;
        }
        case 'mail':
            if (type === TYPE_DIR) {
                if (rng.below (2) === 0) this.putWord (MAIL_DIRS);
                else { this.putChars (LOWER, 1 + rng.below (8)); this.putByte (46); this.putChars (LOWER, 2 + rng.below (8)); }
            } else if (round === 0) {
                // Maildir: time.MmicrosPpidQdelivery.host:2,flags
                this.putDigits (1_300_000_000 + rng.below (480_000_000), 10); this.put (MAILDIR_M);
                this.putDigits (rng.below (1_000_000), 6); this.putByte (80); this.putDigits (rng.below (100_000), 5);
                this.putByte (81); this.putDigits (rng.below (10_000), 4); this.putByte (46);
                this.putWord (MAIL_HOSTS); this.putDigits (rng.below (100), 2); this.putByte (46); this.putWord (MAIL_HOSTS);
                this.put (MAILDIR_INFO); this.putChars (MAILDIR_FLAGS, 1 + rng.below (3));
            } else {
                this.putWord (MAIL_HOSTS);
            }
            break;
        }
    }

    /** Valid single path component: never '.', '..', no NUL or '/', no accidental leading/trailing whitespace. */
    private repair (s: Uint8Array, base: number, len: number, type: number): void {
        const last = base + len - 1;
        if (s[base] === 32) s[base] = 95;
        if (s[last] === 32) s[last] = 95;
        if (s[last] === 46 && type === TYPE_DIR) s[last] = 95;
        if (len <= 2 && s[base] === 46 && (len === 1 || s[base + 1] === 46)) s[last] = 120;
    }

    /** Writes one of the odd variants over a raw name of at least two bytes (only for odd seeds). */
    private oddify (seed: number, len: number): void {
        if (len < 2) return;
        const s = this.scratch;
        const variant = ODD[hash32 (this.salt, seed, 78) % ODD.length];
        // Keep UTF-8 valid: overwrite one ASCII byte only (multi-byte sequences are left alone).
        const at = variant === 'trailing space' ? len - 1 : Math.max (1, Math.floor (len / 2));
        if ((s[at] ?? 0) >= 0x80) return;
        s[at] = variant === 'trailing space' ? 32 : variant === 'line break' ? 10 : variant === 'tab' ? 9 : variant === 'quote' ? 34 : 92;
    }

    /** Writes the JSON string content (without quotes) of the name to buf at pos; returns the new position. */
    write (buf: Uint8Array, pos: number, type: number, seed: number, len: number): number {
        if (this.oddLimit > 0 && this.isOdd (seed)) {
            this.raw (type, seed, len);
            this.oddify (seed, len);
            return escapeJson (this.scratch, len, buf, pos);
        }
        // Ordinary names need no escapes: generate them in place. (Digits may run a few bytes past the
        // name; buf must have that slack, which listing chunks and path buffers have.)
        this.fill (buf, pos, type, seed, len);
        return pos + len;
    }

    /** The name as a string (for change lists, truth files and materialized trees). */
    name (type: number, seed: number, len: number): string {
        this.raw (type, seed, len);
        if (this.oddLimit > 0 && this.isOdd (seed)) this.oddify (seed, len);
        return Buffer.from (this.scratch.buffer, this.scratch.byteOffset, len).toString ('utf8');
    }

    /** Fills scratch with the raw name and returns a view (valid until the next call), for equality checks. */
    view (type: number, seed: number, len: number): Uint8Array {
        this.raw (type, seed, len);
        if (this.oddLimit > 0 && this.isOdd (seed)) this.oddify (seed, len);
        return this.scratch.subarray (0, len);
    }

    /** Writes a symlink target of exactly len ASCII bytes (relative paths into shared trees). */
    writeLink (buf: Uint8Array, pos: number, seed: number, len: number): number {
        const rng = this.rng;
        rng.reset (hash32 (this.salt, seed, 99));
        let p = pos;
        const end = pos + len;
        const up = rng.below (4);
        for (let i = 0; i < up && p + 3 <= end; i++) { buf[p++] = 46; buf[p++] = 46; buf[p++] = 47; }
        while (p < end) {
            const word = wordAt (LINK_WORDS, rng.u32 ());
            for (let i = 0; i < word.length && p < end; i++) buf[p++] = word[i] ?? 120;
            if (p < end - 1) buf[p++] = rng.below (3) === 0 ? 45 : 47;
        }
        // A link target must not end with '/' only for readability; Borg stores it verbatim either way.
        if (len > 1 && buf[end - 1] === 47) buf[end - 1] = 120;
        if (len === 1 && buf[pos] === 47) buf[pos] = 120;
        return end;
    }

    /** A symlink target as a string. */
    link (seed: number, len: number): string {
        const buf = Buffer.alloc (len);
        this.writeLink (buf, 0, seed, len);
        return buf.toString ('latin1');
    }
}

/** The mode string of an entry; stable for a name seed. */
export function modeBytes (type: number, seed: number): Uint8Array {
    if (type === TYPE_LINK) return LINK_MODE;
    const table = type === TYPE_DIR ? DIR_MODES : FILE_MODES;
    return wordAt (table, (seed >>> 20) % table.length);
}

/** Calls fn for every (type, mode) combination with the index modeIndex () returns for it. */
export function forEachMode (fn: (index: number, type: number, mode: Uint8Array) => void): void {
    FILE_MODES.forEach ((m, i) => { fn (i, TYPE_FILE, m); });
    fn (FILE_MODES.length, TYPE_LINK, LINK_MODE);
    DIR_MODES.forEach ((m, i) => { fn (FILE_MODES.length + 1 + i, TYPE_DIR, m); });
}
/** Index of the mode of an entry among all modes (for per-mode precomputed line prefixes). */
export function modeIndex (type: number, seed: number): number {
    if (type === TYPE_FILE) return (seed >>> 20) % FILE_MODES.length;
    if (type === TYPE_LINK) return FILE_MODES.length;
    return FILE_MODES.length + 1 + (seed >>> 20) % DIR_MODES.length;
}
/** The mode string of an entry as text. */
export function mode (type: number, seed: number): string { return Buffer.from (modeBytes (type, seed)).toString ('latin1'); }

/** JSON-escapes raw UTF-8 bytes (quotes, backslashes, control characters) into buf; returns the new position. */
export function escapeJson (raw: Uint8Array, len: number, buf: Uint8Array, pos: number): number {
    let p = pos;
    for (let i = 0; i < len; i++) {
        const byte = raw[i] ?? 0;
        if (byte === 34 || byte === 92) { buf[p++] = 92; buf[p++] = byte; }
        else if (byte < 32) {
            buf[p++] = 92;
            if (byte === 10) buf[p++] = 110;
            else if (byte === 9) buf[p++] = 116;
            else if (byte === 13) buf[p++] = 114;
            else { buf[p++] = 117; buf[p++] = 48; buf[p++] = 48; buf[p++] = HEX_JSON[byte >> 4] ?? 48; buf[p++] = HEX_JSON[byte & 15] ?? 48; }
        } else buf[p++] = byte;
    }
    return p;
}
