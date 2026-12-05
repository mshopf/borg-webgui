// Repositories and the credentials they (and SSH pull sources) use: lists with inline editors,
// Initialize, and write-only passphrases.
import { useState } from 'preact/hooks';
import { errorText, json } from './api.js';
import { slug } from './config-model.js';
import { CONFLICT, useEditing } from './editing.js';
import { Check, Empty, Notice, StatusLabel, useConfig, useStore } from './components.js';
import { formatRoute } from './route.js';
import type { AdminConfig, Credential, Repository } from './config-model.js';
import type { Job } from './types.js';

type Open = { kind: 'repository' | 'credential'; id: string } | undefined;

export function RepositoriesView () {
    const { config, error } = useConfig ();
    const [open, setOpen] = useState<Open> ();
    if (!config) return <div class="page">{error && <Notice>{error}</Notice>}</div>;
    const toggle = (kind: 'repository' | 'credential', id: string) => { setOpen (open?.kind === kind && open.id === id ? undefined : { kind, id }); };
    return (
        <div class="page">
            <div class="head"><h1>Repositories</h1></div>
            <div class="stack">
                <Repositories config={config} open={open?.kind === 'repository' ? open.id : undefined} onToggle={id => { toggle ('repository', id); }} onClose={() => { setOpen (undefined); }} />
                <Credentials config={config} open={open?.kind === 'credential' ? open.id : undefined} onToggle={id => { toggle ('credential', id); }} onClose={() => { setOpen (undefined); }} />
            </div>
        </div>
    );
}

/** "File server to Local array" for every destination on a repository. */
function users (config: AdminConfig, repository: string): string[] {
    return config.sources.flatMap (source => source.destinations.filter (destination => destination.repository === repository)
        .map (destination => source.name === destination.name ? source.name : source.name + ' to ' + destination.name));
}

function Repositories ({ config, open, onToggle, onClose }: { config: AdminConfig; open?: string; onToggle: (id: string) => void; onClose: () => void }) {
    const store = useStore ();
    const credentials = new Map (config.credentials.map (credential => [credential.id, credential]));
    const locks = new Map ((store.overview?.repositories ?? []).map (repository => [repository.id, repository.lock]));
    const rows = [...config.repositories].sort ((a, b) => a.name.localeCompare (b.name));
    return (
        <section class="panel">
            <h2 class="ph">Repositories<span class="acts"><button type="button" class="btn s" onClick={() => { onToggle ('new'); }}>Add repository</button></span></h2>
            <div class="scroll-x">
                <table class="t dests">
                    <thead><tr><th>Repository</th><th>Location</th><th>Credential</th><th>Used by</th><th>Borg ID</th><th>Now</th><th /></tr></thead>
                    <tbody>
                        {open === 'new' && <tr class="ed"><td colSpan={7}><RepositoryEditor config={config} onClose={onClose} /></td></tr>}
                        {rows.map (repository => {
                            const credential = repository.credential === undefined ? undefined : credentials.get (repository.credential);
                            const lock = locks.get (repository.id);
                            const used = users (config, repository.id);
                            return [
                                <tr key={repository.id} class={open === repository.id ? 'open' : undefined}>
                                    <td class="nm"><div>{repository.name}</div><span class="mono">{repository.id}</span></td>
                                    <td class="mono">{repository.location}</td>
                                    <td>{credential ? <>{credential.name} {credential.hasPassphrase ? <span class="tag">Passphrase</span> : <span class="tag">No passphrase</span>}</> : <span class="faint">None</span>}</td>
                                    <td class="ellipsis" title={used.join ('\n')}>{used.length ? used.join (', ') : <span class="faint">Unused</span>}</td>
                                    <td>{repository.borgId ? <span class="mono" title={repository.borgId}>{repository.borgId.slice (0, 8)}</span> : <span class="faint">Not recorded</span>}</td>
                                    <td title={lock ? [...lock.holders, ...lock.waiting].join ('\n') || undefined : undefined}>
                                        {lock?.holders.length ? <StatusLabel tone="run">In use</StatusLabel> : <span class="faint">Idle</span>}
                                    </td>
                                    <td class="acts"><button type="button" class="link" aria-expanded={open === repository.id} onClick={() => { onToggle (repository.id); }}>{open === repository.id ? 'Collapse' : 'Edit'}</button></td>
                                </tr>,
                                open === repository.id && <tr key={repository.id + ' editor'} class="ed"><td colSpan={7}><RepositoryEditor config={config} saved={repository} onClose={onClose} /></td></tr>
                            ];
                        })}
                    </tbody>
                </table>
            </div>
            {!rows.length && open !== 'new' && <Empty>No repositories yet. Add one before adding destinations to a source.</Empty>}
        </section>
    );
}

const freshRepository = (): Repository => ({ id: '', name: '', location: '', maintenance: { compact: 'never', checkEveryDays: 0, verifyData: false }, keyExportedAt: null });

function RepositoryEditor ({ config, saved, onClose }: { config: AdminConfig; saved?: Repository; onClose: () => void }) {
    const editing = useEditing ('repositories', config, saved, freshRepository);
    const { draft, base, update } = editing;
    const [deleting, setDeleting] = useState (false);
    const [job, setJob] = useState<Job> ();
    const [error, setError] = useState<string> ();
    const credential = config.credentials.find (item => item.id === base?.credential);
    const used = base ? users (config, base.id) : [];
    const initialize = async () => {
        if (!base) return;
        setError (undefined);
        try { setJob (await json<Job> ('/api/admin/repositories/' + encodeURIComponent (base.id) + '/initialize', { method: 'POST', body: {} })); }
        catch (reason) { setError ('Not initialized: ' + errorText (reason)); }
    };
    return (
        <div class="edg">
            {editing.stale && <><span /><Notice tone="warn" action={<button type="button" class="btn s" onClick={editing.reload}>Reload</button>}>{CONFLICT}</Notice></>}
            {(editing.error ?? error) && <><span /><Notice>{editing.error ?? error}</Notice></>}
            <span>Name</span>
            <div class="line"><input class="input" aria-label="Repository name" value={draft.name} maxLength={120} onInput={event => {
                const name = event.currentTarget.value;
                update (item => ({ ...item, name, id: !base && item.id === slug (item.name) ? slug (name) : item.id }));
            }} />
            {!base && <label class="hint">ID <input class="input mono" aria-label="Repository ID" value={draft.id} maxLength={64} spellcheck={false} onInput={event => { const id = event.currentTarget.value; update (item => ({ ...item, id })); }} /></label>}
            </div>
            <span>Location</span>
            <div class="line">
                <input class="input mono wide" aria-label="Location" value={draft.location} spellcheck={false} placeholder="/backup/borg or ssh://user@host/./path"
                    onInput={event => { const location = event.currentTarget.value.trim (); update (item => ({ ...item, location })); }} />
                {base?.borgId && draft.location !== base.location && <span class="hint">A new location forgets the recorded Borg ID.</span>}
            </div>
            <span>Credential</span>
            <div class="line">
                <select class="select wide" aria-label="Credential" value={draft.credential ?? ''} onChange={event => {
                    const value = event.currentTarget.value;
                    update (item => { const next: Repository = { ...item, credential: value }; if (!value) delete next.credential; return next; });
                }}>
                    <option value="">None</option>
                    {config.credentials.map (item => <option key={item.id} value={item.id}>{item.name}{item.hasPassphrase ? '' : ', no passphrase'}</option>)}
                </select>
            </div>
            <span>Maintenance</span>
            <div class="line">
                <Check checked={draft.maintenance.compact === 'after-prune'} onChange={on => { update (item => ({ ...item, maintenance: { ...item.maintenance, compact: on ? 'after-prune' : 'never' } })); }}>
                    Compact after pruning
                </Check>
            </div>
            {base?.borgId && <>
                <span>Borg ID</span>
                <div class="line">
                    <span class="mono ink">{base.borgId}</span>
                    <Check checked={draft.borgId === null} onChange={forget => { update (item => ({ ...item, borgId: forget ? null : base.borgId })); }}>Forget it</Check>
                    <span class="hint">A backup fails when it finds another repository at this location.</span>
                </div>
            </>}
            <span />
            <div class="line">
                <button type="button" class="btn s primary" disabled={editing.busy || (base !== undefined && editing.changed === 0)} onClick={() => { void editing.save (); }}>Save repository</button>
                <button type="button" class="btn s" onClick={onClose}>{base && editing.changed === 0 ? 'Close' : 'Cancel'}</button>
                {base && <>
                    <button type="button" class="btn s" disabled={!credential?.hasPassphrase || editing.changed > 0} onClick={() => { void initialize (); }}
                        title={credential?.hasPassphrase ? 'borg init --encryption repokey-blake2' : 'Needs a credential with a passphrase'}>Initialize</button>
                    {job && <a href={formatRoute ({ view: 'jobs', id: job.id })}>Initialization queued</a>}
                    {deleting
                        ? <><span class="hint">Delete {base.name}? The repository itself stays.</span><button type="button" class="btn s danger" onClick={() => { void editing.remove ().then (done => { if (done) onClose (); }); }}>Delete repository</button></>
                        : <button type="button" class="btn s ghost danger" disabled={used.length > 0} title={used.length ? 'Used by ' + used.join (', ') : undefined} onClick={() => { setDeleting (true); }}>Delete repository</button>}
                </>}
            </div>
        </div>
    );
}

/** Repositories and SSH pull sources using a credential. */
function credentialUsers (config: AdminConfig, id: string): string[] {
    return [...config.repositories.filter (repository => repository.credential === id).map (repository => repository.name),
        ...config.sources.filter (source => source.origin.type === 'ssh-pull' && source.origin.credential === id).map (source => source.name + ' (SSH pull)')];
}

function Credentials ({ config, open, onToggle, onClose }: { config: AdminConfig; open?: string; onToggle: (id: string) => void; onClose: () => void }) {
    const rows = [...config.credentials].sort ((a, b) => a.name.localeCompare (b.name));
    return (
        <section class="panel">
            <h2 class="ph">Credentials<span class="acts"><button type="button" class="btn s" onClick={() => { onToggle ('new'); }}>Add credential</button></span></h2>
            <div class="scroll-x">
                <table class="t dests">
                    <thead><tr><th>Credential</th><th>Passphrase</th><th>SSH key</th><th>Used by</th><th /></tr></thead>
                    <tbody>
                        {open === 'new' && <tr class="ed"><td colSpan={5}><CredentialEditor config={config} onClose={onClose} /></td></tr>}
                        {rows.map (credential => {
                            const used = credentialUsers (config, credential.id);
                            return [
                                <tr key={credential.id} class={open === credential.id ? 'open' : undefined}>
                                    <td class="nm"><div>{credential.name}</div><span class="mono">{credential.id}</span></td>
                                    <td>{credential.hasPassphrase ? 'Set' : <span class="faint">None</span>}</td>
                                    <td class="mono">{credential.sshIdentityFile ?? <span class="faint">Default</span>}</td>
                                    <td class="ellipsis" title={used.join ('\n')}>{used.length ? used.join (', ') : <span class="faint">Unused</span>}</td>
                                    <td class="acts"><button type="button" class="link" aria-expanded={open === credential.id} onClick={() => { onToggle (credential.id); }}>{open === credential.id ? 'Collapse' : 'Edit'}</button></td>
                                </tr>,
                                open === credential.id && <tr key={credential.id + ' editor'} class="ed"><td colSpan={5}><CredentialEditor config={config} saved={credential} onClose={onClose} /></td></tr>
                            ];
                        })}
                    </tbody>
                </table>
            </div>
            {!rows.length && open !== 'new' && <Empty>No credentials yet. Repositories with a passphrase and SSH pull sources with their own key need one.</Empty>}
        </section>
    );
}

const freshCredential = (): Credential => ({ id: '', name: '' });
/** Only what the API takes: the passphrase only when typed, removal only when asked for. */
function credentialPayload (draft: Credential): Credential {
    const { id, name, sshIdentityFile, passphrase, clearPassphrase } = draft;
    return { id, name, ...sshIdentityFile ? { sshIdentityFile } : {}, ...passphrase ? { passphrase } : {}, ...clearPassphrase ? { clearPassphrase } : {} };
}

function CredentialEditor ({ config, saved, onClose }: { config: AdminConfig; saved?: Credential; onClose: () => void }) {
    const editing = useEditing ('credentials', config, saved, freshCredential, credentialPayload);
    const { draft, base, update } = editing;
    const [deleting, setDeleting] = useState (false);
    const used = base ? credentialUsers (config, base.id) : [];
    return (
        <div class="edg">
            {editing.stale && <><span /><Notice tone="warn" action={<button type="button" class="btn s" onClick={editing.reload}>Reload</button>}>{CONFLICT}</Notice></>}
            {editing.error && <><span /><Notice>{editing.error}</Notice></>}
            <span>Name</span>
            <div class="line"><input class="input" aria-label="Credential name" value={draft.name} maxLength={120} onInput={event => {
                const name = event.currentTarget.value;
                update (item => ({ ...item, name, id: !base && item.id === slug (item.name) ? slug (name) : item.id }));
            }} />
            {!base && <label class="hint">ID <input class="input mono" aria-label="Credential ID" value={draft.id} maxLength={64} spellcheck={false} onInput={event => { const id = event.currentTarget.value; update (item => ({ ...item, id })); }} /></label>}
            </div>
            <span>Passphrase</span>
            <div class="line">
                <input class="input wide" type="password" aria-label="Passphrase" autoComplete="new-password" disabled={draft.clearPassphrase === true} value={draft.passphrase ?? ''}
                    placeholder={base?.hasPassphrase ? 'Unchanged' : 'None'} onInput={event => {
                        const passphrase = event.currentTarget.value;
                        update (item => { const next: Credential = { ...item, passphrase }; if (!passphrase) delete next.passphrase; return next; });
                    }} />
                {base?.hasPassphrase && <Check checked={draft.clearPassphrase === true} onChange={clear => {
                    update (item => { const next: Credential = { ...item, clearPassphrase: clear }; delete next.passphrase; if (!clear) delete next.clearPassphrase; return next; });
                }}>Remove passphrase</Check>}
            </div>
            <span>SSH key</span>
            <div class="line"><input class="input mono wide" aria-label="SSH key file" value={draft.sshIdentityFile ?? ''} spellcheck={false} placeholder="/root/.ssh/id_ed25519"
                onInput={event => {
                    const file = event.currentTarget.value.trim ();
                    update (item => { const next: Credential = { ...item, sshIdentityFile: file }; if (!file) delete next.sshIdentityFile; return next; });
                }} /></div>
            <span />
            <div class="line">
                <button type="button" class="btn s primary" disabled={editing.busy || (base !== undefined && editing.changed === 0)} onClick={() => { void editing.save (); }}>Save credential</button>
                <button type="button" class="btn s" onClick={onClose}>{base && editing.changed === 0 ? 'Close' : 'Cancel'}</button>
                {base && (deleting
                    ? <><span class="hint">Delete {base.name} and its stored passphrase?</span><button type="button" class="btn s danger" onClick={() => { void editing.remove ().then (done => { if (done) onClose (); }); }}>Delete credential</button></>
                    : <button type="button" class="btn s ghost danger" disabled={used.length > 0} title={used.length ? 'Used by ' + used.join (', ') : undefined} onClick={() => { setDeleting (true); }}>Delete credential</button>)}
            </div>
        </div>
    );
}
