// Files of the mock generator: atomic (temporary name + rename), optionally compressed, the --keep
// handshake with a consumer, and checkpoints.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { Writable } from 'node:stream';
import type { CheckpointJson, MockState } from './mock-state';

export type Compression = 'none' | 'gz' | 'zst';
export const COMPRESSIONS: readonly Compression[] = ['none', 'gz', 'zst'];

/** File suffix of a listing (".json", ".json.gz", ".json.zst"). */
export function listingSuffix (compress: Compression): string { return compress === 'none' ? '.json' : '.json.' + compress; }

/** Matches listing files of one space (not change lists, not temporary files). */
export function listingPattern (space: string): RegExp {
    return new RegExp ('^' + space + '-\\d{4}-\\d{2}-\\d{2}-\\d{6}\\.json(\\.gz|\\.zst)?$');
}

function compressor (compress: Compression): zlib.Gzip | zlib.ZstdCompress {
    // Fast levels and 1 MiB output chunks (the 16 KiB default costs a third of zstd's speed); zstd level 1
    // compresses listings about 4.5x at about 250 MB/s, level 3 only 5 % smaller at a third of the speed.
    // A 32 MiB write buffer lets encoding (main thread) and compression (thread pool) overlap.
    const options = { chunkSize: 1 << 20, writableHighWaterMark: 32 << 20 };
    return compress === 'gz' ? zlib.createGzip ({ ...options, level: 1 })
        : zlib.createZstdCompress ({ ...options, params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } });
}

/** Writes chunks to a writable stream, compressed or not, honoring backpressure. Returns the uncompressed bytes. */
async function pump (chunks: Iterable<Uint8Array>, compress: Compression, sink: Writable): Promise<number> {
    let bytes = 0;
    const head: Writable = compress === 'none' ? sink : compressor (compress);
    if (head !== sink) (head as zlib.Gzip).pipe (sink);
    for (const chunk of chunks) {
        bytes += chunk.length;
        if (!head.write (chunk)) await once (head, 'drain');
    }
    head.end ();
    await finished (sink);
    return bytes;
}

/**
 * Writes a file under a hidden temporary name and renames it when complete, so a consumer never reads a
 * partial file. Returns uncompressed and written byte counts.
 */
export async function writeAtomic (file: string, chunks: Iterable<Uint8Array>, compress: Compression): Promise<{ bytes: number; written: number }> {
    const temporary = path.join (path.dirname (file), '.' + path.basename (file) + '.tmp');
    let bytes = 0;
    if (compress === 'none') {
        const fd = fs.openSync (temporary, 'w', 0o644);
        try {
            for (const chunk of chunks) {
                for (let off = 0; off < chunk.length;) off += fs.writeSync (fd, chunk, off, chunk.length - off);
                bytes += chunk.length;
            }
        } finally { fs.closeSync (fd); }
    } else {
        bytes = await pump (chunks, compress, fs.createWriteStream (temporary, { mode: 0o644 }));
    }
    fs.renameSync (temporary, file);
    return { bytes, written: fs.statSync (file).size };
}

/** Consumes chunks without writing a file (for --throughput); compression still runs. */
export async function discard (chunks: Iterable<Uint8Array>, compress: Compression): Promise<{ bytes: number; written: number }> {
    if (compress === 'none') {
        let bytes = 0;
        for (const chunk of chunks) bytes += chunk.length;
        return { bytes, written: bytes };
    }
    let written = 0;
    const sink = new Writable ({ write (chunk: Buffer, _encoding, done) { written += chunk.length; done (); } });
    const bytes = await pump (chunks, compress, sink);
    return { bytes, written };
}

/** Waits until fewer than `keep` listing files of the space are in the directory (the consumer deletes them). */
export async function waitForRoom (dir: string, space: string, keep: number, pollMs = 200): Promise<void> {
    const pattern = listingPattern (space);
    for (;;) {
        const present = fs.readdirSync (dir).filter (name => pattern.test (name)).length;
        if (present < keep) return;
        await new Promise (resolve => { setTimeout (resolve, pollMs); });
    }
}

/** Options that must match for a checkpoint to be resumed. */
export interface CheckpointIdentity {
    space: string; seed: number; scale: number; changeScale: number; archives: number; sizeCap: number; truthSample: number;
}

const ARRAYS = ['parent', 'nameSeed', 'nameLen', 'sizeLo', 'sizeHi', 'mtime', 'kind', 'cls', 'dirEntry', 'dirDepth', 'childStart', 'children'];

/** Writes the state after an archive to DIR/ckpt-NNNNNN (atomically) and keeps the two newest checkpoints. */
export function saveCheckpoint (dir: string, state: MockState, identity: CheckpointIdentity): string {
    fs.mkdirSync (dir, { recursive: true, mode: 0o700 });
    const name = 'ckpt-' + String (state.archive).padStart (6, '0');
    const temporary = path.join (dir, '.' + name + '.tmp');
    fs.rmSync (temporary, { recursive: true, force: true });
    fs.mkdirSync (temporary, { mode: 0o700 });
    const { arrays, json } = state.snapshot ();
    for (const [key, array] of Object.entries (arrays)) {
        fs.writeFileSync (path.join (temporary, key + '.bin'), new Uint8Array (array.buffer, array.byteOffset, array.byteLength));
    }
    fs.writeFileSync (path.join (temporary, 'state.json'), JSON.stringify ({ identity, state: json }));
    const final = path.join (dir, name);
    fs.rmSync (final, { recursive: true, force: true });
    fs.renameSync (temporary, final);
    const all = fs.readdirSync (dir).filter (n => /^ckpt-\d{6}$/.test (n)).sort ();
    for (const old of all.slice (0, -2)) fs.rmSync (path.join (dir, old), { recursive: true, force: true });
    return final;
}

/** Restores the newest complete checkpoint into the state; returns its archive number, or 0 without one. */
export function loadCheckpoint (dir: string, state: MockState, identity: CheckpointIdentity): number {
    if (!fs.existsSync (dir)) return 0;
    const all = fs.readdirSync (dir).filter (n => /^ckpt-\d{6}$/.test (n)).sort ().reverse ();
    for (const name of all) {
        const file = path.join (dir, name, 'state.json');
        if (!fs.existsSync (file)) continue;
        const saved = JSON.parse (fs.readFileSync (file, 'utf8')) as { identity: CheckpointIdentity; state: CheckpointJson };
        const mismatch = (Object.keys (identity) as (keyof CheckpointIdentity)[]).filter (key => saved.identity[key] !== identity[key]);
        if (mismatch.length > 0) throw new Error (`checkpoint ${name} was written with other options: ${mismatch.join (', ')}`);
        const arrays: Record<string, Buffer> = {};
        for (const key of ARRAYS) arrays[key] = fs.readFileSync (path.join (dir, name, key + '.bin'));
        state.restore (arrays, saved.state);
        return saved.state.archive;
    }
    return 0;
}
