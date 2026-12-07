import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { SERVICE_KINDS } from './backup-runtime';
import { destinationPlans } from './destinations';
import { destinationHealth, staleHours } from './health';
import { permits } from './management-schema';
import type { AccessControl } from './access-control';
import type { BrowseTiming } from './http/browse';
import type { Maintenance } from './maintenance';
import type { ManagementStore } from './management-store';
import type { Job, StateStore } from './state-store';
import type { Config } from './types';

export interface MetricsDependencies {
    access: AccessControl;
    config: () => Config;
    maintenance: Maintenance;
    state: StateStore;
    store: ManagementStore;
    clock?: () => Date;
    /** Browse requests per restore-index reader. */
    browse?: BrowseTiming;
}
type Labels = Record<string, string>;

/** Prometheus text format, version 0.0.4: families with HELP and TYPE, then their samples. */
class Exposition {
    private families = new Map<string, { help: string; type: 'gauge' | 'counter'; samples: string[] }> ();
    family (name: string, help: string, type: 'gauge' | 'counter' = 'gauge'): void { this.families.set (name, { help, type, samples: [] }); }
    sample (name: string, labels: Labels, value: number | undefined): void {
        if (value === undefined || !Number.isFinite (value)) return;
        const escape = (text: string) => text.replaceAll ('\\', '\\\\').replaceAll ('"', '\\"').replaceAll ('\n', '\\n');
        const pairs = Object.entries (labels).map (([key, text]) => key + '="' + escape (text) + '"');
        this.families.get (name)?.samples.push (name + (pairs.length ? '{' + pairs.join (',') + '}' : '') + ' ' + String (value));
    }
    text (): string {
        return [...this.families].map (([name, family]) => '# HELP ' + name + ' ' + family.help + '\n# TYPE ' + name + ' ' + family.type + '\n' + family.samples.map (line => line + '\n').join ('')).join ('');
    }
}
const seconds = (iso: string | undefined) => iso === undefined ? undefined : Date.parse (iso) / 1000;
/** 0: done, 1: warning, 2: failed, interrupted, cancelled or timed out. */
const result = (job: Job) => job.state === 'done' ? 0 : job.state === 'warning' ? 1 : 2;
const digest = (value: string) => createHash ('sha256').update (value).digest ();

/**
 * `GET /metrics`, when enabled in the settings: a bearer token (`etc/secrets/metrics-token`) or a login.
 * The token and administrators get everything; other users the destinations of sources they may operate.
 */
export function metricsRoutes ({ access, config, maintenance, state, store, clock = () => new Date (), browse }: MetricsDependencies): express.Router {
    const router = express.Router ();
    const byToken = new WeakSet<express.Request> ();
    router.get ('/metrics', (req, res, next) => {
        if (!store.snapshot ().settings.metrics.enabled) { res.status (404).type ('text/plain').send ('Metrics are disabled\n'); return undefined; }
        const bearer = /^Bearer\s+(\S+)$/i.exec (req.headers.authorization ?? '')?.[1];
        if (bearer === undefined) return access.authenticate (req, res, next);
        const token = store.secret ('metrics-token');
        if (token === undefined || !timingSafeEqual (digest (bearer), digest (token))) { res.status (401).json ({ error: 'Invalid token' }); return undefined; }
        byToken.add (req);
        next ();
        return undefined;
    }, (req, res) => {
        const user = byToken.has (req) ? undefined : access.principal (req);
        const document = store.snapshot ();
        const everything = user === undefined || user.admin;
        if (user && !everything && !document.sources.some (source => permits (user, source.id, 'operate'))) {
            res.status (403).json ({ error: 'Metrics need operate access' }); return;
        }
        const now = clock ();
        const metrics = new Exposition ();
        const destination = 'borg_webgui_destination_';
        metrics.family (destination + 'last_success_timestamp_seconds', 'End of the last successful run (done or warning).');
        metrics.family (destination + 'last_result', 'Result of the last run: 0 done, 1 warning, 2 failed, interrupted, cancelled or timed out.');
        metrics.family (destination + 'last_duration_seconds', 'Duration of the last run.');
        metrics.family (destination + 'last_archive_original_bytes', 'Original size of the archive of the last successful backup.');
        metrics.family (destination + 'last_archive_compressed_bytes', 'Compressed size of the archive of the last successful backup.');
        metrics.family (destination + 'last_archive_deduplicated_bytes', 'Deduplicated size of the archive of the last successful backup.');
        metrics.family (destination + 'last_archive_files', 'Files in the archive of the last successful backup.');
        const hours = staleHours (document, config ());
        for (const plan of destinationPlans (document)) {
            if (!everything && !(user && permits (user, plan.sourceId, 'operate'))) continue;
            const labels = { source: plan.sourceId, destination: plan.id };
            const { finished, success } = destinationHealth (plan, state, now, hours);
            metrics.sample (destination + 'last_success_timestamp_seconds', labels, seconds (success?.finishedAt));
            if (finished) {
                metrics.sample (destination + 'last_result', labels, result (finished));
                const started = seconds (finished.startedAt), ended = seconds (finished.finishedAt);
                metrics.sample (destination + 'last_duration_seconds', labels, started === undefined || ended === undefined ? undefined : ended - started);
            }
            const statistics = success?.statistics;
            metrics.sample (destination + 'last_archive_original_bytes', labels, statistics?.originalBytes);
            metrics.sample (destination + 'last_archive_compressed_bytes', labels, statistics?.compressedBytes);
            metrics.sample (destination + 'last_archive_deduplicated_bytes', labels, statistics?.deduplicatedBytes);
            metrics.sample (destination + 'last_archive_files', labels, statistics?.files);
        }
        if (everything) {
            const repository = 'borg_webgui_repository_';
            metrics.family (repository + 'size_bytes', 'Deduplicated size of all archives, as reported by the last backup.');
            metrics.family (repository + 'free_bytes', 'Free space of the file system of a local repository.');
            metrics.family (repository + 'last_check_timestamp_seconds', 'End of the last check.');
            metrics.family (repository + 'last_check_result', 'Result of the last check: 0 passed, 2 failed, found problems, timed out or was interrupted.');
            for (const item of document.repositories) {
                const labels = { repository: item.id };
                const { status, space } = maintenance.health (item, now);
                metrics.sample (repository + 'size_bytes', labels, status.sizeBytes);
                metrics.sample (repository + 'free_bytes', labels, space?.freeBytes);
                metrics.sample (repository + 'last_check_timestamp_seconds', labels, seconds (status.lastCheckAt));
                metrics.sample (repository + 'last_check_result', labels, status.lastCheckResult === undefined ? undefined : status.lastCheckResult === 'ok' ? 0 : 2);
            }
            // Restore browsing per index reader (bOt, SQLite) and view (files first, one backup), since the start.
            const timing = 'borg_webgui_browse_';
            metrics.family (timing + 'requests_total', 'Restore browse requests that read an index.', 'counter');
            metrics.family (timing + 'seconds_total', 'Time spent answering them.', 'counter');
            metrics.family (timing + 'max_seconds', 'Longest of them.');
            for (const sample of browse?.samples () ?? []) {
                const labels = { index: sample.format, view: sample.view };
                metrics.sample (timing + 'requests_total', labels, sample.count);
                metrics.sample (timing + 'seconds_total', labels, sample.seconds);
                metrics.sample (timing + 'max_seconds', labels, sample.max);
            }
        }
        const active = state.activeJobs ([...SERVICE_KINDS, 'restore', 'download']);
        metrics.family ('borg_webgui_jobs_running', 'Jobs running now.');
        metrics.family ('borg_webgui_jobs_waiting', 'Jobs queued or waiting for their repository.');
        metrics.sample ('borg_webgui_jobs_running', {}, active.filter (job => job.state === 'running').length);
        metrics.sample ('borg_webgui_jobs_waiting', {}, active.filter (job => job.state !== 'running').length);
        res.setHeader ('Cache-Control', 'no-store');
        res.type ('text/plain; version=0.0.4; charset=utf-8').send (metrics.text ());
    });
    return router;
}
