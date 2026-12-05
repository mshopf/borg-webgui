import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { ZodError } from 'zod';
import { LiveConfig, readConfig, requireJsonSettings } from './config';
import { ManagementStore, configurationDirectory } from './management-store';
import { AccessControl, protectMutation } from './access-control';
import { managementRouter } from './management-api';
import { BackupService } from './backup-runtime';
import { createBackupExecutor } from './backup-engine';
import { Maintenance } from './maintenance';
import { Notifier, notificationRoutes } from './notifications';
import { metricsRoutes } from './metrics';
import { destinationPlans } from './destinations';
import { RepositoryLocks } from './repository-lock';
import { RestoreQueue } from './restore';
import { RestoreTrees } from './trees';
import { StateStore } from './state-store';
import { lockInstance } from './instance-lock';
import { statusRoutes } from './http/status';
import { browseRoutes } from './http/browse';
import { restoreRoutes } from './http/restore';
import { logRoutes } from './http/logs';
import { sessionRoutes } from './http/session';
import { eventRoutes } from './http/events';
import { jobRoutes } from './http/jobs';
import { overviewRoutes } from './http/overview';
import { pageRoutes } from './http/pages';
import { EventBus } from './events';
import type { Config } from './types';

function background (task: Promise<unknown>): void {
    void task.catch ((error: unknown) => { console.error (error); });
}
function errorHandler (error: unknown, _req: Request, res: Response, next: NextFunction): void {
    if (error instanceof ZodError) { res.status (400).json ({ error: error.issues.map (issue => issue.path.join ('.') + ': ' + issue.message).join ('; ') }); return; }
    console.error (error instanceof Error ? error.message : 'Request failed');
    if (res.headersSent) { next (error); return; }
    const status = typeof error === 'object' && error !== null && 'status' in error &&
        typeof error.status === 'number' && error.status >= 400 && error.status < 600 ? error.status : 500;
    res.status (status).json ({ error: status < 500 && error instanceof Error ? error.message : 'Request failed' });
}

/** With both ports configured, plain HTTP only redirects to HTTPS. */
function listen (app: express.Express, config: Config, started: (server: http.Server) => void): void {
    const announce = (server: http.Server, what: string) => {
        console.log ('Express ' + what + ' server listening on port ' + String ((server.address () as AddressInfo).port));
    };
    if (config.httpPort !== undefined) {
        if (config.httpsPort !== undefined) {
            const redirect = http.createServer ((req, res) => {
                let host = req.headers.host?.replace (/:.*/, '') ?? 'localhost';
                if (config.httpsPort !== 443) host += ':' + config.httpsPort;
                res.writeHead (301, { 'Location': 'https://' + host + req.url });
                res.end ();
            }).on ('error', error => {
                console.error (error.stack);
                process.exit (1);
            });
            redirect.listen (config.httpPort, () => { announce (redirect, 'redirecting http'); });
        } else {
            const server = http.createServer (app);
            server.listen (config.httpPort, () => { announce (server, 'http'); started (server); });
        }
    }
    if (config.httpsPort !== undefined) {
        const options = { key: fs.readFileSync ('ssl/server.key'), cert: fs.readFileSync ('ssl/server.crt') };
        const server = https.createServer (options, app);
        server.listen (config.httpsPort, () => { announce (server, 'https'); started (server); });
    }
}

async function main (): Promise<void> {
    requireJsonSettings ();
    const unlock = lockInstance (path.resolve ('var/server.pid'));
    process.once ('exit', unlock);
    // Jobs that were active when the server stopped become interrupted here.
    const state = await StateStore.open (path.resolve ('var'));
    // Migrates a version 1 configuration and the legacy trees of server.json once, before server.json is read.
    const store = await ManagementStore.open (configurationDirectory (), { audit: (action, target, detail) => { state.audit ('system', action, target, detail); } });
    const settings = new LiveConfig (readConfig ());
    const config = () => settings.current;
    // Every job change, schedule change and configuration change reaches the event streams.
    const events = new EventBus ();
    state.onJob (job => { events.emit ({ type: 'job', job }); });
    const access = new AccessControl (store, state, { events, settings: () => ({ idleMinutes: config ().session_idle_minutes, maxDays: config ().session_max_days,
        lockoutFailures: config ().login_lockout_failures, lockoutMinutes: config ().login_lockout_minutes }) });
    // One lock table for every Borg process this server starts: backups, index refreshes and restores.
    const locks = new RepositoryLocks ();
    const lockWaitSeconds = () => config ().lock_wait_seconds;
    const trees = new RestoreTrees (() => destinationPlans (store.snapshot ()));
    const service = new BackupService (store, state, createBackupExecutor (() => trees.sync (), { locks, lockWaitSeconds }),
        { historyDays: () => config ().job_history_days, events });
    store.onChange (changes => { events.emit ({ type: 'config', changes }); service.publishSchedule (); });
    const maintenance = new Maintenance (store, state, service, { config });
    const notifier = new Notifier (store, state, maintenance, { config });
    const restores = new RestoreQueue (state, locks, { lockWaitSeconds });
    settings.watch ();
    // Trees become browsable once loaded; the server answers meanwhile.
    background (trees.open ());

    const app = express ();
    app.use (express.json ());
    app.use (express.urlencoded ({ extended: true }));
    app.use (pageRoutes ());
    app.use (express.static (path.join (__dirname, '..', 'public')));
    app.use (logRoutes ({ access, state }));
    app.use (metricsRoutes ({ access, config, maintenance, state, store }));
    app.use ('/api', sessionRoutes ({ access }));
    app.use ('/api/', access.authenticate);
    app.use ('/api/', protectMutation);
    app.use ('/api/admin', notificationRoutes ({ access, notifier, state }));
    app.use ('/api/admin', managementRouter ({ store, service, access, state, onChanged: () => trees.sync () }));
    app.use ('/api', statusRoutes ({ access, config, service, state, store, trees }));
    app.use ('/api', overviewRoutes ({ access, config, locks, maintenance, service, state, store, trees }));
    app.use ('/api', browseRoutes ({ access, config, trees }));
    app.use ('/api', restoreRoutes ({ access, config, restores, state, store, trees }));
    app.use ('/api', jobRoutes ({ access, restores, service, state }));
    app.use ('/api', eventRoutes ({ access, events, service, state, store }));
    app.use (errorHandler);

    const servers = new Set<http.Server> ();
    listen (app, config (), server => { servers.add (server); service.start (); maintenance.start (); notifier.start (); });

    let shuttingDown = false;
    const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        background ((async () => {
            for (const server of servers) { server.close (); server.closeIdleConnections (); }
            settings.close ();
            await Promise.all ([notifier.stop (), maintenance.stop (), service.stop (), restores.stop ()]);
            await trees.close ();
            state.close ();
            process.exit (0);
        }) ());
    };
    process.once ('SIGTERM', shutdown); process.once ('SIGINT', shutdown);
}
void main ().catch ((error: unknown) => { console.error (error instanceof Error ? error.message : error); process.exit (1); });
