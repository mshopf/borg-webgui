// What every view shows about the server: the status snapshot, backup runs and restores, kept current
// by the event stream.
import { json } from './api.js';
import { liveUpdates } from './events.js';
import type { EventMap } from './events.js';
import type { BackupRun, Status, StatusEntry } from './types.js';

/** Runs per page of `/api/admin/runs`. */
export const RUN_PAGE = 100;
/** Legacy log lines kept between snapshots. */
const LEGACY_LIMIT = 200;

function byQueued (a: BackupRun, b: BackupRun): number { return a.queuedAt < b.queuedAt ? -1 : a.queuedAt > b.queuedAt ? 1 : 0; }

export class LiveStore {
    status?: Status;
    /** Why the last snapshot failed, while there is none. */
    error?: string;
    /** Backup and initialization runs by ID. */
    readonly runs = new Map<string, BackupRun> ();
    /** Restore jobs by ID. */
    readonly restores = new Map<string, StatusEntry> ();
    /** Lines of the legacy backup log (administrators). */
    legacy: StatusEntry[] = [];
    /** More runs exist before the oldest loaded one. */
    moreRuns = false;
    loadingRuns = false;
    /** Bumped on every change. */
    version = 0;
    private listeners = new Set<() => void> ();
    private stopEvents?: () => void;
    private olderLoaded = false;

    subscribe (listener: () => void): () => void {
        this.listeners.add (listener);
        return () => { this.listeners.delete (listener); };
    }
    private changed (): void {
        this.version++;
        for (const listener of [...this.listeners]) listener ();
    }
    start (): void {
        this.stopEvents ??= liveUpdates ((type, data) => { this.apply (type, data); }, () => this.reload ());
    }
    stop (): void {
        this.stopEvents?.();
        this.stopEvents = undefined;
    }

    async reload (): Promise<void> {
        try {
            const [status, runs] = await Promise.all ([json<Status> ('/api/status'), json<BackupRun[]> ('/api/admin/runs?limit=' + String (RUN_PAGE))]);
            this.status = status;
            this.error = undefined;
            for (const run of [...status.backupRuns, ...runs]) this.runs.set (run.id, run);
            // Older pages, once loaded, stay; only the first answer says whether there are any.
            if (!this.olderLoaded) this.moreRuns = runs.length >= RUN_PAGE;
            this.restores.clear ();
            this.legacy = [];
            for (const entry of status.state) {
                if (entry.id === null) this.legacy.push (entry); else this.restores.set (entry.id, entry);
            }
        } catch (error) {
            this.error = error instanceof Error ? error.message : 'Cannot load the status.';
            throw error;
        } finally { this.changed (); }
    }
    /** The next page of older runs. */
    async loadOlderRuns (): Promise<void> {
        const oldest = this.sortedRuns ()[0];
        if (!oldest || this.loadingRuns) return;
        this.loadingRuns = true;
        this.changed ();
        try {
            const runs = await json<BackupRun[]> ('/api/admin/runs?limit=' + String (RUN_PAGE) + '&before=' + encodeURIComponent (oldest.queuedAt));
            for (const run of runs) if (!this.runs.has (run.id)) this.runs.set (run.id, run);
            this.olderLoaded = true;
            this.moreRuns = runs.length >= RUN_PAGE;
        } finally {
            this.loadingRuns = false;
            this.changed ();
        }
    }

    apply<K extends keyof EventMap> (type: K, data: EventMap[K]): void {
        const event = { type, data } as { [T in keyof EventMap]: { type: T; data: EventMap[T] } }[keyof EventMap];
        switch (event.type) {
        case 'job':
            if (event.data.kind === 'restore') {
                if (event.data.restore.id !== null) this.restores.set (event.data.restore.id, event.data.restore);
            } else this.runs.set (event.data.run.id, event.data.run);
            break;
        case 'progress': {
            const run = this.runs.get (event.data.id);
            if (!run) return;
            this.runs.set (run.id, { ...run, progress: event.data.progress });
            break;
        }
        case 'schedule':
            if (!this.status) return;
            this.status = { ...this.status, scheduled: this.status.scheduled.map (backup => backup.id in event.data.nextRuns ? { ...backup, nextRun: event.data.nextRuns[backup.id] } : backup) };
            break;
        case 'config':
            void this.reload ().catch (() => {});
            return;
        case 'legacy':
            this.legacy = [...this.legacy, event.data.entry].slice (-LEGACY_LIMIT);
            break;
        }
        this.changed ();
    }

    /** Runs oldest first. */
    sortedRuns (): BackupRun[] { return [...this.runs.values ()].sort (byQueued); }
    restoreByHandle (handle: string): StatusEntry | undefined {
        for (const entry of this.restores.values ()) if (entry.handle === handle) return entry;
        return undefined;
    }
    /** Jobs that hold or wait for a repository, and jobs queued behind them. */
    activity (): { running: number; queued: number } {
        let running = 0, queued = 0;
        for (const run of this.runs.values ()) {
            if (run.state === 'running') running++;
            else if (run.state === 'queued' || run.state === 'waiting') queued++;
        }
        for (const entry of this.restores.values ()) {
            if (entry.state === 'run') running++;
            else if (entry.state === 'wait') queued++;
        }
        return { running, queued };
    }
}
