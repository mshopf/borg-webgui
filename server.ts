import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import fs from 'node:fs';
import { ZodError } from 'zod';
import { LiveConfig, readConfig } from './config';
import { ManagementStore, configurationDirectory } from './management-store';
import { AccessControl, protectMutation } from './access-control';
import { managementRouter } from './management-api';
import { BackupService } from './backup-runtime';
import { createBackupExecutor } from './backup-engine';
import { RepositoryLocks } from './repository-lock';
import { RestoreQueue } from './restore';
import { RestoreTrees } from './trees';
import { LegacyLog } from './legacy-log';
import { StateStore } from './state-store';
import { statusRoutes } from './http/status';
import { browseRoutes } from './http/browse';
import { restoreRoutes } from './http/restore';
import { logRoutes } from './http/logs';
import { sessionRoutes } from './http/session';
import { eventRoutes } from './http/events';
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
    if (config.httpPort !== undefined) {
        if (config.httpsPort !== undefined) {
            http.createServer ((req, res) => {
                let host = req.headers.host?.replace (/:.*/, '') ?? 'localhost';
                if (config.httpsPort !== 443) host += ':' + config.httpsPort;
                res.writeHead (301, { 'Location': 'https://' + host + req.url });
                res.end ();
            }).on ('error', error => {
                console.error (error.stack);
                process.exit (1);
            }).listen (config.httpPort, () => {
                console.log ('Redirecting express http server listening on port ' + config.httpPort);
            });
        } else {
            const server = http.createServer (app);
            server.listen (config.httpPort, () => {
                console.log ('Express http server listening on port ' + config.httpPort);
                started (server);
            });
        }
    }
    if (config.httpsPort !== undefined) {
        const options = { key: fs.readFileSync ('ssl/server.key'), cert: fs.readFileSync ('ssl/server.crt') };
        const server = https.createServer (options, app);
        server.listen (config.httpsPort, () => {
            console.log ('Express https server listening on port ' + config.httpsPort);
            started (server);
        });
    }
}

async function main (): Promise<void> {
    const settings = new LiveConfig (readConfig ());
    const config = () => settings.current;
    const store = await ManagementStore.open (configurationDirectory (), config ());
    // Jobs that were active when the server stopped become interrupted here.
    const state = await StateStore.open (path.resolve ('var'));
    // Every job change, schedule change, configuration revision and legacy log line reaches the event streams.
    const events = new EventBus ();
    state.onJob (job => { events.emit ({ type: 'job', job }); });
    const access = new AccessControl (store, state, { events, settings: () => ({ idleMinutes: config ().session_idle_minutes, maxDays: config ().session_max_days,
        lockoutFailures: config ().login_lockout_failures, lockoutMinutes: config ().login_lockout_minutes }) });
    // One lock table for every Borg process this server starts: backups, index refreshes and restores.
    const locks = new RepositoryLocks ();
    const lockWaitSeconds = () => config ().lock_wait_seconds;
    const trees = new RestoreTrees (() => store.snapshot ().backups);
    const service = new BackupService (store, state, createBackupExecutor (() => trees.syncManaged (), { locks, lockWaitSeconds }),
        { historyDays: () => config ().job_history_days, events });
    store.onChange (revision => { events.emit ({ type: 'config', revision }); service.publishSchedule (); });
    const legacyLog = new LegacyLog (config, entry => { events.emit ({ type: 'legacy', entry }); });
    const restores = new RestoreQueue (state, locks, { lockWaitSeconds });
    settings.watch ();
    legacyLog.start ();
    // Trees become browsable once loaded; the server answers meanwhile.
    background (trees.open (config ().data));

    const app = express ();
    config ().hook_preroutes?.(app);
    app.use (express.json ());
    app.use (express.urlencoded ({ extended: true }));
    app.use (pageRoutes ());
    app.use (express.static (path.join (__dirname, '..', 'public')));
    app.use (logRoutes ({ access, state }));
    app.use ('/api', sessionRoutes ({ access }));
    app.use ('/api/', access.authenticate);
    app.use ('/api/', protectMutation);
    app.use ('/api/admin', managementRouter ({ store, service, access, state, onChanged: () => trees.syncManaged (),
        legacyIds: () => config ().data.map (entry => path.basename (entry.file).replace (/-data-tree\.bin$/, '')) }));
    app.use ('/api', statusRoutes ({ access, config, legacyLog, service, state, store, trees }));
    app.use ('/api', browseRoutes ({ access, config, trees }));
    app.use ('/api', restoreRoutes ({ access, config, restores, state, store, trees }));
    app.use ('/api', eventRoutes ({ access, events, service, state, store }));
    app.use (errorHandler);
    config ().hook_postroutes?.(app);

    const servers = new Set<http.Server> ();
    listen (app, config (), server => {
        servers.add (server); service.start ();
        config ().hook_poststartup?.(app, server);
    });

    let shuttingDown = false;
    const shutdown = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        background ((async () => {
            for (const server of servers) { server.close (); server.closeIdleConnections (); }
            settings.close (); legacyLog.close ();
            await Promise.all ([service.stop (), restores.stop ()]);
            await trees.close ();
            state.close ();
            process.exit (0);
        }) ());
    };
    process.once ('SIGTERM', shutdown); process.once ('SIGINT', shutdown);
}
void main ().catch ((error: unknown) => { console.error (error instanceof Error ? error.message : error); process.exit (1); });
