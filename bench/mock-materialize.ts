// --materialize: keeps a real directory tree equal to the current archive, so that `borg create` between
// archives produces what the generator lists (§6.9). Meant for the small S2 profile (sizes capped at 4 KiB).
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ChangeRecord } from './mock-listing';

function modeBits (mode: string): number {
    let bits = 0;
    for (let i = 1; i < 10; i++) if (mode[i] !== '-') bits |= 1 << (9 - i);
    return bits;
}

/** Applies listing lines or change records to a directory. */
export class Materializer {
    constructor (readonly dir: string) {}

    /** Creates the tree of a listing from scratch (archive 1); `root` is the listing's top directory. */
    initial (root: string, records: Iterable<ChangeRecord>): number {
        fs.rmSync (path.join (this.dir, root), { recursive: true, force: true });
        let n = 0;
        for (const record of records) { this.apply (record); n++; }
        return n;
    }

    /** Applies one change record; deleted directories go with their contents. */
    apply (record: ChangeRecord): void {
        const file = path.join (this.dir, record.path);
        if (record.op === 'delete') {
            fs.rmSync (file, { recursive: true, force: true });
            return;
        }
        const seconds = Date.parse ((record.isomtime ?? '') + 'Z') / 1000;
        const bits = modeBits (record.mode ?? '');
        if (record.type === 'd') {
            if (!fs.existsSync (file)) fs.mkdirSync (file);
            fs.chmodSync (file, bits);
        } else if (record.type === 'l') {
            if (record.op === 'modify') fs.rmSync (file, { force: true });
            fs.symlinkSync (record.linktarget ?? '', file);
            fs.lutimesSync (file, seconds, seconds);
        } else {
            const size = record.size ?? 0;
            // Content does not matter for the index; it only has to have the listed size.
            fs.writeFileSync (file, Buffer.alloc (size, size & 0xff), { mode: 0o600 });
            fs.chmodSync (file, bits);
            fs.utimesSync (file, seconds, seconds);
        }
    }
}

/** Parses listing JSON lines into add records. */
export function* listingRecords (chunks: Iterable<Uint8Array>): Generator<ChangeRecord> {
    const decoder = new StringDecoder ('utf8');
    let rest = '';
    for (const chunk of chunks) {
        const lines = (rest + decoder.write (Buffer.from (chunk.buffer, chunk.byteOffset, chunk.byteLength))).split ('\n');
        rest = lines.pop () ?? '';
        for (const line of lines) if (line !== '') yield { op: 'add', ...(JSON.parse (line) as Omit<ChangeRecord, 'op'>) };
    }
    if (rest !== '') yield { op: 'add', ...(JSON.parse (rest) as Omit<ChangeRecord, 'op'>) };
}
