import fs from 'node:fs';
import { promises as fs_p } from 'node:fs';
import type { Config, RestoreJob, StatusEntry } from './types';

const TAIL_BYTES = 1024 * 1024;

/**
 * Status lines from an external backup log (`borg_backup_log`). Reads only complete lines, follows
 * rotation/truncation by inode and size, and never re-reads a file that was renamed in place.
 */
export class LegacyLog {
    readonly entries: (StatusEntry | RestoreJob)[] = [];
    private position = 0;
    private inode?: number;
    private reading = false;
    private again = false;
    private watcher?: fs.FSWatcher;
    private closed = false;
    constructor (private config: () => Config) {}

    start (): void {
        if (!this.config ().borg_backup_log) return;
        this.watch ();
        this.schedule ();
    }
    close (): void { this.closed = true; this.watcher?.close (); }

    /** Drop the oldest finished entries; waiting and running restores are never removed. */
    trim (): void {
        let excess = this.entries.length - this.config ().max_status_entries;
        for (let index = 0; index < this.entries.length && excess > 0;) {
            const item = this.entries[index];
            if (item?.state === 'wait' || item?.state === 'run') { index++; continue; }
            this.entries.splice (index, 1);
            excess--;
        }
    }

    private watch (): void {
        this.watcher?.close ();
        this.watcher = undefined;
        const filename = this.config ().borg_backup_log;
        if (!filename || this.closed) return;
        try {
            this.watcher = fs.watch (filename, { persistent: false }, evt => {
                // A replaced file needs a new watcher; the position is re-validated by inode on read.
                if (evt === 'rename') this.watch ();
                this.schedule ();
            });
        } catch (error) {
            console.error ('Cannot watch ' + filename + ': ' + String (error));
            setTimeout (() => { this.watch (); this.schedule (); }, 5000).unref ();
        }
    }
    private schedule (): void {
        if (this.reading) { this.again = true; return; }
        this.reading = true;
        void (async () => {
            try {
                do { this.again = false; await this.read (); } while (this.again);
            } catch {
                setTimeout (() => { this.schedule (); }, 5000).unref ();
            } finally { this.reading = false; }
        }) ();
    }
    private async read (): Promise<void> {
        const filename = this.config ().borg_backup_log;
        if (!filename) return;
        const fh = await fs_p.open (filename);
        try {
            const { ino, size } = await fh.stat ();
            if (ino !== this.inode || size < this.position) { this.inode = ino; this.position = 0; }
            // Only the newest status entries are kept; do not load years of history into memory.
            if (size - this.position > TAIL_BYTES) this.position = size - TAIL_BYTES;
            if (size <= this.position) return;
            const buffer = Buffer.alloc (size - this.position);
            const { bytesRead } = await fh.read (buffer, 0, buffer.length, this.position);
            const end = buffer.lastIndexOf (0x0a, bytesRead - 1);
            if (end < 0) return;
            this.position += end + 1;
            for (const line of buffer.toString ('utf8', 0, end).split ('\n')) {
                if (line === '') continue;
                const error = /ERR/.test (line);
                this.entries.push ({ handle: null, state: error ? 'err' : 'backup', archive: 'system', short: error ? 'backup error' : 'backup done', info: line, tschedule: null, texecute: null, tfinish: null });
            }
            // Before the next await, so a status request never sees the untrimmed list.
            this.trim ();
        } finally { await fh.close (); }
    }
}
