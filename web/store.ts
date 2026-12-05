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
    private olderLoaded = false;
    private overviewTimer?: number;
    private configWanted = false;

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

    async reload (): Promise<void> {
        if (this.configWanted) void this.loadConfig ();
        try {
            const [status, overview, jobs] = await Promise.all ([json<Status> ('/api/status'), json<Overview> ('/api/overview'),
                json<Job[]> ('/api/jobs?limit=' + String (JOB_PAGE))]);
            this.status = status;
            this.overview = overview;
            this.error = undefined;
            // The first page holds the newest jobs and every active one; older pages, once loaded, stay.
            const oldest = jobs[0]?.queuedAt;
            for (const [id, job] of this.jobs) {
                if (oldest === undefined || job.queuedAt >= oldest || activeState (job.state)) this.jobs.delete (id);
            }
            for (const job of jobs) this.jobs.set (job.id, job);
            if (!this.olderLoaded) this.moreJobs = jobs.length >= JOB_PAGE;
        } catch (error) {
            this.error = error instanceof Error ? error.message : 'Cannot load the status.';
            throw error;
        } finally { this.changed (); }
    }
    /** Loads the configuration now and again after every change of it. */
    async loadConfig (): Promise<void> {
        this.configWanted = true;
        try {
            this.config = await json<AdminConfig> ('/api/admin/config');
            this.configError = undefined;
        } catch (error) {
            this.configError = error instanceof Error ? error.message : 'Cannot load the configuration.';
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
        const oldest = this.sortedJobs ()[0];
        if (!oldest || this.loadingJobs) return;
        this.loadingJobs = true;
        this.changed ();
        try {
            const jobs = await json<Job[]> ('/api/jobs?limit=' + String (JOB_PAGE) + '&before=' + encodeURIComponent (oldest.queuedAt));
            for (const job of jobs) if (!this.jobs.has (job.id)) this.jobs.set (job.id, job);
            this.olderLoaded = true;
            this.moreJobs = jobs.length >= JOB_PAGE;
        } finally {
            this.loadingJobs = false;
            this.changed ();
        }
    }
    private reloadOverviewSoon (): void {
        window.clearTimeout (this.overviewTimer);
        this.overviewTimer = window.setTimeout (() => {
            json<Overview> ('/api/overview').then (overview => { this.overview = overview; this.changed (); }).catch (() => {});
        }, OVERVIEW_DELAY_MS);
    }

    apply<K extends keyof EventMap> (type: K, data: EventMap[K]): void {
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
            if (!job) return;
            this.jobs.set (job.id, { ...job, progress: event.data.progress });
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
        case 'config':
            // A change of the own user changes what may be seen: start over.
            if (event.data.changes.some (change => change.collection === 'users' && change.id === this.user.id)) {
                void json<User> ('/api/session').then (user => {
                    this.user = user;
                    this.jobs.clear ();
                    this.olderLoaded = false;
                    return this.reload ();
                }).catch (() => {});
            } else void this.reload ().catch (() => {});
            return;
        }
        this.changed ();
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
