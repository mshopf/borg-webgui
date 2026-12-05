// What every view shows about the server: the signed-in user, the overview, the browsable trees and the
// jobs, kept current by the event stream.
import { json } from './api.js';
import { mayOperate } from './access.js';
import { liveUpdates } from './events.js';
import type { AdminConfig } from './config-model.js';
import type { EventMap } from './events.js';
import type { Job, Overview, Status, User } from './types.js';

/** Jobs per page of `/api/jobs`. */
export const JOB_PAGE = 100;
/** Job changes reload the overview (its strips, attention list, restores) once they rest this long. */
export const OVERVIEW_DELAY_MS = 1000;

function byQueued (a: Job, b: Job): number { return a.queuedAt < b.queuedAt ? -1 : a.queuedAt > b.queuedAt ? 1 : 0; }
export function activeState (state: Job['state']): boolean { return state === 'queued' || state === 'waiting' || state === 'running'; }
/** What a user may see and do; caches loaded under other rights are dropped when it changes. */
function rights (user: User): string {
    const access = user.admin ? [] : Object.entries (user.access).filter (([, level]) => level !== 'none').sort (([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return JSON.stringify ([user.enabled, user.admin, access]);
}

type Recorded = [keyof EventMap, unknown];

export class LiveStore {
    status?: Status;
    overview?: Overview;
    /** Why the last snapshot failed, while there is none. */
    error?: string;
    /** The configuration (administrators), once a view asked for it; kept current from then on. */
    config?: AdminConfig;
    configError?: string;
    /** Jobs of every kind by ID. */
    readonly jobs = new Map<string, Job> ();
    /** More jobs exist before the oldest loaded one. */
    moreJobs = false;
    loadingJobs = false;
    /** Bumped on every change. */
    version = 0;
    private listeners = new Set<() => void> ();
    private stopEvents?: () => void;
    /**
     * Where the loaded history of jobs begins: the `before` of the next older page; null once nothing
     * older exists, undefined before the first snapshot. Active jobs that the server adds to the first
     * page, and jobs from events, do not move it.
     */
    private historyFrom?: string | null;
    private overviewTimer?: number;
    private configWanted = false;
    // Each kind of request counts its requests: only the answer to the newest one is used.
    private snapshots = 0;
    private overviews = 0;
    private configs = 0;
    /** Events of every request in flight, applied again after its answer (which may predate them). */
    private recorders = new Set<Recorded[]> ();

    constructor (public user: User) {}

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
        window.clearTimeout (this.overviewTimer);
    }
    /** Collects the events that arrive until `done` is called with the answer to a request. */
    private record (): { events: Recorded[]; done: () => void } {
        const events: Recorded[] = [];
        this.recorders.add (events);
        return { events, done: () => { this.recorders.delete (events); } };
    }
    /** Applies recorded job and schedule events again after a snapshot that may predate them. */
    private replay (events: Recorded[]): void {
        for (const [type, data] of events) if (type !== 'config') this.update (type, data as EventMap[typeof type]);
    }

    /** The session, status, overview and first page of jobs; on every (re)connect of the event stream. */
    async reload (): Promise<void> {
        const sequence = ++this.snapshots, overviewSequence = ++this.overviews;
        const recording = this.record ();
        if (this.configWanted) void this.loadConfig ();
        try {
            const [user, status, overview, jobs] = await Promise.all ([json<User> ('/api/session'), json<Status> ('/api/status'), json<Overview> ('/api/overview'),
                json<Job[]> ('/api/jobs?limit=' + String (JOB_PAGE))]);
            if (sequence !== this.snapshots) return;
            this.adopt (user);
            this.status = status;
            if (overviewSequence === this.overviews) this.overview = overview;
            this.error = undefined;
            this.firstPage (jobs);
            this.replay (recording.events);
        } catch (error) {
            if (sequence !== this.snapshots) return;
            this.error = error instanceof Error ? error.message : 'Cannot load the status.';
            throw error;
        } finally {
            recording.done ();
            if (sequence === this.snapshots) this.changed ();
        }
    }
    /** A changed user: when the rights changed, what was loaded under the old ones goes. */
    private adopt (user: User): void {
        const changed = rights (user) !== rights (this.user);
        this.user = user;
        if (!changed) return;
        this.jobs.clear ();
        this.historyFrom = undefined;
        this.configs++;
        this.config = undefined;
        this.configError = undefined;
        if (!user.admin) this.configWanted = false;
        else if (this.configWanted) void this.loadConfig ();
    }
    /** The newest jobs, every job queued at the same time as the oldest of them, and every active one. */
    private firstPage (jobs: Job[]): void {
        const sorted = [...jobs].sort (byQueued);
        // The oldest of the newest JOB_PAGE: older ones in the answer are active jobs the server added.
        const cut = sorted.length >= JOB_PAGE ? sorted[sorted.length - JOB_PAGE]?.queuedAt ?? null : null;
        const from = this.historyFrom;
        for (const [id, job] of this.jobs) {
            // Loaded older pages stay; everything else comes again with this page.
            const history = cut !== null && job.queuedAt < cut && from !== undefined && (from === null || job.queuedAt >= from);
            if (!history) this.jobs.delete (id);
        }
        for (const job of sorted) this.jobs.set (job.id, job);
        this.historyFrom = cut === null ? null : from === undefined ? cut : from === null || from < cut ? from : cut;
        this.moreJobs = this.historyFrom !== null;
    }
    /** Loads the configuration now and again after every change of it. */
    async loadConfig (): Promise<void> {
        this.configWanted = true;
        await this.refreshConfig ().catch (() => {});
    }
    /**
     * The configuration as stored now, kept as `config`; throws when it cannot be loaded. `use` gets it
     * before the views see it, so an editor can take it as its new base in the same render.
     */
    async refreshConfig (use?: (config: AdminConfig) => void): Promise<AdminConfig> {
        const sequence = ++this.configs;
        try {
            const config = await json<AdminConfig> ('/api/admin/config');
            use?.(config);
            if (sequence === this.configs) { this.config = config; this.configError = undefined; }
            return config;
        } catch (error) {
            if (sequence === this.configs) this.configError = error instanceof Error ? error.message : 'Cannot load the configuration.';
            throw error;
        } finally { this.changed (); }
    }
    /** Puts a saved object into the configuration at once; the event of the change reloads it later. */
    saved<K extends 'sources' | 'repositories' | 'credentials' | 'users'> (collection: K, object: AdminConfig[K][number] | { id: string }, removed = false): void {
        const config = this.config;
        if (!config) return;
        const list = config[collection] as { id: string }[];
        const others = list.filter (item => item.id !== object.id);
        const next = removed ? others : list.some (item => item.id === object.id) ? list.map (item => item.id === object.id ? object : item) : [...list, object];
        this.config = { ...config, [collection]: next };
        this.changed ();
    }
    /** Puts saved settings into the configuration at once. */
    savedSettings (settings: AdminConfig['settings']): void {
        if (!this.config) return;
        this.config = { ...this.config, settings };
        this.changed ();
    }
    /** The next page of older jobs. */
    async loadOlderJobs (): Promise<void> {
        const before = this.historyFrom;
        if (typeof before !== 'string' || this.loadingJobs) return;
        this.loadingJobs = true;
        this.changed ();
        try {
            const jobs = await json<Job[]> ('/api/jobs?limit=' + String (JOB_PAGE) + '&before=' + encodeURIComponent (before));
            // A snapshot under other rights started over meanwhile.
            if (this.historyFrom !== before) return;
            for (const job of jobs) if (!this.jobs.has (job.id)) this.jobs.set (job.id, job);
            // The server keeps every job of the oldest time it sends, so that time continues without gaps.
            this.historyFrom = jobs.length >= JOB_PAGE ? [...jobs].sort (byQueued)[0]?.queuedAt ?? null : null;
            this.moreJobs = this.historyFrom !== null;
        } finally {
            this.loadingJobs = false;
            this.changed ();
        }
    }
    private reloadOverviewSoon (): void {
        window.clearTimeout (this.overviewTimer);
        this.overviewTimer = window.setTimeout (() => {
            const sequence = ++this.overviews;
            const recording = this.record ();
            json<Overview> ('/api/overview').then (overview => {
                if (sequence !== this.overviews) return;
                this.overview = overview;
                this.replay (recording.events.filter (([type]) => type === 'schedule'));
                this.changed ();
            }).catch (() => {}).finally (recording.done);
        }, OVERVIEW_DELAY_MS);
    }

    apply<K extends keyof EventMap> (type: K, data: EventMap[K]): void {
        for (const events of this.recorders) events.push ([type, data]);
        if (type === 'config') {
            // A change of the own user may change what may be seen; the snapshot brings the session too.
            void this.reload ().catch (() => {});
            return;
        }
        this.update (type, data);
        this.changed ();
    }
    private update<K extends keyof EventMap> (type: K, data: EventMap[K]): void {
        const event = { type, data } as { [T in keyof EventMap]: { type: T; data: EventMap[T] } }[keyof EventMap];
        switch (event.type) {
        case 'job': {
            const job = event.data.job;
            const known = this.jobs.get (job.id);
            this.jobs.set (job.id, { ...job, canOperate: known?.canOperate ?? mayOperate (this.user, job) });
            if (known?.state !== job.state) this.reloadOverviewSoon ();
            break;
        }
        case 'progress': {
            const job = this.jobs.get (event.data.id);
            if (job) this.jobs.set (job.id, { ...job, progress: event.data.progress });
            break;
        }
        case 'schedule': {
            const overview = this.overview;
            if (!overview) return;
            const next = event.data.nextRuns;
            this.overview = { ...overview, sources: overview.sources.map (source => ({ ...source,
                destinations: source.destinations.map (destination => Object.hasOwn (next, destination.id) ? { ...destination, nextRun: next[destination.id] ?? null } : destination) })) };
            break;
        }
        case 'config': break;
        }
    }

    /** Jobs oldest first. */
    sortedJobs (): Job[] { return [...this.jobs.values ()].sort (byQueued); }
    restoreByHandle (handle: string): Job | undefined {
        for (const job of this.jobs.values ()) if (job.restore?.handle === handle) return job;
        return undefined;
    }
    /** The newest backup or index job of a destination: the overview's, or a newer one from events. */
    latestJob (destinationId: string, known: Job | null): Job | undefined {
        let latest = known ? this.jobs.get (known.id) ?? known : undefined;
        for (const job of this.jobs.values ()) {
            if (job.destinationId === destinationId && (job.kind === 'backup' || job.kind === 'index') && (!latest || job.queuedAt > latest.queuedAt)) latest = job;
        }
        return latest;
    }
    /** Jobs that hold or wait for a repository, and jobs queued behind them. */
    activity (): { running: number; queued: number } {
        let running = 0, queued = 0;
        for (const job of this.jobs.values ()) {
            if (job.state === 'running') running++;
            else if (job.state === 'queued' || job.state === 'waiting') queued++;
        }
        return { running, queued };
    }
    /** "File server" and "Local array" for a job: its own names, or the overview's (repository jobs: the repository's name). */
    names (job: Job): { source?: string; destination?: string } {
        if (job.kind === 'initialize' || job.kind === 'check' || job.kind === 'compact') {
            const repository = this.overview?.repositories?.find (item => item.id === job.repositoryId);
            return { destination: repository?.name ?? job.repositoryId };
        }
        for (const source of this.overview?.sources ?? []) {
            const destination = source.destinations.find (item => item.id === job.destinationId);
            if (destination) return { source: job.sourceName ?? source.name, destination: job.destinationName ?? destination.name };
        }
        if (job.kind === 'cleanup') return { source: job.sourceName ?? this.overview?.sources.find (source => source.id === job.sourceId)?.name ?? job.sourceId };
        return { source: job.sourceName, destination: job.destinationName ?? job.destinationId };
    }
}
