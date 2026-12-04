// Builds version 2 configurations for tests from the compact version 1 destination shape.
const { migrateDocument } = require ('../dist/management-migrate');
const { destinationPlan } = require ('../dist/destinations');

/** A version 2 document from v1-style backups ({ id, name, mode, repository, sources, sourceId?, ... }). */
function documentOf (backups = [], credentials = []) {
    return migrateDocument ({ version: 1, backups, users: [], credentials }).document;
}
/** The plan of one v1-style backup; `credential` ({ id, name, passphrase?, sshIdentityFile? }) becomes its repository's. */
function planOf (backup, credential) {
    const plan = destinationPlan (documentOf ([{ ...backup, ...credential ? { credentialId: credential.id } : {} }], credential ? [{ id: credential.id, name: credential.name, sshIdentityFile: credential.sshIdentityFile }] : []), backup.id);
    if (!plan) throw Error ('No plan for ' + backup.id);
    if (credential?.passphrase !== undefined) {
        plan.repository.credential = { ...plan.repository.credential, passphrase: credential.passphrase };
        if (plan.originCredential) plan.originCredential = { ...plan.originCredential, passphrase: credential.passphrase };
    }
    return plan;
}
/** Replaces the store's sources, repositories and credentials (with passphrases) and adds `users` (version 2 shape). */
async function seed (store, { backups = [], credentials = [], users = [] } = {}) {
    const document = documentOf (backups, credentials);
    return store.update ((draft, secrets) => {
        draft.sources = document.sources;
        draft.repositories = document.repositories;
        draft.credentials = document.credentials;
        draft.users.push (...users);
        for (const credential of credentials) if (credential.passphrase !== undefined) secrets.set (credential.id, credential.passphrase);
    });
}
module.exports = { documentOf, planOf, seed };
