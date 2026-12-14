// Repositories and the credentials they (and SSH pull sources) use: lists with inline editors,
// Initialize, checks, key export, sizes and free space, and write-only passphrases.
import { useState } from 'preact/hooks';
import { errorText, exportKey, json } from './api.js';
import { slug } from './config-model.js';
import { CONFLICT, useEditing } from './editing.js';
import { Check, Empty, NumberInput, Notice, Seg, StatusLabel, useConfig, useNow, useStore } from './components.js';
import { ago, bytes, dateTime, when } from './format.js';
import { active } from './jobs-model.js';
import { repositoryFlags } from './overview-model.js';
import { formatRoute } from './route.js';
import type { AdminConfig, Credential, Repository } from './config-model.js';
import type { Job, OverviewRepository } from './types.js';

const COMPACT_OPTIONS = [{ value: 'never', label: 'Never' }, { value: 'after-prune', label: 'After pruning' }, { value: 'weekly', label: 'Weekly' }] as const;

/** The active check of a repository, if any. */
function activeCheck (jobs: Iterable<Job>, repository: string): Job | undefined {
    for (const job of jobs) if (job.kind === 'check' && job.repositoryId === repository && active (job.state)) return job;
    return undefined;
}
const lower = (text: string) => text.charAt (0).toLowerCase () + text.slice (1);
/** When the repository was last checked: plain when fine, a warning when overdue, a failure when the check failed or did not complete. */
export function LastCheck ({ repository, overdue, now }: { repository?: OverviewRepository; overdue: boolean; now: number }) {
    const store = useStore ();
    if (repository && activeCheck (store.jobs.values (), repository.id)) return <StatusLabel tone="run">Checking</StatusLabel>;
    const at = repository?.lastCheckAt;
    if (!at) return overdue ? <StatusLabel tone="warn">Never</StatusLabel> : <span class="faint">Never</span>;
    const date = new Date (at), text = ago (date, new Date (now));
    if (repository.lastCheckResult === 'failed') return <StatusLabel tone="fail" title={dateTime (date)}>Failed {lower (text)}</StatusLabel>;
    if (repository.lastCheckResult === 'incomplete') return <StatusLabel tone="fail" title={dateTime (date)}>Incomplete {lower (text)}</StatusLabel>;
    return overdue ? <StatusLabel tone="warn" title={dateTime (date)}>{text}</StatusLabel> : <span title={dateTime (date)}>{text}</span>;
}
/** Free space of a local repository's file system, with a bar of the used part. */
export function DiskFree ({ repository, low }: { repository?: OverviewRepository; low: boolean }) {
    const free = repository?.freeBytes, total = repository?.totalBytes;
    if (typeof free !== 'number' || !total) return <span class="faint">Not reported</span>;
    const used = Math.min (100, Math.max (0, Math.round ((total - free) * 100 / total)));
    return (
        <span class={low ? 'disk low' : 'disk'} title={bytes (free) + ' of ' + bytes (total) + ' free'}>
            <span class="b" aria-hidden="true"><i style={{ width: String (used) + '%' }} /></span>{bytes (free)}
        </span>
    );
}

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
    const now = useNow ();
    const credentials = new Map (config.credentials.map (credential => [credential.id, credential]));
    const live = new Map ((store.overview?.repositories ?? []).map (repository => [repository.id, repository]));
    const rows = [...config.repositories].sort ((a, b) => a.name.localeCompare (b.name));
    return (
        <section class="panel">
            <h2 class="ph">Repositories<span class="acts"><button type="button" class="btn s" onClick={() => { onToggle ('new'); }}>Add repository</button></span></h2>
            <div class="scroll-x">
                <table class="t dests">
                    <thead><tr><th>Repository</th><th>Location</th><th>Credential</th><th>Used by</th><th class="r" title="Deduplicated size of all archives">Size</th><th>Disk free</th><th>Last check</th><th>Now</th><th /></tr></thead>
                    <tbody>
                        {open === 'new' && <tr class="ed"><td colSpan={9}><RepositoryEditor config={config} onClose={onClose} /></td></tr>}
                        {rows.map (repository => {
                            const credential = repository.credential === undefined ? undefined : credentials.get (repository.credential);
                            const status = live.get (repository.id);
                            const lock = status?.lock;
                            const flags = store.overview ? repositoryFlags (store.overview, repository.id) : { overdue: false, low: false };
                            const used = users (config, repository.id);
                            return [
                                <tr key={repository.id} class={open === repository.id ? 'open' : undefined}>
                                    <td class="nm"><div>{repository.name}</div><span class="mono">{repository.id}</span></td>
                                    <td class="mono">{repository.location}</td>
                                    <td>{credential ? <>{credential.name} {credential.hasPassphrase ? <span class="tag">Passphrase</span> : <span class="tag">No passphrase</span>}</> : <span class="faint">None</span>}</td>
                                    <td class="ellipsis" title={used.join ('\n')}>{used.length ? used.join (', ') : <span class="faint">Unused</span>}</td>
                                    <td class="r nowrap">{typeof status?.sizeBytes === 'number' ? bytes (status.sizeBytes) : <span class="faint">Unknown</span>}</td>
                                    <td class="nowrap"><DiskFree repository={status} low={flags.low} /></td>
                                    <td class="nowrap"><LastCheck repository={status} overdue={flags.overdue} now={now} /></td>
                                    <td title={lock ? [...lock.holders, ...lock.waiting].join ('\n') || undefined : undefined}>
                                        {lock?.holders.length ? <StatusLabel tone="run">In use</StatusLabel> : <span class="faint">Idle</span>}
                                    </td>
                                    <td class="acts"><button type="button" class="link" aria-expanded={open === repository.id} onClick={() => { onToggle (repository.id); }}>{open === repository.id ? 'Collapse' : 'Edit'}</button></td>
                                </tr>,
                                open === repository.id && <tr key={repository.id + ' editor'} class="ed"><td colSpan={9}><RepositoryEditor config={config} saved={repository} onClose={onClose} /></td></tr>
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
    const store = useStore ();
    const now = useNow ();
    const editing = useEditing ('repositories', config, saved, freshRepository);
    const { draft, base, update } = editing;
    const [deleting, setDeleting] = useState (false);
    const [job, setJob] = useState<Job> ();
    const [checkJob, setCheckJob] = useState<Job> ();
    const [exporting, setExporting] = useState (false);
    const [error, setError] = useState<string> ();
    const credential = config.credentials.find (item => item.id === base?.credential);
    const used = base ? users (config, base.id) : [];
    const status = base ? store.overview?.repositories?.find (item => item.id === base.id) : undefined;
    const checking = base ? activeCheck (store.jobs.values (), base.id) : undefined;
    const checkLink = (checking ?? checkJob)?.id ?? status?.lastCheckJob ?? undefined;
    const maintenance = (change: Partial<Repository['maintenance']>) => { update (item => ({ ...item, maintenance: { ...item.maintenance, ...change } })); };
    const url = (action: string) => '/api/admin/repositories/' + encodeURIComponent (base?.id ?? '') + '/' + action;
    const initialize = async () => {
        if (!base) return;
        setError (undefined);
        try { setJob (await json<Job> (url ('initialize'), { method: 'POST', body: {} })); }
        catch (reason) { setError ('Not initialized: ' + errorText (reason)); }
    };
    const check = async () => {
        if (!base) return;
        setError (undefined);
        try { setCheckJob (await json<Job> (url ('check'), { method: 'POST', body: {} })); }
        catch (reason) { setError ('Check not started: ' + errorText (reason)); }
    };
    const saveKey = async () => {
        if (!base) return;
        setExporting (true);
        setError (undefined);
        try { await exportKey (base.id); }
        catch (reason) { setError ('Key not exported: ' + errorText (reason)); }
        finally { setExporting (false); }
    };
    return (
        <div class="edg">
            {editing.stale && <><span /><Notice tone="warn" action={<button type="button" class="btn s" disabled={editing.busy} onClick={() => { void editing.reload (); }}>Reload</button>}>{CONFLICT}</Notice></>}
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
            <span>Compact</span>
            <div class="line">
                <Seg small label="Compact" options={COMPACT_OPTIONS} value={draft.maintenance.compact} onChange={compact => { maintenance ({ compact }); }} />
                {draft.maintenance.compact === 'weekly' && <span class="hint">Sundays at the maintenance time</span>}
            </div>
            <span>Check</span>
            <div class="line">
                <span class="num">Every <NumberInput label="Check every so many days" value={draft.maintenance.checkEveryDays} min={0} max={3650} onChange={checkEveryDays => { maintenance ({ checkEveryDays }); }} /> days</span>
                <Check checked={draft.maintenance.verifyData} onChange={verifyData => { maintenance ({ verifyData }); }}>Verify data</Check>
                <span class="hint">{draft.maintenance.checkEveryDays === 0 ? '0: only when started here' : draft.maintenance.verifyData ? 'Reads every archive; takes long' : 'At the maintenance time'}</span>
            </div>
            {base && <>
                <span>Last check</span>
                <div class="line">
                    <LastCheck repository={status} overdue={store.overview ? repositoryFlags (store.overview, base.id).overdue : false} now={now} />
                    <button type="button" class="btn s" disabled={checking !== undefined} title={base.maintenance.verifyData ? 'borg check --verify-data' : 'borg check'} onClick={() => { void check (); }}>Run check</button>
                    {checkLink && <a href={formatRoute ({ view: 'jobs', id: checkLink })}>{checking ?? checkJob ? 'Show check in Jobs' : 'Open log'}</a>}
                </div>
                <span>Key</span>
                <div class="line">
                    {base.keyExportedAt ? <span title={dateTime (new Date (base.keyExportedAt))}>Exported {lower (when (new Date (base.keyExportedAt), new Date (now)))}</span> : <span class="faint">Never exported</span>}
                    <button type="button" class="btn s" disabled={exporting || editing.changed > 0} title={editing.changed > 0 ? 'Save or discard the changes first' : 'borg key export'}
                        onClick={() => { void saveKey (); }}>Export key</button>
                    <span class="hint">Keep the file apart from the backups.</span>
                </div>
                <span>Borg ID</span>
                <div class="line">
                    {base.borgId ? <>
                        <span class="mono ink">{base.borgId}</span>
                        <Check checked={draft.borgId === null} onChange={forget => { update (item => ({ ...item, borgId: forget ? null : base.borgId })); }}>Forget it</Check>
                        <span class="hint">A backup fails when it finds another repository at this location.</span>
                    </> : <span class="faint">Recorded from the first backup</span>}
                </div>
            </>}
            <span />
            <div class="line">
                <button type="button" class="btn s primary" disabled={editing.busy || editing.stale || (base !== undefined && editing.changed === 0)} onClick={() => { void editing.save (); }}>Save repository</button>
                <button type="button" class="btn s" onClick={onClose}>{base && editing.changed === 0 ? 'Close' : 'Cancel'}</button>
                {base && <>
                    <button type="button" class="btn s" disabled={!credential?.hasPassphrase || editing.changed > 0} onClick={() => { void initialize (); }}
                        title={credential?.hasPassphrase ? 'Initialize an encrypted Borg repository' : 'Needs a credential with a passphrase'}>Initialize</button>
                    {job && <a href={formatRoute ({ view: 'jobs', id: job.id })}>Initialization queued</a>}
                    {deleting
                        ? <><span class="hint">Delete {base.name}? The repository itself stays.</span><button type="button" class="btn s danger" disabled={editing.busy || editing.stale} onClick={() => { void editing.remove ().then (done => { if (done) onClose (); }); }}>Delete repository</button></>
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
            {editing.stale && <><span /><Notice tone="warn" action={<button type="button" class="btn s" disabled={editing.busy} onClick={() => { void editing.reload (); }}>Reload</button>}>{CONFLICT}</Notice></>}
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
                <button type="button" class="btn s primary" disabled={editing.busy || editing.stale || (base !== undefined && editing.changed === 0)} onClick={() => { void editing.save (); }}>Save credential</button>
                <button type="button" class="btn s" onClick={onClose}>{base && editing.changed === 0 ? 'Close' : 'Cancel'}</button>
                {base && (deleting
                    ? <><span class="hint">Delete {base.name} and its stored passphrase?</span><button type="button" class="btn s danger" disabled={editing.busy || editing.stale} onClick={() => { void editing.remove ().then (done => { if (done) onClose (); }); }}>Delete credential</button></>
                    : <button type="button" class="btn s ghost danger" disabled={used.length > 0} title={used.length ? 'Used by ' + used.join (', ') : undefined} onClick={() => { setDeleting (true); }}>Delete credential</button>)}
            </div>
        </div>
    );
}
