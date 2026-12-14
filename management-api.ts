import express from 'express';
import { z } from 'zod';
import argon2 from 'argon2';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { ManagementStore } from './management-store';
import type { BackupService } from './backup-runtime';
import type { AccessControl } from './access-control';
import type { StateStore } from './state-store';
import { backupSchema, credentialSchema, userSchema, idSchema, publicUser, publicCredential, allowed, permittedTargets } from './management-schema';
import type { ManagedUser } from './management-schema';
import { exclusionTemplates, effectiveExclusions } from './exclusion-templates';
import { normalizeRepository } from './backup-repository';

const revision = z.number ().int ().min (0);
const deletion = z.strictObject ({ revision });
const sourceWrite = z.strictObject ({ revision, destinations: z.array (backupSchema).min (1).max (1000) });
const exclusionPreview = z.union ([backupSchema, z.strictObject ({
    backup: backupSchema, repositories: z.array (z.string ().min (1).max (4096)).max (1000)
})]);
const userInput = userSchema.omit ({ passwordHash: true }).extend ({ password: z.string ().min (12).max (1024).optional () });
const credentialInput = credentialSchema.extend ({ clearPassphrase: z.boolean ().optional () });
const count = z.string ().regex (/^\d+$/).transform (Number).pipe (z.number ().int ().min (1).max (500));
/** History pages: the newest `limit` entries (default 100) before the ISO time `before`. */
const page = z.strictObject ({ before: z.iso.datetime ().optional (), limit: count.default (100) });
function conflict (message: string): never { throw Object.assign (Error (message), { status: 409 }); }
/** Grants as readable strings for the audit log, e.g. "web: browse+restore". */
function grantList (user: ManagedUser | undefined): string[] {
    return (user?.grants ?? []).map (grant => grant.backup + ': ' + (['browse', 'restore', 'run'] as const).filter (right => grant[right]).join ('+'));
}

export interface ManagementDependencies {
    store: ManagementStore;
    service: BackupService;
    access: AccessControl;
    state: StateStore;
    /** Called after backup definitions changed, e.g. to reopen restore trees. */
    onChanged: () => Promise<void>;
    legacyIds: () => string[];
}
export function managementRouter ({ store, service, access, state, onChanged, legacyIds }: ManagementDependencies): express.Router {
    const router = express.Router ();
    const audit = (req: express.Request, action: string, target: string, detail?: Record<string, unknown>) => {
        state.audit (access.principal (req).id, action, target, detail);
    };
    const findRun = (req: express.Request<{ id: string }>) => {
        const run = service.run (req.params.id);
        if (!run) throw Object.assign (Error ('Unknown run'), { status: 404 });
        access.require (req, run.backupId, 'run');
        return run;
    };
    router.get ('/me', (req, res) => { res.json (publicUser (access.principal (req))); });
    router.get ('/backups', (req, res) => {
        const user = access.principal (req);
        res.json ({ backups: store.snapshot ().backups.filter (backup => allowed (user, backup.id, 'browse') || allowed (user, backup.id, 'run')).map (backup => ({ id: backup.id, name: backup.name, enabled: backup.enabled })),
            nextRuns: Object.fromEntries (Object.entries (service.nextRuns ()).filter (([id]) => allowed (user, id, 'browse') || allowed (user, id, 'run'))) });
    });
    router.get ('/runs', (req, res) => {
        const { before, limit } = page.parse (req.query);
        res.json (service.runs ({ before, limit, targets: permittedTargets (access.principal (req), 'run') }));
    });
    router.post ('/backups/:id/run', (req, res) => {
        const id = idSchema.parse (req.params.id); const user = access.require (req, id, 'run');
        z.strictObject ({}).parse (req.body);
        const run = service.enqueue (id, 'backup', { requestedBy: user.id });
        audit (req, 'backup.run', id, { job: run.id });
        return res.status (202).json (run);
    });
    router.post ('/runs/:id/cancel', (req, res) => {
        const run = findRun (req); z.strictObject ({}).parse (req.body);
        service.cancel (run.id);
        audit (req, run.action === 'initialize' ? 'initialize.cancel' : 'backup.cancel', run.backupId, { job: run.id });
        return res.json ({ cancelled: true });
    });
    router.get ('/runs/:id/log', (req, res) => {
        const run = findRun (req);
        res.type ('text/plain'); res.setHeader ('Cache-Control', 'no-store');
        return res.sendFile (run.id + '.log', { root: path.resolve ('log/backups') });
    });
    router.get ('/runs/:id/output', async (req, res) => {
        const run = findRun (req);
        res.setHeader ('Cache-Control', 'no-store');
        const file = await fs.open (path.resolve ('log/backups', run.id + '.log'), 'r').catch ((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
        });
        if (!file) return res.json ({ text: '', truncated: false, available: false });
        try {
            const { size } = await file.stat ();
            const start = Math.max (0, size - 64 * 1024);
            const chunk = Buffer.alloc (size - start);
            const { bytesRead } = await file.read (chunk, 0, chunk.length, start);
            return res.json ({ text: chunk.toString ('utf8', 0, bytesRead), truncated: start > 0, available: true });
        } finally { await file.close (); }
    });
    router.use ((req, _res, next) => { access.requireAdmin (req); next (); });
    router.get ('/configuration', (_req, res) => {
        const document = store.snapshot ();
        res.setHeader ('Cache-Control', 'no-store');
        res.json ({ revision: document.revision, backups: document.backups, users: document.users.map (publicUser), credentials: document.credentials.map (publicCredential),
            templates: exclusionTemplates, nextRuns: service.nextRuns (), runs: service.runs (), serverTimezone: Intl.DateTimeFormat ().resolvedOptions ().timeZone, legacyBackups: legacyIds () });
    });
    router.post ('/preview-exclusions', (req, res) => {
        const input = exclusionPreview.parse (req.body);
        const saved = store.snapshot ().backups;
        const backup = 'backup' in input ? input.backup : input;
        const repositories = saved.filter (destination => !backup.sourceId || (destination.sourceId ?? destination.id) !== backup.sourceId)
            .map (destination => destination.repository);
        if ('repositories' in input) repositories.push (...input.repositories.map (normalizeRepository));
        res.json (effectiveExclusions (backup, repositories));
    });
    const updateSource = (remove: boolean) => async (req: express.Request<{ id: string }>, res: express.Response) => {
        const id = idSchema.parse (req.params.id);
        const input = remove ? { ...deletion.parse (req.body), destinations: [] } : sourceWrite.parse (req.body);
        if (input.destinations.some (backup => backup.sourceId !== id || !backup.sourceName)) {
            return res.status (400).json ({ error: 'Every destination must belong to this source' });
        }
        let detail: Record<string, unknown> = {};
        const result = await store.update (draft => {
            const existing = draft.backups.filter (backup => (backup.sourceId ?? backup.id) === id);
            const elsewhere = draft.backups.filter (backup => (backup.sourceId ?? backup.id) !== id);
            if (remove && !existing.length) throw Object.assign (Error ('Unknown source'), { status: 404 });
            if (existing.some (backup => service.busy (backup.id))) conflict ('Cancel or finish active runs before changing this source');
            const nextIds = new Set (input.destinations.map (backup => backup.id));
            if (elsewhere.some (backup => nextIds.has (backup.id)) || legacyIds ().some (legacy => nextIds.has (legacy))) {
                conflict ('A destination archive prefix is already in use');
            }
            const removed = new Set (existing.filter (backup => !nextIds.has (backup.id)).map (backup => backup.id));
            draft.backups = [...elsewhere, ...input.destinations];
            for (const user of draft.users) user.grants = user.grants.filter (grant => !removed.has (grant.backup));
            detail = remove ? { destinations: [...removed] } : { destinations: [...nextIds],
                added: [...nextIds].filter (backup => !existing.some (item => item.id === backup)), removed: [...removed] };
        }, input.revision);
        audit (req, remove ? 'source.delete' : 'source.save', id, detail);
        await onChanged (); return res.json ({ revision: result.revision });
    };
    router.put ('/sources/:id', updateSource (false));
    router.delete ('/sources/:id', updateSource (true));
    router.put ('/backups/:id', async (req, res) => {
        const id = idSchema.parse (req.params.id);
        const input = z.strictObject ({ revision, backup: backupSchema }).parse (req.body);
        if (input.backup.id !== id) throw Object.assign (Error ('Backup ID cannot be changed'), { status: 400 });
        if (legacyIds ().includes (id)) throw Object.assign (Error ('ID belongs to a legacy backup configuration'), { status: 409 });
        let created = false;
        const result = await store.update (draft => {
            // Checked inside the serialized update, so a run queued meanwhile cannot slip through.
            if (service.busy (id)) conflict ('Cancel or finish active runs before editing');
            const index = draft.backups.findIndex (backup => backup.id === id);
            if (input.backup.sourceId || draft.backups[index]?.sourceId) conflict ('Use the source endpoint to edit grouped destinations');
            created = index < 0;
            if (index < 0) draft.backups.push (input.backup); else draft.backups[index] = input.backup;
        }, input.revision);
        audit (req, 'destination.save', id, { created });
        await onChanged (); return res.json ({ revision: result.revision });
    });
    router.delete ('/backups/:id', async (req, res) => {
        const id = idSchema.parse (req.params.id); const input = deletion.parse (req.body);
        let removed = false;
        const result = await store.update (draft => {
            if (service.busy (id)) conflict ('Cancel or finish active runs before deleting');
            if (draft.backups.find (backup => backup.id === id)?.sourceId) conflict ('Use the source endpoint to remove grouped destinations');
            removed = draft.backups.some (backup => backup.id === id);
            draft.backups = draft.backups.filter (backup => backup.id !== id);
            for (const user of draft.users) user.grants = user.grants.filter (grant => grant.backup !== id);
        }, input.revision);
        if (removed) audit (req, 'destination.delete', id);
        await onChanged (); return res.json ({ revision: result.revision });
    });
    router.post ('/backups/:id/initialize', (req, res) => {
        const id = idSchema.parse (req.params.id);
        z.strictObject ({}).parse (req.body);
        const run = service.enqueue (id, 'initialize', { requestedBy: access.principal (req).id });
        audit (req, 'initialize.run', id, { job: run.id });
        return res.status (202).json (run);
    });
    router.put ('/users/:id', async (req, res) => {
        const input = z.strictObject ({ revision, user: userInput }).parse (req.body);
        if (input.user.id !== req.params.id) throw Object.assign (Error ('User ID cannot be changed'), { status: 400 });
        const passwordHash = input.user.password ? await argon2.hash (input.user.password) : undefined;
        let detail: Record<string, unknown> = {};
        const result = await store.update (draft => {
            const previous = draft.users.find (user => user.id === input.user.id);
            const hash = passwordHash ?? previous?.passwordHash;
            if (!hash) throw Object.assign (Error ('A password is required for new users'), { status: 400 });
            const user = userSchema.parse ({ id: input.user.id, enabled: input.user.enabled, admin: input.user.admin, grants: input.user.grants, passwordHash: hash });
            draft.users = draft.users.filter (item => item.id !== user.id); draft.users.push (user);
            const before = grantList (previous), after = grantList (user);
            // Whether the password changed, never the password or its hash.
            detail = { created: !previous, admin: user.admin, enabled: user.enabled, passwordChanged: passwordHash !== undefined,
                grantsAdded: after.filter (grant => !before.includes (grant)), grantsRemoved: before.filter (grant => !after.includes (grant)) };
        }, input.revision);
        audit (req, 'user.save', input.user.id, detail);
        // A disabled account loses every session; a new password ends the account's other sessions.
        if (!input.user.enabled) access.endSessions (input.user.id);
        else if (passwordHash !== undefined) access.endSessions (input.user.id, req);
        return res.json ({ revision: result.revision });
    });
    router.delete ('/users/:id', async (req, res) => {
        const input = deletion.parse (req.body);
        let removed = false;
        const result = await store.update (draft => {
            removed = draft.users.some (user => user.id === req.params.id);
            draft.users = draft.users.filter (user => user.id !== req.params.id);
        }, input.revision);
        if (removed) audit (req, 'user.delete', req.params.id);
        access.endSessions (req.params.id);
        return res.json ({ revision: result.revision });
    });
    router.put ('/credentials/:id', async (req, res) => {
        const input = z.strictObject ({ revision, credential: credentialInput }).parse (req.body); const id = idSchema.parse (req.params.id);
        if (input.credential.id !== id) throw Object.assign (Error ('Credential ID cannot be changed'), { status: 400 });
        let detail: Record<string, unknown> = {};
        const result = await store.update (draft => {
            const previous = draft.credentials.find (credential => credential.id === id);
            const { clearPassphrase, ...fields } = input.credential;
            const credential = credentialSchema.parse ({ ...fields, passphrase: clearPassphrase ? undefined : fields.passphrase ?? previous?.passphrase });
            draft.credentials = draft.credentials.filter (item => item.id !== id); draft.credentials.push (credential);
            // Whether the passphrase changed, never the passphrase.
            detail = { created: !previous, passphraseChanged: credential.passphrase !== previous?.passphrase, hasPassphrase: credential.passphrase !== undefined,
                sshIdentityFile: credential.sshIdentityFile ?? null };
        }, input.revision);
        audit (req, 'credential.save', id, detail);
        return res.json ({ revision: result.revision });
    });
    router.delete ('/credentials/:id', async (req, res) => {
        const input = deletion.parse (req.body); const id = idSchema.parse (req.params.id);
        let removed = false;
        const result = await store.update (draft => {
            removed = draft.credentials.some (credential => credential.id === id);
            draft.credentials = draft.credentials.filter (credential => credential.id !== id);
        }, input.revision);
        if (removed) audit (req, 'credential.delete', id);
        return res.json ({ revision: result.revision });
    });
    router.get ('/audit', (req, res) => {
        const { before, limit } = page.parse (req.query);
        res.setHeader ('Cache-Control', 'no-store');
        res.json (state.auditEntries (before, limit));
    });
    return router;
}
