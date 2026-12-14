import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';

/** Counters of a running `borg create`, from its `archive_progress` lines. */
export interface CreateProgress {
    files: number;
    originalBytes: number;
    compressedBytes: number;
    deduplicatedBytes: number;
    path: string;
    updatedAt: string;
}

// The line formats of `borg create --log-json --progress` (verified with Borg 1.2.4).
const time = z.number ().optional ();
const size = z.number ().int ().min (0).optional ();
const borgLine = z.discriminatedUnion ('type', [
    // While running: sizes, file count and current path; the last one only says `finished: true`.
    z.object ({ type: z.literal ('archive_progress'), time, finished: z.boolean (),
        original_size: size, compressed_size: size, deduplicated_size: size, nfiles: size, path: z.string ().optional () }),
    // Warnings and errors; errors such as a lock timeout carry a `msgid` ("LockTimeout").
    z.object ({ type: z.literal ('log_message'), time, levelname: z.string (), message: z.string (), msgid: z.string ().optional () }),
    // Steps like "Initializing cache transaction: Reading chunks"; the closing line has no message.
    z.object ({ type: z.literal ('progress_message'), time, message: z.string ().optional () }),
    z.object ({ type: z.literal ('progress_percent'), time, message: z.string ().optional (), msgid: z.string ().optional (), finished: z.boolean () }),
    z.object ({ type: z.literal ('file_status'), status: z.string (), path: z.string () })
]);

/** A stage boundary printed by the remote script of an SSH pull (hooks around `borg create`); `run` must match. */
const markerLine = z.strictObject ({ type: z.literal ('borg_webgui_stage'), run: z.string (), name: z.enum (['before-hook', 'after-hook']),
    event: z.enum (['start', 'end']), exitCode: z.number ().int ().nullable () });
export type StageMarker = z.infer<typeof markerLine>;

/** Decimal units, as Borg prints them: "38.4 GB". */
export function formatBytes (bytes: number): string {
    const units = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];
    let value = bytes, unit = 0;
    while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
    return (unit === 0 ? String (value) : value.toFixed (1)) + ' ' + String (units[unit]);
}
/** "1,214,331 files, 38.4 GB read, 2.1 GB new" */
export function progressSummary (progress: CreateProgress): string {
    return progress.files.toLocaleString ('en-US') + ' files, ' + formatBytes (progress.originalBytes) + ' read, ' + formatBytes (progress.deduplicatedBytes) + ' new';
}
/** HH:MM:SS in UTC, like the ISO times of the stage lines around it. */
function clock (milliseconds: number): string { return new Date (milliseconds).toISOString ().slice (11, 19); }

/**
 * Turns Borg's JSON stderr lines into readable log lines ("HH:MM:SS WARNING message"). Progress lines
 * become a summary line at most once a minute (and one when the archive is complete), and are reported
 * to `onProgress`. Lines that are not Borg JSON (ssh messages) are kept as they are.
 */
export class BorgLogFormatter {
    /** Borg reported a lock timeout (`msgid` "LockTimeout"). */
    lockTimeout = false;
    private decoder = new StringDecoder ('utf8');
    private carry = '';
    private progress?: CreateProgress;
    /** Borg time of the last summary line (or of the first progress line), and whether progress came since. */
    private summarized?: number;
    private unsummarized = false;
    private percentAt = new Map<string, number> ();
    constructor (private write: (text: string) => void, private onProgress: (progress: CreateProgress) => void = () => {}, private summaryMs = 60000,
        private marker?: { run: string; handle: (marker: StageMarker) => void }) {}

    readonly push = (chunk: Buffer): void => {
        this.carry += this.decoder.write (chunk);
        for (let end = this.carry.indexOf ('\n'); end >= 0; end = this.carry.indexOf ('\n')) {
            this.line (this.carry.slice (0, end));
            this.carry = this.carry.slice (end + 1);
        }
    };
    end (): void {
        this.carry += this.decoder.end ();
        if (this.carry) this.line (this.carry);
        this.carry = '';
        this.summary ();
    }

    private line (text: string): void {
        if (this.marker && text.startsWith ('{"type":"borg_webgui_stage"')) {
            const marker = markerLine.safeParse (this.json (text));
            if (marker.success && marker.data.run === this.marker.run) { this.marker.handle (marker.data); return; }
        }
        const parsed = text.startsWith ('{') ? borgLine.safeParse (this.json (text)) : undefined;
        if (!parsed?.success) { this.write (text + '\n'); return; }
        const line = parsed.data;
        if (line.type === 'file_status') { this.write (line.status + ' ' + line.path + '\n'); return; }
        const at = line.time === undefined ? Date.now () : Math.round (line.time * 1000);
        switch (line.type) {
        case 'archive_progress':
            if (line.finished) { this.summary (); return; }
            this.progress = { files: line.nfiles ?? 0, originalBytes: line.original_size ?? 0, compressedBytes: line.compressed_size ?? 0,
                deduplicatedBytes: line.deduplicated_size ?? 0, path: line.path ?? '', updatedAt: new Date (at).toISOString () };
            this.onProgress (this.progress);
            this.unsummarized = true;
            if (this.summarized === undefined) this.summarized = at;
            else if (at - this.summarized >= this.summaryMs) this.summary ();
            return;
        case 'log_message':
            if (line.msgid === 'LockTimeout') this.lockTimeout = true;
            this.write (clock (at) + ' ' + line.levelname + ' ' + line.message + '\n');
            return;
        case 'progress_message':
            if (line.message) this.write (clock (at) + ' ' + line.message + '\n');
            return;
        case 'progress_percent': {
            // Percentages arrive several times a second; keep one line a minute per operation.
            const key = line.msgid ?? '';
            const previous = this.percentAt.get (key);
            if (!line.message || line.finished || (previous !== undefined && at - previous < this.summaryMs)) return;
            this.percentAt.set (key, at);
            this.write (clock (at) + ' ' + line.message.trim () + '\n');
        }
        }
    }
    private json (text: string): unknown {
        try { return JSON.parse (text); } catch { return undefined; }
    }
    private summary (): void {
        if (!this.unsummarized || !this.progress) return;
        this.unsummarized = false;
        this.summarized = Date.parse (this.progress.updatedAt);
        this.write (clock (this.summarized) + ' ' + progressSummary (this.progress) + '\n');
    }
}
