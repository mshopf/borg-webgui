// Access: users × sources with one level per cell (saved when chosen), the "All sources" column with
// inherited levels in italics, the user editor, notifications and metrics, and the audit log.
import { useEffect, useRef, useState } from 'preact/hooks';
import { errorText, json } from './api.js';
import { entry, higher, LEVELS } from './access.js';
import { auditAction, auditDetail } from './config-model.js';
import { CONFLICT, useEditing } from './editing.js';
import { Check, Empty, Notice, Seg, useConfig, useNow, useSession, useStore } from './components.js';
import { when } from './format.js';
import { NotificationsPanel } from './notifications.js';
import type { AdminConfig, AuditEntry, ConfigUser } from './config-model.js';
import type { AccessLevel } from './types.js';

const LEVEL_LABELS: Record<AccessLevel, string> = { none: 'None', browse: 'Browse', restore: 'Restore', operate: 'Operate' };
const LEVEL_CLASSES: Record<AccessLevel, string> = { none: 'n', browse: 'b', restore: 'r', operate: 'o' };
const OPTIONS = LEVELS.map (level => ({ value: level, label: LEVEL_LABELS[level] }));
/** Audit entries per page. */
const AUDIT_PAGE = 100;

type Cell = { user: string; source: string };

export function AccessView () {
    const { config, error } = useConfig ();
    const [cell, setCell] = useState<Cell> ();
    const [editing, setEditing] = useState<string> ();
    const [failure, setFailure] = useState<string> ();
    if (!config) return <div class="page">{error && <Notice>{error}</Notice>}</div>;
    const sources = [...config.sources].sort ((a, b) => a.name.localeCompare (b.name));
    const users = [...config.users].sort ((a, b) => a.id.localeCompare (b.id));
    const columns = sources.length + 3;
    return (
        <div class="page">
            <div class="head">
                <div>
                    <h1>Access</h1>
                    <p class="sub">Browse shows file names. Restore adds restoring and downloading. Operate adds starting and cancelling backups.</p>
                </div>
                <div class="acts"><button type="button" class="btn primary" onClick={() => { setCell (undefined); setEditing ('new'); }}>Add user</button></div>
            </div>
            <div class="stack">
                {failure && <Notice>{failure}</Notice>}
                <section class="panel">
                    <div class="scroll-x">
                        <table class="t mx">
                            <thead><tr><th>User</th><th class="src all">All sources</th>{sources.map (source => <th key={source.id} class="src">{source.name}</th>)}<th /></tr></thead>
                            <tbody>
                                {editing === 'new' && <tr class="ed"><td colSpan={columns}><UserEditor config={config} onClose={() => { setEditing (undefined); }} /></td></tr>}
                                {users.map (user => [
                                    <tr key={user.id} class={(user.enabled ? '' : 'off ') + (editing === user.id ? 'open' : '')}>
                                        <td class="u"><b>{user.id}</b>{(user.admin || !user.enabled) && <small>{[user.admin && 'Administrator', !user.enabled && 'Disabled'].filter (Boolean).join (', ')}</small>}</td>
                                        {user.admin
                                            ? <td class="all adm" colSpan={sources.length + 1}>Full access to all sources, settings and users</td>
                                            : <>
                                                <LevelCell user={user} source="*" sourceName="all sources" open={cell?.user === user.id && cell.source === '*'} onOpen={setCell} onFailure={setFailure} />
                                                {sources.map (source => <LevelCell key={source.id} user={user} source={source.id} sourceName={source.name}
                                                    open={cell?.user === user.id && cell.source === source.id} onOpen={setCell} onFailure={setFailure} />)}
                                            </>}
                                        <td class="acts"><button type="button" class="link" aria-expanded={editing === user.id}
                                            onClick={() => { setCell (undefined); setEditing (editing === user.id ? undefined : user.id); }}>{editing === user.id ? 'Collapse' : 'Edit'}</button></td>
                                    </tr>,
                                    editing === user.id && <tr key={user.id + ' editor'} class="ed"><td colSpan={columns}><UserEditor config={config} saved={user} onClose={() => { setEditing (undefined); }} /></td></tr>
                                ])}
                            </tbody>
                        </table>
                    </div>
                    {!sources.length && <Empty>Levels are set per source; add a source to grant access to it.</Empty>}
                </section>
                <NotificationsPanel config={config} />
                <AuditLog config={config} />
            </div>
        </div>
    );
}

/** One level; the effective level from `*` shows in italics where it is higher than the source's own entry. */
function LevelCell ({ user, source, sourceName, open, onOpen, onFailure }: {
    user: ConfigUser; source: string; sourceName: string; open: boolean; onOpen: (cell: Cell | undefined) => void; onFailure: (message: string | undefined) => void;
}) {
    const store = useStore ();
    const root = useRef<HTMLTableCellElement> (null);
    const [busy, setBusy] = useState (false);
    const own = entry (user.access, source);
    const all = entry (user.access, '*');
    const inherited = source !== '*' && higher (own, all) !== own;
    const shown = source === '*' ? own : higher (own, all);
    useEffect (() => {
        if (!open) return undefined;
        root.current?.querySelector<HTMLButtonElement> ('.pop button[aria-pressed="true"]')?.focus ();
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            onOpen (undefined);
            root.current?.querySelector<HTMLButtonElement> (':scope > button')?.focus ();
        };
        const onClick = (event: MouseEvent) => { if (!root.current?.contains (event.target as Node)) onOpen (undefined); };
        document.addEventListener ('keydown', onKey);
        document.addEventListener ('click', onClick);
        return () => { document.removeEventListener ('keydown', onKey); document.removeEventListener ('click', onClick); };
    }, [open]);
    const choose = async (level: AccessLevel) => {
        onOpen (undefined);
        if (level === own) return;
        const access = { ...user.access };
        if (level === 'none') delete access[source]; else access[source] = level;
        setBusy (true);
        onFailure (undefined);
        try {
            const answer = await json<{ user: ConfigUser }> ('/api/admin/users/' + encodeURIComponent (user.id),
                { method: 'PUT', body: { revision: user.revision, user: { id: user.id, enabled: user.enabled, admin: user.admin, access } } });
            store.saved ('users', answer.user);
        } catch (reason) {
            onFailure ('Not saved: ' + errorText (reason));
            void store.loadConfig ();
        } finally { setBusy (false); }
    };
    return (
        <td class={'lv' + (source === '*' ? ' all' : '')} ref={root}>
            <button type="button" class={'lvl ' + (inherited ? 'i' : LEVEL_CLASSES[shown])} aria-haspopup="true" aria-expanded={open} disabled={busy}
                aria-label={user.id + ' on ' + sourceName + ': ' + LEVEL_LABELS[shown] + (inherited ? ' (from all sources)' : '')}
                onClick={() => { onOpen (open ? undefined : { user: user.id, source }); }}>
                {LEVEL_LABELS[shown]}
            </button>
            {open && (
                <div class="pop" role="dialog" aria-label={'Level of ' + user.id + ' on ' + sourceName}>
                    <Seg small label="Level" options={OPTIONS} value={own} onChange={level => { void choose (level); }} />
                    <p>{user.id} on {sourceName}. Saved when you choose.{inherited ? ' All sources gives ' + LEVEL_LABELS[all] + ' already.' : ''}</p>
                </div>
            )}
        </td>
    );
}

const freshUser = (): ConfigUser => ({ id: '', enabled: true, admin: false, access: {} });
const userPayload = (draft: ConfigUser) => {
    const { id, enabled, admin, access, password } = draft;
    return password ? { id, enabled, admin, access, password } : { id, enabled, admin, access };
};

function UserEditor ({ config, saved, onClose }: { config: AdminConfig; saved?: ConfigUser; onClose: () => void }) {
    const session = useSession ();
    const editing = useEditing ('users', config, saved, freshUser, userPayload);
    const { draft, base, update } = editing;
    const [deleting, setDeleting] = useState (false);
    const self = base?.id === session.user.id;
    const short = draft.password !== undefined && draft.password.length < 12;
    return (
        <div class="edg">
            {editing.stale && <><span /><Notice tone="warn" action={<button type="button" class="btn s" disabled={editing.busy} onClick={() => { void editing.reload (); }}>Reload</button>}>{CONFLICT}</Notice></>}
            {editing.error && <><span /><Notice>{editing.error}</Notice></>}
            {!base && <>
                <span>User name</span>
                <div class="line"><input class="input mono" aria-label="User name" value={draft.id} maxLength={64} autoComplete="off" spellcheck={false}
                    onInput={event => { const id = event.currentTarget.value.trim (); update (item => ({ ...item, id })); }} /></div>
            </>}
            <span>Password</span>
            <div class="line">
                <input class="input wide" type="password" aria-label="Password" autoComplete="new-password" placeholder={base ? 'Unchanged' : 'At least 12 characters'} value={draft.password ?? ''}
                    onInput={event => {
                        const password = event.currentTarget.value;
                        update (item => { const next: ConfigUser = { ...item, password }; if (!password) delete next.password; return next; });
                    }} />
                {short && <span class="hint">At least 12 characters</span>}
                {base && draft.password && <span class="hint">{self ? 'Your other sessions end.' : 'Its sessions end.'}</span>}
            </div>
            <span>Account</span>
            <div class="line">
                <Check checked={draft.enabled} onChange={enabled => { update (item => ({ ...item, enabled })); }}>Can sign in</Check>
                <Check checked={draft.admin} onChange={admin => { update (item => ({ ...item, admin })); }}>Administrator</Check>
            </div>
            <span />
            <div class="line">
                <button type="button" class="btn s primary" disabled={editing.busy || editing.stale || short || (!base && !draft.password) || (base !== undefined && editing.changed === 0)}
                    onClick={() => { void editing.save ().then (stored => { if (stored && !base) onClose (); }); }}>Save user</button>
                <button type="button" class="btn s" onClick={onClose}>{base && editing.changed === 0 ? 'Close' : 'Cancel'}</button>
                {base && !self && (deleting
                    ? <><span class="hint">Delete {base.id}? Its sessions end.</span><button type="button" class="btn s danger" disabled={editing.busy || editing.stale} onClick={() => { void editing.remove ().then (done => { if (done) onClose (); }); }}>Delete user</button></>
                    : <button type="button" class="btn s ghost danger" onClick={() => { setDeleting (true); }}>Delete user</button>)}
            </div>
        </div>
    );
}

function AuditLog ({ config }: { config: AdminConfig }) {
    const now = useNow ();
    const [entries, setEntries] = useState<AuditEntry[]> ([]);
    const [more, setMore] = useState (false);
    const [loading, setLoading] = useState (false);
    const [error, setError] = useState<string> ();
    const merge = (found: AuditEntry[]) => {
        setEntries (current => {
            const byId = new Map (current.map (item => [item.id, item]));
            for (const item of found) byId.set (item.id, item);
            return [...byId.values ()].sort ((a, b) => b.id - a.id);
        });
    };
    const load = async (before?: string) => {
        setLoading (true);
        setError (undefined);
        try {
            const found = await json<AuditEntry[]> ('/api/admin/audit?limit=' + String (AUDIT_PAGE) + (before ? '&before=' + encodeURIComponent (before) : ''));
            merge (found);
            if (before || !entries.length) setMore (found.length >= AUDIT_PAGE);
        } catch (reason) { setError (errorText (reason)); }
        finally { setLoading (false); }
    };
    // Every configuration change adds an entry: load the newest page again.
    useEffect (() => { void load (); }, [config]);
    const today = new Date (now);
    return (
        <section class="panel">
            <h2 class="ph">Audit log</h2>
            {error && <Notice>{error}</Notice>}
            {entries.length ? (
                <div class="scroll-x">
                    <table class="t audit">
                        <thead><tr><th>Time</th><th>User</th><th>Action</th><th>Target</th><th>Details</th></tr></thead>
                        <tbody>
                            {entries.map (item => (
                                <tr key={item.id}>
                                    <td class="nowrap" title={item.at}>{when (new Date (item.at), today)}</td>
                                    <td>{item.user}</td>
                                    <td class="nowrap">{auditAction (item.action)}</td>
                                    <td class="mono">{item.target}</td>
                                    <td class="muted detail">{auditDetail (item.detail)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : !loading && <Empty>No entries yet.</Empty>}
            {more && <div class="more"><button type="button" class="btn s" disabled={loading} onClick={() => { void load (entries.at (-1)?.at); }}>{loading ? 'Loading…' : 'Load older'}</button></div>}
        </section>
    );
}
