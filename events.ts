import type { BackupProgress, Job } from './state-store';
import type { StatusEntry } from './types';

/** What changed; the event stream filters and shapes it per user, like the corresponding REST endpoint. */
export type BusEvent =
    | { type: 'job'; job: Job }
    | { type: 'progress'; id: string; target: string; progress: BackupProgress }
    | { type: 'schedule'; nextRuns: Record<string, string | null> }
    | { type: 'config'; revision: number }
    | { type: 'legacy'; entry: StatusEntry }
    /** Sessions ended: one session, or every session of a user except `keep`. Never sent to clients. */
    | { type: 'revoked'; session?: string; user?: string; keep?: string };

export type Listener = (event: BusEvent) => void;

/** In-process publish/subscribe between the stores and services and the open event streams. */
export class EventBus {
    private listeners = new Set<Listener> ();
    subscribe (listener: Listener): () => void {
        this.listeners.add (listener);
        return () => { this.listeners.delete (listener); };
    }
    /** A failing listener (e.g. a closed connection) must not stop the others or the caller. */
    emit (event: BusEvent): void {
        for (const listener of [...this.listeners]) {
            try { listener (event); } catch (error) { console.error ('Event listener failed', error); }
        }
    }
    get size (): number { return this.listeners.size; }
}
