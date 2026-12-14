import express from 'express';
import { z } from 'zod';
import argon2 from 'argon2';
import type { ManagementStore } from '../config/management-store';
import { expectRevision } from '../config/management-store';
import type { BackupService } from '../backup/backup-runtime';
import type { AccessControl } from '../auth/access-control';
import type { StateStore } from '../state/state-store';
import { credentialSchema, idSchema, publicCredential, publicUser, repositorySchema, settingsSchema, sourceSchema, userIdSchema, userSchema } from '../config/management-schema';
import type { ManagedUser, ManagementDocument, Settings } from '../config/management-schema';
import { exclusionTemplates, effectiveExclusions } from '../config/exclusion-templates';
import { repositoryPlan, withSecrets } from '../config/destinations';
import type { Borg } from '../bot/borg';
import { exportKey } from '../backup/maintenance';

/** The revision the client read; null creates the object. */
const revision = z.number ().int ().min (1).nullable ();
const deletion = z.strictObject ({ revision: z.number ().int ().min (1) });
const object = z.record (z.string (), z.unknown ());
const userInput = z.strictObject ({
    id: userIdSchema, revision: z.unknown ().optional (), enabled: z.boolean ().default (true), admin: z.boolean ().default (false),
    access: z.record (z.string (), z.string ()).default ({}), password: z.string ().min (12).max (1024).optional ()
});
const credentialInput = z.strictObject ({
    id: idSchema, name: z.string (), revision: z.unknown ().optional (), sshIdentityFile: z.string ().optional (), hasPassphrase: z.unknown ().optional (),
    passphrase: z.string ().min (1).max (4096).refine (value => !value.includes ('\0'), 'NUL is not allowed').optional (),
    clearPassphrase: z.boolean ().optional ()
});
/** Bearer tokens travel in an HTTP header: visible ASCII only. */
const token = z.string ().min (16).max (4096).regex (/^[\x21-\x7e]+$/, 'Use at least 16 visible ASCII characters');
const settingsInput = z.strictObject ({
    revision: z.unknown ().optional (),
    notifications: z.strictObject ({
        email: z.unknown ().optional (), webhook: z.unknown ().optional (), staleHours: z.unknown ().optional (), warnings: z.unknown ().optional (),
        hasWebhookToken: z.unknown ().optional (), webhookToken: token.optional (), clearWebhookToken: z.boolean ().optional ()
    }).default ({}),
    metrics: z.strictObject ({ enabled: z.unknown ().optional (), hasToken: z.unknown ().optional (), token: token.optional (), clearToken: z.boolean ().optional () }).default ({})
});
const count = z.string ().regex (/^\d+$/).transform (Number).pipe (z.number ().int ().min (1).max (500));
/** History pages: the newest `limit` entries (default 100) before the ISO time `before`. */
const page = z.strictObject ({ before: z.iso.datetime ().optional (), limit: count.default (100) });
const exclusionPreview = z.strictObject ({ source: object, destinationId: idSchema.optional () });

function failure (message: string, status: number): never { throw Object.assign (Error (message), { status }); }
/** Access levels as readable strings for the audit log, e.g. "web: restore". */
function accessList (user: ManagedUser | undefined): string[] {
    return Object.entries (user?.access ?? {}).map (([source, level]) => source + ': ' + level);
}
function same (path: string, body: string, what: string): void {
    if (path !== body) failure (what + ' ID cannot be changed', 400);
}

export interface ManagementDependencies {
    borg?: Borg;
    store: ManagementStore;
    service: BackupService;
    access: AccessControl;
    state: StateStore;
    /** Called after sources or repositories changed, e.g. to reopen restore trees. */
    onChanged: () => Promise<void>;
}
/** `/api/admin`: the configuration document, object by object, with per-object revisions. Administrators only. */
export function managementRouter ({ borg, store, service, access, state, onChanged }: ManagementDependencies): express.Router {
    const router = express.Router ();
    const audit = (req: express.Request, action: string, target: string, detail?: Record<string, unknown>) => {
        state.audit (access.principal (req).id, action, target, detail);
    };
    router.use ((req, _res, next) => { access.requireAdmin (req); next (); });
    /** Tokens are never returned, only whether they are set. */
    const publicSettings = (settings: Settings) => ({ ...settings, notifications: { ...settings.notifications, hasWebhookToken: store.hasSecret ('webhook-token') },
        metrics: { ...settings.metrics, hasToken: store.hasSecret ('metrics-token') } });
    const configuration = (document: ManagementDocument) => ({
        sources: document.sources, repositories: document.repositories,
        credentials: document.credentials.map (credential => publicCredential (credential, store.hasPassphrase (credential.id))),
        users: document.users.map (publicUser), settings: publicSettings (document.settings),
        templates: exclusionTemplates, serverTimezone: Intl.DateTimeFormat ().resolvedOptions ().timeZone
    });
    router.get ('/config', (_req, res) => {
        res.setHeader ('Cache-Control', 'no-store');
        res.json (configuration (store.snapshot ()));
    });

    router.put ('/sources/:id', async (req, res) => {
        const id = idSchema.parse (req.params.id);
        const input = z.strictObject ({ revision, source: object }).parse (req.body);
        const source = sourceSchema.parse (input.source);
        same (id, source.id, 'Source');
        let detail: Record<string, unknown> = {};
        const { document, changes } = await store.update (draft => {
            const previous = expectRevision (draft.sources, id, input.revision, 'Source');
            const before = previous?.destinations.map (destination => destination.id) ?? [];
            const after = source.destinations.map (destination => destination.id);
            const removed = before.filter (destination => !after.includes (destination));
            const busy = removed.find (destination => service.busy (destination));
            if (busy !== undefined) failure ('Cancel or finish the active run of ' + busy + ' before removing it', 409);
            // Jobs show under the source that now has their destination: an ID used by another source keeps its history there.
            for (const destination of after.filter (item => !before.includes (item))) {
                const other = state.otherSourceOf (destination, id);
                if (other !== undefined) failure ('Destination ID ' + destination + ' has job history of ' + (other === null ? 'another source' : 'source ' + other) + '; choose another ID', 409);
            }
            draft.sources = previous ? draft.sources.map (item => item.id === id ? source : item) : [...draft.sources, source];
            // Hooks are commands run as root: every change is recorded, without the commands.
            detail = { created: !previous, destinations: after, added: after.filter (destination => !before.includes (destination)), removed,
                hooksChanged: JSON.stringify (previous?.hooks ?? { before: null, after: null }) !== JSON.stringify (source.hooks) };
        });
        audit (req, 'source.save', id, detail);
        await onChanged ();
        const saved = document.sources.find (item => item.id === id);
        return res.json ({ revision: saved?.revision, source: saved, changes });
    });
    router.delete ('/sources/:id', async (req, res) => {
        const id = idSchema.parse (req.params.id);
        const input = deletion.parse (req.body);
        if (!store.snapshot ().sources.some (source => source.id === id)) failure ('Unknown source', 404);
        let destinations: string[] = [];
        const { changes } = await store.update (draft => {
            const previous = expectRevision (draft.sources, id, input.revision, 'Source');
            destinations = previous?.destinations.map (destination => destination.id) ?? [];
            const busy = destinations.find (destination => service.busy (destination));
            if (busy !== undefined) failure ('Cancel or finish the active run of ' + busy + ' before deleting this source', 409);
            draft.sources = draft.sources.filter (source => source.id !== id);
            // A later source with the same ID must not inherit these permissions.
            for (const user of draft.users) delete user.access[id];
        });
        audit (req, 'source.delete', id, { destinations });
        await onChanged ();
        return res.json ({ deleted: true, changes });
    });

    router.put ('/repositories/:id', async (req, res) => {
        const id = idSchema.parse (req.params.id);
        const input = z.strictObject ({ revision, repository: object }).parse (req.body);
        const { borgId, ...fields } = input.repository;
        let detail: Record<string, unknown> = {};
        const { document, changes } = await store.update (draft => {
            const previous = expectRevision (draft.repositories, id, input.revision, 'Repository');
            const repository = repositorySchema.parse (fields);
            same (id, repository.id, 'Repository');
            const moved = previous !== undefined && previous.location !== repository.location;
            // The Borg ID is recorded from Borg: it can be kept or cleared, never set.
            if (borgId !== undefined && borgId !== null && borgId !== previous?.borgId) failure ('borgId is recorded from Borg; send it unchanged or null to clear it', 400);
            if (previous?.borgId !== undefined && borgId !== null && !moved) repository.borgId = previous.borgId;
            // Another location is another repository, whose key was not exported.
            if (moved) repository.keyExportedAt = null;
            if (moved || repository.credential !== previous?.credential) {
                const users = draft.sources.flatMap (source => source.destinations).filter (destination => destination.repository === id && service.busy (destination.id));
                if (users.length || service.repositoryBusy (id)) failure ('Cancel or finish the active runs of this repository before changing its location or credential', 409);
            }
            draft.repositories = previous ? draft.repositories.map (item => item.id === id ? repository : item) : [...draft.repositories, repository];
            detail = { created: !previous, location: repository.location, credential: repository.credential ?? null, borgIdCleared: previous?.borgId !== undefined && repository.borgId === undefined };
        });
        audit (req, 'repository.save', id, detail);
        await onChanged ();
        const saved = document.repositories.find (item => item.id === id);
        return res.json ({ revision: saved?.revision, repository: saved, changes });
    });
    router.delete ('/repositories/:id', async (req, res) => {
        const id = idSchema.parse (req.params.id);
        const input = deletion.parse (req.body);
        if (!store.snapshot ().repositories.some (repository => repository.id === id)) failure ('Unknown repository', 404);
        const { changes } = await store.update (draft => {
            expectRevision (draft.repositories, id, input.revision, 'Repository');
            const users = draft.sources.flatMap (source => source.destinations).filter (destination => destination.repository === id).map (destination => destination.id);
            if (users.length) failure ('Repository ' + id + ' is used by ' + users.join (', '), 409);
            if (service.repositoryBusy (id)) failure ('Cancel or finish the active jobs of this repository first', 409);
            draft.repositories = draft.repositories.filter (repository => repository.id !== id);
        });
        audit (req, 'repository.delete', id);
        return res.json ({ deleted: true, changes });
    });
    router.post ('/repositories/:id/initialize', (req, res) => {
        const id = idSchema.parse (req.params.id);
        z.strictObject ({}).parse (req.body);
        const job = service.enqueue (id, 'initialize', { requestedBy: access.principal (req).id });
        audit (req, 'initialize.run', id, { job: job.id });
        return res.status (202).json ({ ...job, canOperate: true });
    });
    router.post ('/repositories/:id/check', (req, res) => {
        const id = idSchema.parse (req.params.id);
        const input = z.strictObject ({ verifyData: z.boolean ().optional () }).parse (req.body);
        const job = service.enqueue (id, 'check', { requestedBy: access.principal (req).id, ...input.verifyData === undefined ? {} : { verifyData: input.verifyData } });
        audit (req, 'check.run', id, { job: job.id, verifyData: job.details?.verifyData ?? false });
        return res.status (202).json ({ ...job, canOperate: true });
    });
    /** The repository key as a file; afterwards the repository records when it was exported. */
    router.post ('/repositories/:id/key-export', async (req, res) => {
        const id = idSchema.parse (req.params.id);
        z.strictObject ({}).parse (req.body);
        const found = repositoryPlan (store.snapshot (), id);
        if (!found) failure ('Unknown repository', 404);
        const repository = withSecrets ({ repository: found }, credential => store.passphrase (credential)).repository ?? found;
        const result = await exportKey (repository, undefined, borg);
        if ('error' in result) {
            audit (req, 'repository.key-export', id, { location: repository.location, exported: false, error: result.error });
            failure ('Borg cannot export the key: ' + result.error, 409);
        }
        const exportedAt = new Date ().toISOString ();
        await store.update (draft => {
            const current = draft.repositories.find (item => item.id === id);
            if (current?.location === repository.location) current.keyExportedAt = exportedAt;
        });
        audit (req, 'repository.key-export', id, { location: repository.location, exported: true });
        res.setHeader ('Cache-Control', 'no-store');
        res.setHeader ('Content-Disposition', 'attachment; filename="' + id + '.key"');
        return res.type ('text/plain; charset=utf-8').send (result.key);
    });

    router.put ('/credentials/:id', async (req, res) => {
        const id = idSchema.parse (req.params.id);
        const input = z.strictObject ({ revision, credential: credentialInput }).parse (req.body);
        same (id, input.credential.id, 'Credential');
        const { passphrase, clearPassphrase } = input.credential;
        // The input may echo `revision` and `hasPassphrase` from GET; the store sets both.
        const credential = credentialSchema.parse ({ id: input.credential.id, name: input.credential.name, sshIdentityFile: input.credential.sshIdentityFile });
        if (passphrase !== undefined && clearPassphrase) failure ('Set a passphrase or clear it, not both', 400);
        let detail: Record<string, unknown> = {};
        const { document, changes } = await store.update ((draft, secrets) => {
            const previous = expectRevision (draft.credentials, id, input.revision, 'Credential');
            draft.credentials = previous ? draft.credentials.map (item => item.id === id ? credential : item) : [...draft.credentials, credential];
            const had = store.hasPassphrase (id);
            if (passphrase !== undefined) secrets.set (id, passphrase);
            else if (clearPassphrase && had) secrets.set (id, null);
            // Whether the passphrase changed, never the passphrase.
            detail = { created: !previous, passphraseChanged: passphrase !== undefined ? passphrase !== store.passphrase (id) : clearPassphrase === true && had,
                hasPassphrase: passphrase !== undefined || (had && !clearPassphrase), sshIdentityFile: credential.sshIdentityFile ?? null };
        });
        audit (req, 'credential.save', id, detail);
        const saved = document.credentials.find (item => item.id === id);
        return res.json ({ revision: saved?.revision, credential: saved && publicCredential (saved, store.hasPassphrase (id)), changes });
    });
    router.delete ('/credentials/:id', async (req, res) => {
        const id = idSchema.parse (req.params.id);
        const input = deletion.parse (req.body);
        if (!store.snapshot ().credentials.some (credential => credential.id === id)) failure ('Unknown credential', 404);
        const { changes } = await store.update ((draft, secrets) => {
            expectRevision (draft.credentials, id, input.revision, 'Credential');
            const users = [...draft.repositories.filter (repository => repository.credential === id).map (repository => 'repository ' + repository.id),
                ...draft.sources.filter (source => source.origin.type === 'ssh-pull' && source.origin.credential === id).map (source => 'source ' + source.id)];
            if (users.length) failure ('Credential ' + id + ' is used by ' + users.join (', '), 409);
            draft.credentials = draft.credentials.filter (credential => credential.id !== id);
            secrets.set (id, null);
        });
        audit (req, 'credential.delete', id);
        return res.json ({ deleted: true, changes });
    });

    router.put ('/users/:id', async (req, res) => {
        const input = z.strictObject ({ revision, user: userInput }).parse (req.body);
        same (req.params.id, input.user.id, 'User');
        const passwordHash = input.user.password ? await argon2.hash (input.user.password) : undefined;
        let detail: Record<string, unknown> = {};
        const { document, changes } = await store.update (draft => {
            const previous = expectRevision (draft.users, input.user.id, input.revision, 'User');
            const hash = passwordHash ?? previous?.passwordHash;
            if (!hash) failure ('A password is required for new users', 400);
            const user = userSchema.parse ({ id: input.user.id, createdAt: previous ? previous.createdAt : new Date ().toISOString (), enabled: input.user.enabled,
                admin: input.user.admin, access: input.user.access, passwordHash: hash });
            draft.users = previous ? draft.users.map (item => item.id === user.id ? user : item) : [...draft.users, user];
            const before = accessList (previous), after = accessList (user);
            // Whether the password changed, never the password or its hash.
            detail = { created: !previous, admin: user.admin, enabled: user.enabled, passwordChanged: passwordHash !== undefined,
                accessAdded: after.filter (entry => !before.includes (entry)), accessRemoved: before.filter (entry => !after.includes (entry)) };
        });
        audit (req, 'user.save', input.user.id, detail);
        // A disabled account loses every session; a new password ends the account's other sessions.
        if (!input.user.enabled) access.endSessions (input.user.id);
        else if (passwordHash !== undefined) access.endSessions (input.user.id, req);
        const saved = document.users.find (item => item.id === input.user.id);
        return res.json ({ revision: saved?.revision, user: saved && publicUser (saved), changes });
    });
    router.delete ('/users/:id', async (req, res) => {
        const id = req.params.id;
        const input = deletion.parse (req.body);
        if (!store.user (id)) failure ('Unknown user', 404);
        const { changes } = await store.update (draft => {
            expectRevision (draft.users, id, input.revision, 'User');
            draft.users = draft.users.filter (user => user.id !== id);
        });
        audit (req, 'user.delete', id);
        access.endSessions (id);
        return res.json ({ deleted: true, changes });
    });

    /** Notifications and metrics. Tokens behave like passphrases: kept unless set or cleared. */
    router.put ('/settings', async (req, res) => {
        const input = z.strictObject ({ revision: z.number ().int ().min (1), settings: settingsInput }).parse (req.body);
        const { notifications, metrics } = input.settings;
        const settings = settingsSchema.parse ({ notifications: { email: notifications.email, webhook: notifications.webhook, staleHours: notifications.staleHours, warnings: notifications.warnings },
            metrics: { enabled: metrics.enabled } });
        if ((notifications.webhookToken !== undefined && notifications.clearWebhookToken) || (metrics.token !== undefined && metrics.clearToken)) {
            failure ('Set a token or clear it, not both', 400);
        }
        const { document, changes } = await store.update ((draft, _secrets, tokens) => {
            if (draft.settings.revision !== input.revision) failure ('Settings were changed meanwhile; reload before saving', 409);
            draft.settings = { ...settings, revision: draft.settings.revision };
            for (const [name, value, clear] of [['webhook-token', notifications.webhookToken, notifications.clearWebhookToken], ['metrics-token', metrics.token, metrics.clearToken]] as const) {
                if (value !== undefined) tokens.set (name, value);
                else if (clear && store.hasSecret (name)) tokens.set (name, null);
            }
        });
        const { webhook } = settings.notifications;
        // The webhook URL may contain a secret of its receiver: only its host is recorded.
        audit (req, 'settings.save', 'settings', { email: settings.notifications.email.length, webhookHost: webhook === null ? null : new URL (webhook).host,
            webhookTokenChanged: notifications.webhookToken !== undefined || notifications.clearWebhookToken === true, staleHours: settings.notifications.staleHours,
            warnings: settings.notifications.warnings, metrics: settings.metrics.enabled, metricsTokenChanged: metrics.token !== undefined || metrics.clearToken === true });
        return res.json ({ revision: document.settings.revision, settings: publicSettings (document.settings), changes });
    });

    /** The patterns `borg create` would exclude for an unsaved source, optionally with one destination's own patterns. */
    router.post ('/preview-exclusions', (req, res) => {
        const input = exclusionPreview.parse (req.body);
        const source = sourceSchema.parse (input.source);
        const destination = source.destinations.find (item => item.id === input.destinationId);
        if (input.destinationId !== undefined && !destination) failure ('Unknown destination in this source', 400);
        const document = store.snapshot ();
        const location = document.repositories.find (repository => repository.id === destination?.repository)?.location ?? '';
        res.json (effectiveExclusions ({ exclusions: [...source.exclude.patterns, ...destination?.extraPatterns ?? []], templates: source.exclude.templates,
            restoreDirectory: source.restore.directory, origin: source.origin, repository: { location } }, document.repositories.map (repository => repository.location)));
    });
    router.get ('/audit', (req, res) => {
        const { before, limit } = page.parse (req.query);
        res.setHeader ('Cache-Control', 'no-store');
        res.json (state.auditEntries (before, limit));
    });
    return router;
}
