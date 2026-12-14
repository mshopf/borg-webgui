// The server's event streams: `/api/events` for job, progress, schedule and configuration changes, and
// the log stream of one job.
import { request } from './api.js';
import type { BackupProgress, Job, JobKind, LogOutput } from './types.js';

export interface ConfigChange { collection: 'sources' | 'repositories' | 'credentials' | 'users' | 'settings'; id: string; revision: number | null }
export interface EventMap {
    job: { kind: JobKind; job: Job };
    progress: { id: string; destinationId: string; progress: BackupProgress };
    schedule: { nextRuns: Record<string, string | null> };
    config: { changes: ConfigChange[] };
}
export type EventHandler = <K extends keyof EventMap> (type: K, data: EventMap[K]) => void;
const eventTypes: readonly (keyof EventMap)[] = ['job', 'progress', 'schedule', 'config'];

/** A refused stream (signed out, server restarting) is opened again after this delay. */
export const RECONNECT_MS = 5000;
/** A slow safety refresh for anything an event could not describe. */
export const REFRESH_MS = 300000;

/**
 * Follows `/api/events`. `reload` loads a snapshot whenever the stream (re)connects; events that arrive
 * meanwhile are applied after it, in order. Returns a function that stops everything.
 */
export function liveUpdates (handle: EventHandler, reload: () => Promise<void>): () => void {
    let source: EventSource | undefined;
    let pending: [keyof EventMap, unknown][] | undefined;
    let retry: number | undefined;
    let stopped = false;
    const deliver = (type: keyof EventMap, data: unknown) => { handle (type, data as EventMap[typeof type]); };
    const refresh = () => reload ().catch (() => {});
    const connect = () => {
        const current = source = new window.EventSource ('/api/events');
        current.addEventListener ('open', () => {
            const queue: [keyof EventMap, unknown][] = pending = [];
            void refresh ().then (() => {
                if (pending !== queue) return;
                pending = undefined;
                for (const [type, data] of queue) deliver (type, data);
            });
        });
        for (const type of eventTypes) {
            current.addEventListener (type, event => {
                const data: unknown = JSON.parse ((event as MessageEvent<string>).data);
                if (pending) pending.push ([type, data]); else deliver (type, data);
            });
        }
        current.addEventListener ('error', () => {
            // The browser reconnects by itself unless the server refused the stream, e.g. after sign-out.
            if (current.readyState !== window.EventSource.CLOSED || stopped) return;
            void request ('/api/session').catch (() => {});
            retry = window.setTimeout (connect, RECONNECT_MS);
        });
    };
    connect ();
    const interval = window.setInterval (() => { if (!document.hidden) void refresh (); }, REFRESH_MS);
    return () => {
        stopped = true;
        source?.close ();
        window.clearTimeout (retry);
        window.clearInterval (interval);
    };
}

export interface LogHandlers {
    /** The last 64 KiB of the log; sent again after a reconnect. */
    output: (data: LogOutput) => void;
    append: (text: string) => void;
    /** The job has finished and the log is complete. */
    end: () => void;
}
/** Follows the log of a job until it has finished. */
export function followLog (url: string, handlers: LogHandlers): () => void {
    const source = new window.EventSource (url);
    const parse = (event: Event): unknown => JSON.parse ((event as MessageEvent<string>).data);
    source.addEventListener ('output', event => { handlers.output (parse (event) as LogOutput); });
    source.addEventListener ('append', event => { handlers.append ((parse (event) as { text: string }).text); });
    source.addEventListener ('end', () => { source.close (); handlers.end (); });
    return () => { source.close (); };
}
