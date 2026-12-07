/** Opens index files of any format by their content. */
import fs from 'node:fs';
import { BotReader } from './bot-reader';
import { isSqliteHeader } from './sqlite-schema';
import { SqliteReader } from './sqlite-reader';
import type { IndexFormat, IndexReader } from './types';

/** The format of an existing index file (from its first bytes), or `null` if it is neither. */
export function detectFormat (file: string): IndexFormat | null {
    const header = Buffer.alloc (16);
    const fd = fs.openSync (file, 'r');
    try { fs.readSync (fd, header, 0, 16, 0); }
    finally { fs.closeSync (fd); }
    if (isSqliteHeader (header)) return 'sqlite';
    const magic = header.subarray (0, 4).toString ('latin1');
    return magic === 'bOt0' || magic === 'bOt1' ? 'bot' : null;
}

/** Opens a reader for an index file; the format is detected unless given. */
export async function openReader (file: string, format: IndexFormat | null = null, maxCacheEntries = 0): Promise<IndexReader> {
    if (!fs.existsSync (file)) throw Error (file + ': no such index file');
    const actual = format ?? detectFormat (file);
    if (actual === 'sqlite') return SqliteReader.open (file);
    if (actual === 'bot') return BotReader.open (file, maxCacheEntries);
    throw Error (file + ' is not a restore index');
}
