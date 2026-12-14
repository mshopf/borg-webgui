import { promises as fs } from 'node:fs';
import path from 'node:path';
import { normalizeRepository } from './backup-repository';

/** Borg takes an exclusive repository lock for writes (create, prune, compact, init) and a shared one for reads. */
export type LockMode = 'shared' | 'exclusive';
export interface LockParty { owner: string; mode: LockMode; since: number }
export interface LockState { repository: string; holders: LockParty[]; waiting: LockParty[] }
export type Release = () => void;

interface Waiter extends LockParty { start: () => void }

/**
 * A first-come, first-served readers/writer lock for one repository. A waiting writer blocks readers
 * that arrive after it, so pruning cannot starve behind a stream of restores and a restore cannot
 * starve behind consecutive backups.
 */
class RepositoryLock {
    private readers = 0;
    private writer = false;
    private queue: Waiter[] = [];
    readonly holders: LockParty[] = [];
    constructor (readonly repository: string, private changed: () => void) {}

    get waiting (): LockParty[] { return this.queue.map (({ owner, mode, since }) => ({ owner, mode, since })); }
    get idle (): boolean { return this.holders.length === 0 && this.queue.length === 0; }

    acquire (mode: LockMode, owner: string, signal?: AbortSignal, onWait?: (holders: LockParty[]) => void): Promise<Release> {
        signal?.throwIfAborted ();
        return new Promise ((resolve, reject) => {
            const abort = () => {
                this.queue = this.queue.filter (item => item !== waiter);
                reject (signal?.reason instanceof Error ? signal.reason : Error ('Aborted'));
                this.pump ();
            };
            const waiter: Waiter = { owner, mode, since: Date.now (), start: () => {
                signal?.removeEventListener ('abort', abort);
                const party: LockParty = { owner, mode, since: Date.now () };
                if (mode === 'exclusive') this.writer = true; else this.readers++;
                this.holders.push (party);
                let released = false;
                resolve (() => {
                    if (released) return;
                    released = true;
                    if (mode === 'exclusive') this.writer = false; else this.readers--;
                    this.holders.splice (this.holders.indexOf (party), 1);
                    this.pump ();
                });
            } };
            signal?.addEventListener ('abort', abort, { once: true });
            this.queue.push (waiter);
            this.pump ();
            if (!onWait || !this.queue.includes (waiter)) return;
            // A failing report must not leave a waiter behind that would later hold the lock with nobody to release it.
            try { onWait ([...this.holders]); } catch (error) {
                signal?.removeEventListener ('abort', abort);
                this.queue = this.queue.filter (item => item !== waiter);
                reject (error instanceof Error ? error : Error (String (error)));
                this.pump ();
            }
        });
    }
    private pump (): void {
        for (let head = this.queue[0]; head && !this.writer && (head.mode === 'shared' || this.readers === 0); head = this.queue[0]) {
            this.queue.shift ();
            head.start ();
        }
        this.changed ();
    }
}

/**
 * Coordinates every Borg process this server starts, so they wait here (visibly) instead of inside
 * Borg's own lock. Borg's --lock-wait then only has to cover programs outside this server.
 */
export class RepositoryLocks {
    private locks = new Map<string, RepositoryLock> ();
    private listeners = new Set<() => void> ();

    private lock (repository: string): RepositoryLock {
        const key = normalizeRepository (repository);
        let lock = this.locks.get (key);
        if (!lock) {
            lock = new RepositoryLock (key, () => {
                if (lock?.idle) this.locks.delete (key);
                for (const listener of this.listeners) listener ();
            });
            this.locks.set (key, lock);
        }
        return lock;
    }
    /**
     * Wait for the repository; `onWait` is called once with the current holders when the request cannot
     * be granted immediately, so the caller can show why its job is delayed.
     */
    acquire (repository: string, mode: LockMode, owner: string, options: { signal?: AbortSignal; onWait?: (holders: LockParty[]) => void } = {}): Promise<Release> {
        return this.lock (repository).acquire (mode, owner, options.signal, options.onWait);
    }
    state (repository: string): LockState {
        const lock = this.locks.get (normalizeRepository (repository));
        return { repository: normalizeRepository (repository), holders: [...lock?.holders ?? []], waiting: lock?.waiting ?? [] };
    }
    states (): LockState[] {
        return [...this.locks.values ()].map (lock => ({ repository: lock.repository, holders: [...lock.holders], waiting: lock.waiting }));
    }
    onChange (listener: () => void): () => void {
        this.listeners.add (listener);
        return () => { this.listeners.delete (listener); };
    }
}

/** Human-readable reason for a delayed job, e.g. "backup Web to Local array (create archive)". */
export function describeHolders (holders: readonly LockParty[]): string {
    if (!holders.length) return 'jobs queued before this one';
    return [...new Set (holders.map (holder => holder.owner))].join (', ');
}

/** Borg 1.x reports a lock timeout as an error with this text, exit code 2. */
export function isLockTimeout (output: string): boolean {
    return /Failed to create\/acquire the lock|LockTimeout|lock\.exclusive.*timeout/i.test (output);
}

/**
 * Best effort: for a filesystem repository, name the process that holds Borg's own lock
 * (lock.roster lists [host, pid, thread] per mode). Remote repositories return undefined.
 */
export async function externalLockHolder (repository: string): Promise<string | undefined> {
    if (!path.isAbsolute (repository)) return undefined;
    try {
        const roster: unknown = JSON.parse (await fs.readFile (path.join (repository, 'lock.roster'), 'utf8'));
        if (typeof roster !== 'object' || roster === null) return undefined;
        const parties: string[] = [];
        for (const mode of ['exclusive', 'shared'] as const) {
            const list: unknown = (roster as Record<string, unknown>)[mode];
            if (!Array.isArray (list)) continue;
            for (const entry of list) {
                if (Array.isArray (entry) && typeof entry[0] === 'string') parties.push (mode + ' lock held by ' + entry[0] + (typeof entry[1] === 'number' ? ' process ' + String (entry[1]) : ''));
            }
        }
        return parties.length ? parties.join (', ') : undefined;
    } catch { return undefined; }
}
