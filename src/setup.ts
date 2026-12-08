import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import argon2 from 'argon2';
import { ManagementStore, configurationDirectory, prepareDocument, readJson } from './config/management-store';
import { convertLegacyConfig, initializeJsonSettings } from './config/config';
import { userSchema } from './config/management-schema';
import { StateStore } from './state/state-store';

async function exists (filename: string): Promise<boolean> {
    try { await fs.access (filename); return true; } catch { return false; }
}
/** Opens the configuration, which migrates it if necessary; the migration is audited. */
async function openStore (legacyUsers?: Record<string, { pwd: string }>): Promise<ManagementStore> {
    // The server may be running: its active jobs must not be marked as interrupted.
    const state = await StateStore.open (path.resolve ('var'), new Date (), { recover: false });
    try {
        return await ManagementStore.open (configurationDirectory (), { legacyUsers, removeOrphans: false, audit: (action, target, detail) => {
            state.audit ('system', action, target, detail);
            console.log ('Migrated the configuration: ' + JSON.stringify (detail));
        }, report: lines => { for (const line of lines) console.log (line); } });
    } finally { state.close (); }
}

/**
 * `setup -- migrate [--drop-hooks]`: converts config.js into etc/server.json and imports its users, then
 * migrates etc/management.json to version 2. Without config.js only the latter happens.
 */
async function migrate (dropHooks: boolean): Promise<void> {
    const directory = configurationDirectory ();
    await fs.mkdir (directory, { recursive: true, mode: 0o700 });
    const serverFile = path.join (directory, 'server.json');
    const managementFile = path.join (directory, 'management.json');
    let users: Record<string, { pwd: string }> | undefined;
    const written = await exists (serverFile);
    // Without management.json, a previous attempt stopped after writing server.json: its users are still due.
    if (await exists ('config.js') && (!written || !await exists (managementFile))) {
        const conversion = convertLegacyConfig (await fs.readFile ('config.js', 'utf8'), dropHooks);
        // Users are imported only into a new management.json; an existing one already holds them.
        if (!await exists (managementFile)) users = conversion.users;
        if (!written) {
            // The whole conversion must be valid before the first file is written.
            prepareDocument (await readJson (managementFile), conversion.settings, users);
            await fs.writeFile (serverFile, JSON.stringify (conversion.settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
            if (conversion.droppedHooks.length) console.log ('Left out hooks: ' + conversion.droppedHooks.join (', '));
            console.log ('Wrote ' + serverFile + '. config.js is no longer read; keep it for reference or delete it.');
        }
    }
    if (!await exists (serverFile)) throw Error ('Nothing to migrate: neither config.js nor ' + serverFile + ' exists');
    await openStore (users);
    console.log ('The configuration is up to date.');
}

async function createAdministrator (id: string): Promise<void> {
    if (!process.stdin.isTTY) throw Error ('Run setup from an interactive terminal');
    process.stdout.write ('New administrator password (at least 12 characters): ');
    const muted = new Writable ({ write (_chunk, _encoding, callback) { callback (); } });
    const terminal = createInterface ({ input: process.stdin, output: muted, terminal: true });
    let password: string;
    try { password = await terminal.question (''); } finally { terminal.close (); process.stdout.write ('\n'); }
    if (password.length < 12 || password.length > 1024) throw Error ('Password must contain 12–1024 characters');
    const directory = configurationDirectory ();
    await fs.mkdir (directory, { recursive: true, mode: 0o700 });
    await initializeJsonSettings (directory);
    const store = await openStore ();
    const user = userSchema.parse ({ id, createdAt: new Date ().toISOString (), enabled: true, admin: true, access: {}, passwordHash: await argon2.hash (password) });
    await store.update (draft => {
        if (draft.users.some (existing => existing.id === id)) throw Error ('User already exists; change it in the access administration');
        draft.users.push (user);
    });
    console.log ('Administrator created. Start the server with npm start and sign in.');
}

const [command, ...options] = process.argv.slice (2);
const task = command === 'migrate' ? migrate (options.includes ('--drop-hooks')) : createAdministrator (command ?? 'admin');
void task.catch ((error: unknown) => { console.error (error instanceof Error ? error.message : 'Setup failed'); process.exitCode = 1; });
