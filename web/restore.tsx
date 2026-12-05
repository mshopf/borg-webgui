// Restore browser: one backup destination's tree, either with all versions of every entry or as one
// backup, an archive timeline per entry, and the restore tray (restore, or download as a tar file).
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { ApiError, errorText, json, openDownload, pathUrl, request } from './api.js';
import { parseArchives, workingDay } from './archives.js';
import { atLeast } from './access.js';
import { bytes, count, date } from './format.js';
import { restoreTarget, stateLabel, tone } from './jobs-model.js';
import { IndexChanged, RestoreModel } from './restore-model.js';
import { byName, entryPath } from './selection.js';
import { Check, Empty, Notice, Seg, StatusLabel, useNow, useStore } from './components.js';
import { Ruler, VersionBars } from './timeline.js';
import { formatRoute, navigate } from './route.js';
import { inLatestVersion, lastArchive, present, versions } from './versions.js';
import type { Loader } from './restore-model.js';
import type { Entry } from './selection.js';
import type { RestoreMode, Route } from './route.js';
import type { AccessLevel, ArchivePage, ClientConfig, Job, Overview, Status, TreeNode } from './types.js';

type RestoreRoute = Extract<Route, { view: 'restore' }>;
const ROW_HEIGHT = 30;
/** Rows rendered above and below the visible ones. */
const OVERSCAN = 20;
/** Stepping through backups in one-backup mode loads the tree once the pin rests this long. */
const PIN_SETTLE_MS = 250;
const modes = [{ value: 'all', label: 'All versions' }, { value: 'one', label: 'One backup' }] as const;

export interface BrowsableSource { id: string; name: string; access: AccessLevel; destinations: { id: string; name: string }[] }
/** Sources with the destinations whose restore index the user may browse, by name. */
export function browsable (overview: Overview, status: Status): BrowsableSource[] {
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare (b.name);
    return overview.sources.map (source => ({ id: source.id, name: source.name, access: source.access,
        destinations: source.destinations.filter (destination => destination.id in status.backups).map (({ id, name }) => ({ id, name })).sort (byName) }))
        .filter (source => source.destinations.length > 0).sort (byName);
}
/** "File server", or "File server, Offsite" when the source has several browsable destinations. */
function label (source: BrowsableSource, destination: string): string {
    const found = source.destinations.find (item => item.id === destination);
    return source.destinations.length > 1 && found ? source.name + ', ' + found.name : source.name;
}

export function RestoreView ({ route }: { route: RestoreRoute }) {
    const store = useStore ();
    const { status, overview } = store;
    const sources = useMemo (() => status && overview ? browsable (overview, status) : [], [status, overview]);
    const fallback = sources[0]?.destinations[0]?.id;
    useEffect (() => {
        if (!route.destination && fallback) navigate ({ ...route, destination: fallback }, true);
    }, [route, fallback]);
    if (!status || !overview) return store.error ? <div class="page"><Notice>{store.error}</Notice></div> : null;
    if (!sources.length) return <div class="page"><div class="head"><h1>Restore</h1></div><div class="panel"><Empty>No backups are available to you for browsing.</Empty></div></div>;
    if (!route.destination) return null;
    const source = sources.find (item => item.destinations.some (destination => destination.id === route.destination));
    if (!source) {
        return <div class="page"><div class="head"><h1>Restore</h1></div><Notice action={<a class="btn s" href={formatRoute ({ view: 'restore', path: '', mode: 'all' })}>Show backups</a>}>
            The backup “{route.destination}” does not exist or is not available to you.</Notice></div>;
    }
    return <Browser key={route.destination} route={route} destination={route.destination} source={source} sources={sources} config={status.config} />;
}

/** Requests of the restore browser; each names the revision of the archive table its archive numbers refer to. */
function loader (destination: string): Loader {
    const base = '/api/data/' + encodeURIComponent (destination) + '/';
    const query = (parameters: Record<string, string | number | undefined>) => {
        const search = new URLSearchParams ();
        for (const [key, value] of Object.entries (parameters)) if (value !== undefined) search.set (key, String (value));
        const text = search.toString ();
        return text ? '?' + text : '';
    };
    const failed = (revision: string | undefined) => (error: unknown): null => {
        if (error instanceof ApiError && error.status === 404) return null;
        if (error instanceof ApiError && error.status === 409) throw new IndexChanged (revision);
        throw error;
    };
    return {
        archives: async () => {
            const response = await request ('/api/archives/' + encodeURIComponent (destination));
            return { names: await response.json () as (string | null)[], revision: response.headers.get ('X-Index-Revision') ?? undefined };
        },
        union: (path, revision) => json<TreeNode> (base + pathUrl (path) + query ({ revision })).catch (failed (revision)),
        page: (path, archive, cursor, revision) => json<ArchivePage> (base + pathUrl (path) + query ({ archive, cursor, revision })).catch (failed (revision))
    };
}

interface Row { kind: 'entry' | 'ghost' | 'more' | 'loading' | 'empty'; entry: Entry; depth: number }
/** The visible rows below the shown folder: open folders are expanded in place. */
function flatten (model: RestoreModel, base: Entry, hideMissing: boolean): Row[] {
    const rows: Row[] = [];
    const visit = (folder: Entry, depth: number) => {
        let children: { entry: Entry; ghost: boolean }[] = [...folder.children?.values () ?? []].map (entry => ({ entry, ghost: false }));
        if (model.mode === 'one' && !hideMissing) children.push (...(folder.ghosts ?? []).map (entry => ({ entry, ghost: true })));
        if (model.mode === 'all' && hideMissing) children = children.filter (({ entry }) => present (entry.node.a, model.pin));
        children.sort ((a, b) => byName (a.entry, b.entry));
        for (const { entry, ghost } of children) {
            rows.push ({ kind: ghost ? 'ghost' : 'entry', entry, depth });
            if (!ghost && entry.directory && entry.open) {
                if (entry.children) visit (entry, depth + 1);
                else if (model.loading.has (entry)) rows.push ({ kind: 'loading', entry, depth: depth + 1 });
            }
        }
        if (folder.next !== null) rows.push ({ kind: model.loading.has (folder) ? 'loading' : 'more', entry: folder, depth });
        else if (!children.length && folder.children) rows.push ({ kind: 'empty', entry: folder, depth });
    };
    visit (base, 0);
    return rows;
}

function Browser ({ route, destination, source, sources, config }: {
    route: RestoreRoute; destination: string; source: BrowsableSource; sources: BrowsableSource[]; config: ClientConfig;
}) {
    const [model, setModel] = useState<RestoreModel> ();
    const [, setVersion] = useState (0);
    const [error, setError] = useState<string> ();
    const [hideMissing, setHideMissing] = useState (false);
    const name = label (source, destination);

    // Load the backups once, then build the tree the route asks for.
    useEffect (() => {
        let cancelled = false;
        const load = loader (destination);
        load.archives ().then (({ names, revision }) => {
            if (cancelled) return;
            const created = new RestoreModel (parseArchives (names), load, revision);
            created.onChange (() => { setVersion (version => version + 1); });
            void created.rebuild (route.mode, created.indexByName (route.archive) ?? created.pin, route.path);
            setModel (created);
        }).catch ((reason: unknown) => { if (!cancelled) setError (errorText (reason)); });
        return () => { cancelled = true; };
    // Built from the route at mount time; the next effect follows later changes.
    }, [destination]);

    // Follow the route: mode and backup rebuild the tree (stepping waits until the pin rests), the path enters a folder.
    useEffect (() => {
        if (!model) return undefined;
        const pin = model.indexByName (route.archive) ?? model.latest ();
        const rebuild = route.mode !== model.mode || (route.mode === 'one' && pin !== model.pin) || (model.busy && route.path !== model.path);
        if (rebuild) {
            const timer = window.setTimeout (() => { void model.rebuild (route.mode, pin, route.path); }, route.mode === model.mode ? PIN_SETTLE_MS : 0);
            return () => { window.clearTimeout (timer); };
        }
        if (pin !== model.pin) void model.setPin (pin);
        if (route.path !== model.path) void model.enter (route.path);
        return undefined;
    }, [model, route.mode, route.archive, route.path]);

    const go = (change: Partial<RestoreRoute>, replace = true) => { navigate ({ ...route, ...change }, replace); };
    // The backup the route asks for: the ruler and stepping follow it at once, the tree once it is loaded.
    const requested = model ? model.indexByName (route.archive) ?? model.latest () : undefined;
    const pinPosition = requested === undefined ? undefined : model?.position (requested);
    // Restore and download only what the tree shows for the mode and backup asked for.
    const ready = model !== undefined && !model.busy && model.mode === route.mode && (route.mode === 'all' || model.pin === requested);
    const pinAt = (position: number) => {
        const archive = model?.archives[position];
        if (archive) go ({ archive: archive.name });
    };
    const crumbs = route.path.split ('/').filter (part => part !== '');
    const folder = (depth: number) => crumbs.slice (0, depth).map (part => part + '/').join ('');

    return (
        <div class="page">
            <div class="head">
                <div>
                    <nav class="crumb" aria-label="Folder">
                        <a href={formatRoute ({ ...route, path: '' })}>{name}</a>
                        {crumbs.slice (0, -1).map ((part, index) => <span key={index}> / <a href={formatRoute ({ ...route, path: folder (index + 1) })}>{part}</a></span>)}
                    </nav>
                    <h1>{crumbs.at (-1) ?? name}</h1>
                </div>
            </div>
            <div class="tools">
                <select class="select" aria-label="Source" value={source.id} onChange={event => {
                    const chosen = sources.find (item => item.id === event.currentTarget.value)?.destinations[0];
                    if (chosen) navigate ({ view: 'restore', destination: chosen.id, path: '', mode: route.mode });
                }}>
                    {sources.map (item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
                {source.destinations.length > 1 && (
                    <select class="select" aria-label="Destination" value={destination} onChange={event => { navigate ({ view: 'restore', destination: event.currentTarget.value, path: '', mode: route.mode }); }}>
                        {source.destinations.map (item => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                )}
                <Seg label="View" options={modes} value={route.mode} onChange={(mode: RestoreMode) => { go ({ mode }); }} />
                <button type="button" class="btn icon" aria-label="Previous backup" title="Previous backup" disabled={!model || pinPosition === undefined || pinPosition <= 0}
                    onClick={() => { if (pinPosition !== undefined) pinAt (pinPosition - 1); }}>◀</button>
                <button type="button" class="btn icon" aria-label="Next backup" title="Next backup" disabled={!model || pinPosition === undefined || pinPosition >= model.archives.length - 1}
                    onClick={() => { if (pinPosition !== undefined) pinAt (pinPosition + 1); }}>▶</button>
                <Check checked={hideMissing} onChange={setHideMissing}>Hide missing entries</Check>
            </div>
            {error && <Notice>{error}</Notice>}
            {model && !model.archives.length && <div class="panel"><Empty>This destination has no backups yet.</Empty></div>}
            {model && model.archives.length > 0 && pinPosition !== undefined &&
                <Tree model={model} route={route} hideMissing={hideMissing} pin={pinPosition} onPin={pinAt} ready={ready} selectable={atLeast (source.access, 'restore')}
                    destination={destination} config={config} />}
        </div>
    );
}

/** `selectable`: the user may restore from this source (others only browse). */
function Tree ({ model, route, hideMissing, pin, onPin, ready, selectable, destination, config }: {
    model: RestoreModel; route: RestoreRoute; hideMissing: boolean; pin: number; onPin: (position: number) => void; ready: boolean; selectable: boolean;
    destination: string; config: ClientConfig;
}) {
    const body = useRef<HTMLDivElement> (null);
    const [scroll, setScroll] = useState ({ top: 0, height: 0 });
    const base = model.base;
    const rows = base ? flatten (model, base, hideMissing) : [];
    const height = scroll.height || 900;
    const first = Math.max (0, Math.floor (scroll.top / ROW_HEIGHT) - OVERSCAN);
    const last = Math.min (rows.length, Math.ceil ((scroll.top + height) / ROW_HEIGHT) + OVERSCAN);
    const positions = useMemo (() => new Map (model.archives.map ((archive, position) => [archive.index, position])), [model.archives]);
    const latest = model.archives.at (-1)?.index ?? 0;
    useEffect (() => {
        const element = body.current;
        if (!element) return undefined;
        let frame = 0;
        const measure = () => { frame = 0; setScroll ({ top: element.scrollTop, height: element.clientHeight }); };
        const onScroll = () => { if (!frame) frame = window.requestAnimationFrame (measure); };
        measure ();
        element.addEventListener ('scroll', onScroll, { passive: true });
        window.addEventListener ('resize', onScroll);
        return () => { element.removeEventListener ('scroll', onScroll); window.removeEventListener ('resize', onScroll); window.cancelAnimationFrame (frame); };
    }, []);
    // A new folder starts at the top.
    useEffect (() => { if (body.current) body.current.scrollTop = 0; }, [base]);

    const row = ({ kind, entry, depth }: Row, index: number) => {
        const indent = { paddingLeft: String (10 + depth * 20) + 'px' };
        if (kind !== 'entry' && kind !== 'ghost') {
            return (
                <div key={kind + index} class="row note">
                    <span />
                    <span style={indent}>
                        {kind === 'more' ? <button type="button" class="btn s" onClick={() => { void model.loadMore (entry); }}>Load more entries</button>
                            : kind === 'loading' ? 'Loading…' : 'Empty folder'}
                    </span>
                </div>
            );
        }
        const ghost = kind === 'ghost';
        const history = entry.node.a;
        const inPin = model.mode === 'one' ? !ghost : present (history, model.pin);
        const lastIndex = lastArchive (history);
        const deletedAt = inPin && lastIndex !== undefined && lastIndex < latest ? model.archive (lastIndex) : undefined;
        const tag = entry.unresolved ? <span class="tag" title="Not among the loaded entries of this folder; load more entries to check">Not checked</span>
            : !inPin ? <span class="tag">Not in this backup</span>
            : deletedAt ? <span class="tag gone">Deleted after {deletedAt.time === undefined ? deletedAt.day : workingDay (deletedAt.time)}</span> : null;
        const fileVersions = entry.directory ? 0 : versions (history);
        // Size and time describe the newest version; in one backup they only apply when it holds that version.
        const latestMetadata = model.mode === 'all' || (history === undefined ? !ghost && model.pin === latest : inLatestVersion (history, model.pin));
        const size = entry.directory ? entry.node.S : latestMetadata ? entry.node.s : undefined;
        const name = entry.name + (entry.directory ? '/' : '');
        return (
            <div key={entryPath (entry) + (ghost ? ' ghost' : '')} class={'row' + (entry.selected === true ? ' selected' : '') + (inPin ? '' : ' dim')}>
                <span>
                    {selectable && <input type="checkbox" checked={entry.selected === true} indeterminate={entry.selected === false} disabled={ghost}
                        aria-label={'Select ' + name} onChange={() => { model.toggle (entry); }} />}
                </span>
                <span class="name" style={indent}>
                    {entry.directory && !ghost
                        ? <button type="button" class="twist" aria-expanded={entry.open} aria-label={(entry.open ? 'Collapse ' : 'Expand ') + name} onClick={() => { void model.toggleOpen (entry); }}>▶</button>
                        : <span class="twist" />}
                    <span class={entry.directory ? 'kind dir' : 'kind file'} />
                    {entry.directory && !ghost
                        ? <a class="label" href={formatRoute ({ ...route, path: entryPath (entry) })} title={name}>{name}</a>
                        : <span class="label" title={name}>{name}</span>}
                    {entry.node.l !== undefined && <span class="link" title={'Symbolic link to ' + entry.node.l}>→ {entry.node.l}</span>}
                    {tag}
                    {fileVersions > 1 && <span class="versions">{count (fileVersions)} versions</span>}
                </span>
                <span class="size">{size === undefined ? '' : bytes (size)}</span>
                <span class="modified">{!entry.directory && entry.node.t !== undefined && latestMetadata ? date (new Date (entry.node.t)) : ''}</span>
                <span class="timeline">
                    {history ? <VersionBars history={history} directory={entry.directory} archives={model.archives} positions={positions} pin={pin} onPin={onPin} />
                        : <div class="hist"><span class="pin" style={{ left: String ((pin + 0.5) / model.archives.length * 100) + '%' }} /></div>}
                </span>
            </div>
        );
    };

    return (
        <div class="panel tree">
            <div class="row thead">
                <span />
                <span>Name</span>
                <span class="size">Size</span>
                <span>Modified</span>
                <span class="timeline"><Ruler archives={model.archives} pin={pin} onPin={onPin} /></span>
            </div>
            <div class="tbody" ref={body} aria-busy={!ready}>
                {model.error && <Notice action={<button type="button" class="btn s" onClick={() => { model.error = undefined; void model.rebuild (model.mode, model.pin); }}>Reload</button>}>{model.error}</Notice>}
                {model.notice && <Notice tone="info">{model.notice}</Notice>}
                {!base && !model.busy && model.missing && <Empty>This folder is not in {model.mode === 'one' ? 'this backup' : 'any backup'}. <a href={formatRoute ({ ...route, path: '' })}>Show the top folder</a></Empty>}
                {!base && model.busy && <Empty>Loading…</Empty>}
                <div style={{ height: String (first * ROW_HEIGHT) + 'px' }} />
                {rows.slice (first, last).map ((item, index) => row (item, first + index))}
                <div style={{ height: String ((rows.length - last) * ROW_HEIGHT) + 'px' }} />
            </div>
            {selectable && <Tray model={model} ready={ready} destination={destination} config={config} onPin={index => { const position = model.position (index); if (position !== undefined) onPin (position); }} />}
        </div>
    );
}

/** "data/ and chapter-3.tex", "data/, chapter-3.tex and 3 more" */
function describe (paths: readonly string[]): string {
    const names = paths.map (path => path.split ('/').filter (part => part !== '').at (-1) + (path.endsWith ('/') ? '/' : ''));
    if (names.length <= 2) return names.join (' and ');
    return names.slice (0, 2).join (', ') + ' and ' + String (names.length - 2) + ' more';
}

/** `ready`: the tree and the selection belong to the backup and mode the route asks for. */
function Tray ({ model, ready, destination, config, onPin }: { model: RestoreModel; ready: boolean; destination: string; config: ClientConfig; onPin: (index: number) => void }) {
    const store = useStore ();
    const now = useNow (5000);
    const [confirming, setConfirming] = useState (false);
    const [submitting, setSubmitting] = useState (false);
    const [error, setError] = useState<string> ();
    const [handle, setHandle] = useState<string> ();
    const [downloading, setDownloading] = useState (false);
    /** Why the server refused a download (busy repository, too large): a restore is the alternative. */
    const [refused, setRefused] = useState<string> ();
    const summary = model.summary ();
    const paths = model.selectedPaths ();
    const options = model.mode === 'all' ? model.options (summary) : [];
    const archive = model.archive (model.restoreArchive ());
    const unresolved = model.unresolved ();
    const job = handle ? store.restoreByHandle (handle) : undefined;
    // The index keeps only the newest size of an entry: older versions of unknown size always need a confirmation.
    const large = !summary.sizeKnown || summary.count > config.max_restore_entries_trivial || summary.size > config.max_restore_size_trivial;
    const downloads = store.status?.downloads;
    const maxBytes = downloads?.maxBytes ?? null;
    const tooLarge = maxBytes !== null && summary.sizeKnown && summary.size > maxBytes;
    const files = summary.count === 1 ? '1 file' : 'up to ' + count (summary.count) + ' files';
    const amount = files + ', ' + (summary.sizeKnown ? bytes (summary.size) : 'size unknown for older versions');
    // Any change of the selection or the backup ends a pending confirmation.
    const key = paths.join ('\n') + '|' + String (archive?.index);
    useEffect (() => { setConfirming (false); setError (undefined); setRefused (undefined); }, [key]);
    const unavailable = (reason: unknown) => reason instanceof ApiError && reason.status === 404 ? 'this backup is no longer available. Reload the page.' : errorText (reason);

    const restore = async () => {
        if (!archive || !ready) return;
        if (large && !confirming) { setConfirming (true); return; }
        setConfirming (false);
        setRefused (undefined);
        setSubmitting (true);
        setError (undefined);
        try {
            const created = await json<string> ('/api/restore/' + encodeURIComponent (destination), { method: 'POST', body: { archive: archive.name, list: paths } });
            setHandle (created);
            model.clearSelection ();
        } catch (reason) {
            setError ('Restore not started: ' + unavailable (reason));
        } finally { setSubmitting (false); }
    };
    // The server checks the download and answers a one-time link; the browser saves the file itself. The selection stays for a restore instead.
    const download = async () => {
        if (!archive) return;
        setConfirming (false);
        setRefused (undefined);
        setDownloading (true);
        setError (undefined);
        try {
            const { url } = await json<{ url: string }> ('/api/restore/' + encodeURIComponent (destination) + '/tar',
                // Without a known size the server checks its limit on the bytes it sends.
                { method: 'POST', body: { archive: archive.name, list: paths, ...summary.sizeKnown ? { estimatedBytes: summary.size } : {} } });
            openDownload (url);
        } catch (reason) {
            if (reason instanceof ApiError && (reason.status === 409 || reason.status === 413)) setRefused (reason.message);
            else setError ('Not downloaded: ' + unavailable (reason));
        } finally { setDownloading (false); }
    };
    const cancel = async (id: string) => {
        try { await json ('/api/jobs/' + encodeURIComponent (id) + '/cancel', { method: 'POST', body: {} }); }
        catch (reason) { setError ('Not cancelled: ' + errorText (reason)); }
    };

    if (!paths.length) {
        return (
            <div class="tray" aria-live="polite">
                {handle ? <RestoreJob handle={handle} job={job} now={now} onCancel={cancel} /> : <span class="muted">Select files or folders to restore.</span>}
                {model.dropped > 0 && <Notice tone="info">{model.dropped === 1 ? '1 selected item is' : String (model.dropped) + ' selected items are'} not in this backup.</Notice>}
                {error && <Notice>{error}</Notice>}
            </div>
        );
    }
    return (
        <div class="tray" aria-live="polite">
            <div class="what"><b>Restore {describe (paths)}</b><div>{amount}</div></div>
            <div class="from">
                from {model.mode === 'one' ? <b title={archive?.name}>{archive?.title}</b>
                    : options.length ? (
                        <select class={model.from === undefined ? 'select placeholder' : 'select'} aria-label="Restore from backup" value={model.from === undefined ? '' : String (model.from)}
                            onChange={event => {
                                const value = event.currentTarget.value ? Number (event.currentTarget.value) : undefined;
                                model.chooseFrom (value);
                                // The pinned line shows the chosen backup.
                                if (value !== undefined) onPin (value);
                            }}>
                            <option value="" disabled>Choose backup</option>
                            {options.map (option => {
                                const firstArchive = model.archive (option.id), lastArchiveOfRun = model.archive (option.last);
                                const text = (firstArchive?.day ?? String (option.id)) + (option.count > 1 ? ' to ' + (lastArchiveOfRun?.day ?? '') + ', ' + String (option.count) + ' backups' : '');
                                return <option key={option.id} value={String (option.id)} title={firstArchive?.title}>{text}</option>;
                            })}
                        </select>
                    ) : <span class="tag gone">No backup holds all selected entries</span>}
            </div>
            {model.dropped > 0 && <span class="muted">{model.dropped === 1 ? '1 selected item is' : String (model.dropped) + ' selected items are'} not in this backup.</span>}
            {unresolved > 0 && <span class="muted">{unresolved === 1 ? '1 selected item is' : String (unresolved) + ' selected items are'} not checked in this backup yet.</span>}
            {confirming && <span class="tag gone">{summary.sizeKnown ? 'Large restore: ' + amount : 'Size unknown: ' + files}</span>}
            <div class="acts">
                <button type="button" class="btn" onClick={() => { if (confirming) setConfirming (false); else model.clearSelection (); }}>{confirming ? 'Cancel' : 'Clear'}</button>
                {downloads?.enabled && !confirming && (
                    <button type="button" class="btn" disabled={!archive || !ready || downloading || tooLarge}
                        title={tooLarge && maxBytes !== null ? 'Downloads may be up to ' + bytes (maxBytes) + '; restore instead' : 'Save the selection as a tar file'}
                        onClick={() => { void download (); }}>{downloading ? 'Downloading…' : 'Download as .tar'}</button>
                )}
                <button type="button" class="btn primary" disabled={!archive || !ready || submitting} onClick={() => { void restore (); }}>{confirming ? 'Restore anyway' : 'Restore'}</button>
            </div>
            {refused && <Notice tone="warn" action={<button type="button" class="btn s" disabled={!ready} onClick={() => { void restore (); }}>Restore</button>}>Not downloaded: {refused}</Notice>}
            {error && <Notice>{error}</Notice>}
        </div>
    );
}

function RestoreJob ({ handle, job, now, onCancel }: { handle: string; job: Job | undefined; now: number; onCancel: (id: string) => Promise<void> }) {
    if (!job) return <div class="job"><StatusLabel tone="idle">Requested</StatusLabel><span class="mono">{handle}</span></div>;
    const target = restoreTarget (job);
    const id = job.id;
    return (
        <div class="job">
            <StatusLabel tone={tone (job.state)}>{stateLabel (job, now)}</StatusLabel>
            <span>Restore <span class="mono">{handle}</span></span>
            <span class="muted ellipsis">{target ? <>into <span class="mono">{target}</span></> : job.message}</span>
            <a href={formatRoute ({ view: 'jobs', id })}>Show in Jobs</a>
            {job.canOperate && (job.state === 'queued' || job.state === 'waiting' || job.state === 'running') &&
                <button type="button" class="btn s danger" onClick={() => { void onCancel (id); }}>Cancel</button>}
        </div>
    );
}
