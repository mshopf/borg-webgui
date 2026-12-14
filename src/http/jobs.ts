import express from 'express';
import { promises as fs } from 'node:fs';
import { z } from 'zod';
import { idSchema } from '../config/management-schema';
import { REPOSITORY_KINDS, activeJob, jobKinds } from '../state/state-store';
import { jobLogFile } from './events';
import type { AccessControl } from '../auth/access-control';
import type { BackupService } from '../backup/backup-runtime';
import type { JobView } from '../state/job-view';
import type { ManagedUser } from '../config/management-schema';
import type { RestoreQueue } from '../restore/restore';
import type { Job, JobKind, StateStore } from '../state/state-store';

const count = z.string ().regex (/^\d+$/).transform (Number).pipe (z.number ().int ().min (1).max (500));
const kindList = z.string ().max (100).transform (value => value.split (',')).pipe (z.array (z.enum (jobKinds)).min (1));
/** `kind=backup,index`, `destination=ID` or `repository=ID`; the newest `limit` (default 100) jobs queued before `before`. */
const jobQuery = z.strictObject ({ kind: kindList.optional (), destination: idSchema.optional (), repository: idSchema.optional (), before: z.iso.datetime ().optional (), limit: count.default (100) })
    .refine (query => query.destination === undefined || query.repository === undefined, 'Filter by destination or by repository');

export interface JobDependencies {
    access: AccessControl;
    restores: RestoreQueue;
    service: BackupService;
    state: StateStore;
}
/** A job for one user: `canOperate` means the user may cancel it (while active) and read its log. */
export type UserJobView = JobView & { canOperate: boolean };

/** Jobs of every kind, run, cancel and log routes; each checks the job's source and kind. */
export function jobRoutes ({ access, restores, service, state }: JobDependencies): express.Router {
    const router = express.Router ();
    const view = (user: ManagedUser, job: Job): UserJobView => ({ ...service.present (job), canOperate: access.mayOperate (user, job) });
    const visible = (req: express.Request<{ id: string }>): { user: ManagedUser; job: Job } => {
        const user = access.principal (req);
        const job = state.job (req.params.id);
        // Jobs the user may not see do not exist for them.
        if (!job || !access.mayView (user, job)) throw Object.assign (Error ('Unknown job'), { status: 404 });
        return { user, job };
    };
    router.get ('/jobs', (req, res) => {
        const user = access.principal (req);
        const { kind, destination: destinationId, repository, before, limit } = jobQuery.parse (req.query);
        // Destination, repository and (cleanup) source IDs are all job targets, of different kinds.
        const destination = destinationId ?? repository;
        const scoped = (item: JobKind) => repository !== undefined ? REPOSITORY_KINDS.includes (item)
            : destinationId === undefined || (!REPOSITORY_KINDS.includes (item) && item !== 'cleanup');
        const kinds = (kind ?? [...jobKinds]).filter (scoped);
        const only = (targets: string[] | null) => destination === undefined ? targets : targets === null || targets.includes (destination) ? [destination] : [];
        // Each kind has its own rule; the newest `limit` of their union form the page.
        const classes: { kinds: JobKind[]; targets: string[] | null; requestedBy?: string }[] = user.admin
            ? [{ kinds, targets: only (null) }]
            : [{ kinds: kinds.filter (item => item === 'backup' || item === 'index'), targets: only (access.destinationsFor (user, 'browse')) },
                { kinds: kinds.filter (item => item === 'restore' || item === 'download'), targets: only (access.destinationsFor (user, 'restore')), requestedBy: user.id },
                // Cleanups belong to a source, not a destination.
                ...destination === undefined ? [{ kinds: kinds.filter (item => item === 'cleanup'), targets: access.sourcesFor (user, 'restore') }] : []];
        const found = new Map<string, Job> ();
        for (const query of classes) {
            if (!query.kinds.length) continue;
            for (const job of state.jobs ({ ...query, before, limit })) found.set (job.id, job);
        }
        if (before === undefined) {
            for (const job of [...state.activeJobs (kinds)]) {
                if (access.mayView (user, job) && (destination === undefined || job.target === destination)) found.set (job.id, job);
            }
        }
        const jobs = [...found.values ()].filter (job => access.mayView (user, job) && (destination === undefined || job.target === destination))
            .sort ((a, b) => a.queuedAt < b.queuedAt ? -1 : a.queuedAt > b.queuedAt ? 1 : 0);
        // Keep the newest `limit`, and every job sharing the oldest kept time, so `before` continues without gaps.
        const cut = jobs.length > limit ? jobs[jobs.length - limit]?.queuedAt : undefined;
        const active = (job: Job) => before === undefined && activeJob (job);
        res.setHeader ('Cache-Control', 'no-store');
        res.json (jobs.filter (job => cut === undefined || job.queuedAt >= cut || active (job)).map (job => view (user, job)));
    });
    router.get ('/jobs/:id', (req, res) => {
        const { user, job } = visible (req);
        res.setHeader ('Cache-Control', 'no-store');
        res.json (view (user, job));
    });
    router.post ('/jobs/:id/cancel', (req, res) => {
        const { user, job } = visible (req);
        z.strictObject ({}).parse (req.body);
        if (!access.mayOperate (user, job)) return res.status (403).json ({ error: 'Access denied' });
        if (job.kind === 'restore' || job.kind === 'download') {
            if (!restores.cancel (job.id)) return res.status (409).json ({ error: 'Job is not active' });
        } else service.cancel (job.id);
        state.audit (user.id, job.kind + '.cancel', job.target, job.handle === undefined ? { job: job.id } : { job: job.id, handle: job.handle });
        return res.json ({ cancelled: true });
    });
    router.get ('/jobs/:id/log', async (req, res) => {
        const { user, job } = visible (req);
        if (!access.mayOperate (user, job)) return res.status (403).json ({ error: 'Access denied' });
        const filename = jobLogFile (job);
        try { await fs.access (filename); }
        catch { return res.status (404).json ({ error: 'This job has no log' }); }
        res.type ('text/plain'); res.setHeader ('Cache-Control', 'no-store');
        return res.sendFile (filename);
    });
    /** A backup, or an index refresh for external sources, of one destination now. */
    router.post ('/destinations/:id/run', (req, res) => {
        const id = idSchema.parse (req.params.id);
        const user = access.require (req, id, 'operate');
        z.strictObject ({}).parse (req.body);
        const job = service.enqueue (id, 'backup', { requestedBy: user.id });
        state.audit (user.id, job.kind + '.run', id, { job: job.id });
        return res.status (202).json ({ ...job, canOperate: true });
    });
    return router;
}
