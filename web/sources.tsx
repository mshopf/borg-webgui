// Sources: the list, and the editor with "What to back up" (origin, paths, exclusions, hooks, restore
// folder, options) and "Where and when" (destinations with repository, schedule, retention and storage).
import { useEffect, useMemo, useState } from 'preact/hooks';
import { ApiError, errorText, json } from './api.js';
import { day, time } from './format.js';
import { stateLabel, tone } from './jobs-model.js';
import { changedFields, COMPRESSIONS, destinationId, keepsText, newDestination, newSource, retentionPreview, scheduleText, slug, span, weekdayLabel, withOrigin } from './config-model.js';
import { Check, Empty, Field, Group, LinesInput, Notice, NumberInput, Seg, StatusLabel, Toggle, useConfig, useNow, useStore, WordsInput } from './components.js';
import { formatRoute, navigate } from './route.js';
import type { AdminConfig, Compression, Destination, Hook, KeepRule, Origin, Retention, Source } from './config-model.js';
import type { Schedule } from './types.js';

const ORIGINS = [{ value: 'local', label: 'This server' }, { value: 'ssh-pull', label: 'Another host (SSH pull)' }, { value: 'external', label: 'External writer' }] as const;
const ORIGIN_TAGS: Record<Origin['type'], string> = { local: 'Local', 'ssh-pull': 'SSH pull', external: 'External' };
const FREQUENCIES = [{ value: 'daily', label: 'Every day' }, { value: 'weekly', label: 'On weekdays' }, { value: 'monthly', label: 'On days of the month' }] as const;
const conflictMessage = 'Changed by someone else. Reload to see the saved version; your changes here are kept until then.';

export function SourcesView () {
    const { config, error } = useConfig ();
    const store = useStore ();
    if (!config) return <div class="page">{error && <Notice>{error}</Notice>}</div>;
    const repositories = new Map (config.repositories.map (repository => [repository.id, repository]));
    const sources = [...config.sources].sort ((a, b) => a.name.localeCompare (b.name));
    return (
        <div class="page">
            <div class="head">
                <h1>Sources</h1>
                <div class="acts"><a class="btn primary" href={formatRoute ({ view: 'source', id: 'new' })}>Add source</a></div>
            </div>
            <section class="panel">
                {sources.length ? (
                    <div class="scroll-x">
                        <table class="t">
                            <thead><tr><th>Source</th><th>Reads from</th><th>Paths</th><th>Destinations</th><th /></tr></thead>
                            <tbody>
                                {sources.map (source => (
                                    <tr key={source.id}>
                                        <td><a href={formatRoute ({ view: 'source', id: source.id })}><b>{source.name}</b></a> <span class="mono faint">{source.id}</span></td>
                                        <td class="nowrap"><span class="tag">{ORIGIN_TAGS[source.origin.type]}</span>{source.origin.type === 'ssh-pull' && <span class="mono muted"> {source.origin.user}@{source.origin.host}</span>}</td>
                                        <td class="mono ellipsis" title={source.paths.join ('\n')}>{source.paths.join (', ')}</td>
                                        <td>
                                            {source.destinations.map ((destination, index) => (
                                                <span key={destination.id} class={destination.enabled ? '' : 'faint'} title={(repositories.get (destination.repository)?.location ?? '') + ', ' + scheduleText (destination.schedule, destination.enabled)}>
                                                    {index > 0 && ', '}{destination.name}
                                                </span>
                                            ))}
                                            {!source.destinations.length && <span class="faint">None</span>}
                                        </td>
                                        <td class="acts"><a href={formatRoute ({ view: 'source', id: source.id })}>Edit</a></td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                ) : <Empty>No sources yet. Add one to start backing up.</Empty>}
            </section>
            {store.error && <Notice>{store.error}</Notice>}
        </div>
    );
}

export function SourceView ({ id }: { id: string }) {
    const { config, error } = useConfig ();
    if (!config) return <div class="page">{error && <Notice>{error}</Notice>}</div>;
    const saved = config.sources.find (source => source.id === id);
    if (id !== 'new' && !saved) {
        return <div class="page"><Notice action={<a class="btn s" href={formatRoute ({ view: 'sources' })}>Show sources</a>}>The source “{id}” does not exist; it may have been deleted.</Notice></div>;
    }
    return <SourceEditor key={id} config={config} saved={saved} />;
}

function SourceEditor ({ config, saved }: { config: AdminConfig; saved?: Source }) {
    const store = useStore ();
    const [base, setBase] = useState<Source | undefined> (saved);
    const [draft, setDraft] = useState<Source> (() => structuredClone (saved ?? newSource ()));
    const [open, setOpen] = useState<number | undefined> ();
    const [stale, setStale] = useState (false);
    const [busy, setBusy] = useState (false);
    const [error, setError] = useState<string> ();
    const [savedNow, setSavedNow] = useState (false);
    const [deleting, setDeleting] = useState (false);
    const changed = useMemo (() => changedFields (base ?? newSource (), draft), [base, draft]);
    const dirty = base === undefined || changed > 0;

    // Someone else saved this source: follow silently while there are no changes here.
    useEffect (() => {
        if (!base) return;
        const current = config.sources.find (source => source.id === base.id);
        if (current?.revision === base.revision) return;
        if (current && changedFields (base, draft) === 0) { setBase (current); setDraft (structuredClone (current)); }
        else setStale (true);
    }, [config]);

    const update = (change: (source: Source) => Source) => { setDraft (current => change (current)); setSavedNow (false); };
    // The source as the server stores it now: the cached configuration may lag behind a refused save.
    const reload = async () => {
        setBusy (true);
        try {
            const stored = await store.refreshConfig (config => {
                const current = config.sources.find (source => source.id === base?.id);
                if (!current) return;
                setBase (current);
                setDraft (structuredClone (current));
                setStale (false);
                setError (undefined);
            });
            if (!stored.sources.some (source => source.id === base?.id)) navigate ({ view: 'sources' });
        } catch (reason) {
            setError ('Not reloaded: ' + errorText (reason));
        } finally { setBusy (false); }
    };
    const save = async () => {
        // The revision read is outdated: saving would only be refused.
        if (stale) return;
        setBusy (true);
        setError (undefined);
        try {
            const answer = await json<{ revision: number; source: Source }> ('/api/admin/sources/' + encodeURIComponent (draft.id),
                { method: 'PUT', body: { revision: base?.revision ?? null, source: draft } });
            setBase (answer.source);
            setDraft (structuredClone (answer.source));
            setStale (false);
            setSavedNow (true);
            store.saved ('sources', answer.source);
            if (!base) navigate ({ view: 'source', id: answer.source.id }, true);
        } catch (reason) {
            if (reason instanceof ApiError && reason.status === 409 && base) setStale (true);
            setError ('Not saved: ' + errorText (reason));
        } finally { setBusy (false); }
    };
    const remove = async () => {
        if (!base || stale) return;
        setBusy (true);
        setError (undefined);
        try {
            await json ('/api/admin/sources/' + encodeURIComponent (base.id), { method: 'DELETE', body: { revision: base.revision } });
            store.saved ('sources', base, true);
            navigate ({ view: 'sources' });
        } catch (reason) {
            setError ('Not deleted: ' + errorText (reason));
            setDeleting (false);
        } finally { setBusy (false); }
    };
    const setName = (name: string) => update (source => ({ ...source, name, id: !base && source.id === slug (source.name) ? slug (name) : source.id }));
    const external = draft.origin.type === 'external';
    const savedDestinations = new Set (base?.destinations.map (destination => destination.id));

    return (
        <div class="page">
            <div class="head">
                <div>
                    <div class="crumb"><a href={formatRoute ({ view: 'sources' })}>Sources</a> /</div>
                    <h1>{draft.name || (base ? base.id : 'New source')}</h1>
                </div>
                <div class="acts">
                    {deleting ? <>
                        <span class="hint">Delete {base?.name} and its {base?.destinations.length === 1 ? 'destination' : String (base?.destinations.length ?? 0) + ' destinations'}? Archives stay in the repositories.</span>
                        <button type="button" class="btn" onClick={() => { setDeleting (false); }}>Keep source</button>
                        <button type="button" class="btn danger" disabled={busy || stale} onClick={() => { void remove (); }}>Delete source</button>
                    </> : <>
                        <span class="hint" aria-live="polite">{base && changed > 0 ? 'Unsaved changes in ' + (changed === 1 ? '1 field' : String (changed) + ' fields') : savedNow ? 'Saved' : ''}</span>
                        {base && <button type="button" class="btn ghost danger" onClick={() => { setDeleting (true); }}>Delete source</button>}
                        {base && changed > 0 && <button type="button" class="btn" onClick={() => { setDraft (structuredClone (base)); setError (undefined); }}>Discard</button>}
                        <button type="button" class="btn primary" disabled={busy || !dirty || stale} onClick={() => { void save (); }}>Save source</button>
                    </>}
                </div>
            </div>
            <div class="stack">
                {stale && <Notice tone="warn" action={<button type="button" class="btn s" disabled={busy} onClick={() => { void reload (); }}>Reload</button>}>{conflictMessage}</Notice>}
                {error && <Notice>{error}</Notice>}
                <div class="editor">
                    <section class="panel">
                        <h2 class="ph">What to back up</h2>
                        <div class="form">
                            <Field label="Name"><input class="input" value={draft.name} maxLength={120} onInput={event => { setName (event.currentTarget.value); }} /></Field>
                            {!base && <Field label="ID" hint="Fixed once saved"><input class="input mono" value={draft.id} maxLength={64} spellcheck={false} onInput={event => { const id = event.currentTarget.value; update (source => ({ ...source, id })); }} /></Field>}
                            <Group label="Read files from">
                                <Seg label="Read files from" options={ORIGINS} value={draft.origin.type} onChange={type => {
                                    update (source => withOrigin (source, type === 'ssh-pull' ? { type, host: '', user: 'root', port: 22 } : { type }));
                                }} />
                            </Group>
                            {draft.origin.type === 'ssh-pull' && <SshFields origin={draft.origin} config={config} onChange={origin => { update (source => ({ ...source, origin })); }} />}
                            {!external && <Field label="Paths, one per line"><LinesInput value={draft.paths} onChange={paths => { update (source => ({ ...source, paths })); }} /></Field>}
                            {!external && <Exclusions source={draft} config={config} onChange={exclude => { update (source => ({ ...source, exclude })); }} />}
                            {!external && <>
                                <HookField label="Before backup" hook={draft.hooks?.before ?? null} onChange={before => { update (source => ({ ...source, hooks: { ...source.hooks, before } })); }}
                                    hint={(draft.origin.type === 'ssh-pull' ? 'Runs on ' + (draft.origin.host || 'the source host') : 'Runs on this server') + ' before borg create; a failure stops the run.'} />
                                <HookField label="After backup" hook={draft.hooks?.after ?? null} onChange={after => { update (source => ({ ...source, hooks: { before: null, ...source.hooks, after } })); }}
                                    hint="Runs after borg create, also when it failed; a failure turns a success into warnings." />
                            </>}
                            <Field label="Restore into"><input class="input mono" value={draft.restore.directory} spellcheck={false}
                                onInput={event => { const directory = event.currentTarget.value; update (source => ({ ...source, restore: { ...source.restore, directory } })); }} /></Field>
                            <Group label="Remove restores" hint="Restore folders older than this are removed every day; 0 keeps them.">
                                <span class="num">After <NumberInput label="Remove restores after so many days" value={draft.restore.keepDays ?? 0} min={0} max={3650} width={64}
                                    onChange={keepDays => { update (source => ({ ...source, restore: { ...source.restore, keepDays } })); }} /> days</span>
                            </Group>
                            <Field label="Extract options" hint="--sparse, --numeric-ids, --strip-components N">
                                <WordsInput value={draft.restore.extractArgs} onChange={extractArgs => { update (source => ({ ...source, restore: { ...source.restore, extractArgs } })); }} />
                            </Field>
                            {!external && (
                                <div class="checks">
                                    <Check checked={draft.options.oneFileSystem} onChange={oneFileSystem => { update (source => ({ ...source, options: { ...source.options, oneFileSystem } })); }}>Stay on one filesystem per path</Check>
                                    <Check checked={draft.options.excludeCaches} onChange={excludeCaches => { update (source => ({ ...source, options: { ...source.options, excludeCaches } })); }}>Skip folders tagged with CACHEDIR.TAG</Check>
                                </div>
                            )}
                        </div>
                    </section>
                    <section class="panel">
                        <h2 class="ph">Where and when<span class="acts">
                            <button type="button" class="btn s" disabled={!config.repositories.length} title={config.repositories.length ? undefined : 'Add a repository first'} onClick={() => {
                                update (source => ({ ...source, destinations: [...source.destinations, newDestination (source, config.repositories, config.serverTimezone)] }));
                                setOpen (draft.destinations.length);
                            }}>Add destination</button>
                        </span></h2>
                        {draft.destinations.length ? (
                            <div class="scroll-x">
                                <table class="t dests">
                                    <thead><tr><th class="on">On</th><th>Destination</th><th>Schedule</th><th>Keeps</th><th>Last result</th><th /></tr></thead>
                                    <tbody>
                                        {draft.destinations.map ((destination, index) => (
                                            <DestinationRows key={index} destination={destination} source={draft} config={config} open={open === index} saved={savedDestinations.has (destination.id)}
                                                onToggle={() => { setOpen (open === index ? undefined : index); }}
                                                onChange={change => { update (source => ({ ...source, destinations: source.destinations.map ((item, position) => position === index ? change (item) : item) })); }}
                                                onRemove={() => { setOpen (undefined); update (source => ({ ...source, destinations: source.destinations.filter ((_, position) => position !== index) })); }} />
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        ) : <Empty>{config.repositories.length ? 'No destinations yet. Add one to schedule backups of this source.'
                            : <><a href={formatRoute ({ view: 'repositories' })}>Add a repository</a> before adding destinations.</>}</Empty>}
                    </section>
                </div>
            </div>
            {store.error && <Notice>{store.error}</Notice>}
        </div>
    );
}

/** A hook's command and time limit; an empty command means no hook. */
function HookField ({ label, hook, hint, onChange }: { label: string; hook: Hook | null; hint: string; onChange: (hook: Hook | null) => void }) {
    return (
        <Group label={label} hint={hint}>
            <div class="line">
                <input class="input mono grow" aria-label={label + ' command'} placeholder="Shell command, run as root" spellcheck={false} value={hook?.command ?? ''}
                    onInput={event => { const command = event.currentTarget.value; onChange (command.trim () ? { command, timeoutMinutes: hook?.timeoutMinutes ?? 10 } : null); }} />
                {hook && <span class="num">Limit <NumberInput label={label + ' time limit in minutes'} value={hook.timeoutMinutes} min={1} max={1440} width={64}
                    onChange={timeoutMinutes => { onChange ({ ...hook, timeoutMinutes }); }} /> min</span>}
            </div>
        </Group>
    );
}

function SshFields ({ origin, config, onChange }: { origin: Extract<Origin, { type: 'ssh-pull' }>; config: AdminConfig; onChange: (origin: Origin) => void }) {
    return (
        <div class="row3">
            <Field label="Host"><input class="input mono" value={origin.host} spellcheck={false} onInput={event => { onChange ({ ...origin, host: event.currentTarget.value.trim () }); }} /></Field>
            <Field label="User"><input class="input mono" value={origin.user} spellcheck={false} onInput={event => { onChange ({ ...origin, user: event.currentTarget.value.trim () }); }} /></Field>
            <Field label="Port"><NumberInput label="Port" value={origin.port} min={1} max={65535} width={72} onChange={port => { onChange ({ ...origin, port }); }} /></Field>
            <Field label="SSH key" wide>
                <select class="select" value={origin.credential ?? ''} onChange={event => {
                    const credential = event.currentTarget.value;
                    const next: Extract<Origin, { type: 'ssh-pull' }> = { type: 'ssh-pull', host: origin.host, user: origin.user, port: origin.port };
                    onChange (credential ? { ...next, credential } : next);
                }}>
                    <option value="">The server's own key</option>
                    {config.credentials.map (credential => <option key={credential.id} value={credential.id}>{credential.name}{credential.sshIdentityFile ? ', ' + credential.sshIdentityFile : ''}</option>)}
                </select>
            </Field>
        </div>
    );
}

function Exclusions ({ source, config, onChange }: { source: Source; config: AdminConfig; onChange: (exclude: Source['exclude']) => void }) {
    const [preview, setPreview] = useState<string[]> ();
    const [error, setError] = useState<string> ();
    // A preview describes the source as it was; any change hides it.
    useEffect (() => { setPreview (undefined); }, [source]);
    const show = async () => {
        setError (undefined);
        try { setPreview (await json<string[]> ('/api/admin/preview-exclusions', { method: 'POST', body: { source } })); }
        catch (reason) { setError (errorText (reason)); }
    };
    const templates = source.exclude.templates;
    return (
        <Group label="Exclude">
            <div class="tpl">
                {config.templates.map ((template, index) => (
                    <Check key={template.id} checked={templates.includes (template.id)} onChange={on => {
                        onChange ({ ...source.exclude, templates: on ? [...templates, template.id] : templates.filter (item => item !== template.id) });
                    }}>
                        <span title={template.description}>{template.name}</span>
                        {template.patterns.length > 0 && <span class="faint count">{template.patterns.length}{index === 0 ? ' patterns' : ''}</span>}
                    </Check>
                ))}
            </div>
            <LinesInput label="Other patterns, one per line" placeholder="Other patterns, one per line" value={source.exclude.patterns} rows={2}
                onChange={patterns => { onChange ({ ...source.exclude, patterns }); }} />
            {preview ? <>
                <button type="button" class="link" onClick={() => { setPreview (undefined); }}>Hide the {preview.length} effective patterns</button>
                <pre class="patterns">{preview.join ('\n')}</pre>
            </> : <button type="button" class="link" onClick={() => { void show (); }}>Show effective patterns</button>}
            {error && <Notice>{error}</Notice>}
        </Group>
    );
}

function DestinationRows ({ destination, source, config, open, saved, onToggle, onChange, onRemove }: {
    destination: Destination; source: Source; config: AdminConfig; open: boolean; saved: boolean;
    onToggle: () => void; onChange: (change: (destination: Destination) => Destination) => void; onRemove: () => void;
}) {
    const store = useStore ();
    const now = useNow ();
    const repository = config.repositories.find (item => item.id === destination.repository);
    const live = store.overview?.sources.flatMap (item => item.destinations).find (item => item.id === destination.id);
    const job = saved && live ? store.latestJob (destination.id, live.lastJob) : undefined;
    const finished = job?.finishedAt ?? job?.startedAt;
    return (
        <>
            <tr class={open ? 'open' : undefined}>
                <td class="on"><Toggle checked={destination.enabled} onChange={enabled => { onChange (item => ({ ...item, enabled })); }}><span class="visually-hidden">Scheduled runs of {destination.name}</span></Toggle></td>
                <td class="nm"><div>{destination.name}</div><span class="mono">{repository?.location ?? destination.repository}</span></td>
                <td class={destination.enabled ? undefined : 'faint'}>{scheduleText (destination.schedule, destination.enabled)}</td>
                <td>{source.origin.type === 'external' ? <span class="faint">Index only</span> : keepsText (destination.retention)}</td>
                <td>{!saved ? <span class="faint">Not saved</span> : job
                    ? <StatusLabel tone={tone (job.state)} title={job.message}>{finished && job.state !== 'running' ? day (new Date (finished), new Date (now)) : stateLabel (job, now)}</StatusLabel>
                    : <StatusLabel tone="idle">Never run</StatusLabel>}</td>
                <td class="acts"><button type="button" class="link" aria-expanded={open} onClick={onToggle}>{open ? 'Collapse' : 'Edit'}</button></td>
            </tr>
            {open && (
                <tr class="ed">
                    <td colSpan={6}>
                        <DestinationEditor destination={destination} source={source} config={config} saved={saved} nextRun={live?.nextRun ?? null} onChange={onChange} onRemove={onRemove} />
                    </td>
                </tr>
            )}
        </>
    );
}

function DestinationEditor ({ destination, source, config, saved, nextRun, onChange, onRemove }: {
    destination: Destination; source: Source; config: AdminConfig; saved: boolean; nextRun: string | null;
    onChange: (change: (destination: Destination) => Destination) => void; onRemove: () => void;
}) {
    const now = useNow ();
    const managed = source.origin.type !== 'external';
    const used = new Set (source.destinations.filter (item => item !== destination).map (item => item.repository));
    const schedule = (change: Partial<Schedule>) => { onChange (item => ({ ...item, schedule: { ...item.schedule, ...change } })); };
    const chooseRepository = (id: string) => {
        const previous = config.repositories.find (item => item.id === destination.repository);
        const next = config.repositories.find (item => item.id === id);
        onChange (item => ({ ...item, repository: id,
            // Untouched defaults follow the repository.
            id: !saved && item.id === destinationId (source.id, previous?.id ?? '') ? destinationId (source.id, id) : item.id,
            name: next && item.name === previous?.name ? next.name : item.name }));
    };
    return (
        <div class="edg">
            <span>Name</span>
            <div class="line"><input class="input" value={destination.name} maxLength={120} aria-label="Destination name" onInput={event => { const name = event.currentTarget.value; onChange (item => ({ ...item, name })); }} /></div>
            <span>Repository</span>
            <div class="line">
                <select class="select wide" aria-label="Repository" value={destination.repository} onChange={event => { chooseRepository (event.currentTarget.value); }}>
                    {config.repositories.map (item => <option key={item.id} value={item.id} disabled={used.has (item.id)}>{item.name}, {item.location}</option>)}
                </select>
                {saved
                    ? <span class="hint">Archive prefix <span class="mono ink">{destination.id}</span>, fixed after creation</span>
                    : <label class="hint">Archive prefix <input class="input mono" value={destination.id} maxLength={64} spellcheck={false} aria-label="Archive prefix"
                        onInput={event => { const id = event.currentTarget.value; onChange (item => ({ ...item, id })); }} /></label>}
            </div>
            <span>Runs</span>
            <div>
                <div class="line">
                    <Seg small label="Runs" options={FREQUENCIES} value={destination.schedule.frequency} onChange={frequency => { schedule ({ frequency }); }} />
                    <Times times={destination.schedule.times} onChange={times => { schedule ({ times }); }} />
                    <TimezoneSelect value={destination.schedule.timezone} onChange={timezone => { schedule ({ timezone }); }} />
                </div>
                {destination.schedule.frequency === 'weekly' && (
                    <div class="line" role="group" aria-label="Weekdays">
                        {[1, 2, 3, 4, 5, 6, 7].map (weekday => {
                            const on = destination.schedule.weekdays.includes (weekday);
                            return <button key={weekday} type="button" class="wday" aria-pressed={on} onClick={() => {
                                onChange (item => {
                                    const weekdays = item.schedule.weekdays.includes (weekday) ? item.schedule.weekdays.filter (other => other !== weekday) : [...item.schedule.weekdays, weekday].sort ((a, b) => a - b);
                                    return { ...item, schedule: { ...item.schedule, weekdays } };
                                });
                            }}>{weekdayLabel (weekday)}</button>;
                        })}
                    </div>
                )}
                {destination.schedule.frequency === 'monthly' && (
                    <div class="line">
                        <label class="hint">Days of the month <MonthDays value={destination.schedule.monthdays} onChange={monthdays => { schedule ({ monthdays }); }} /></label>
                    </div>
                )}
                <div class="line hint">
                    {nextRun && saved ? <span>Next run {day (new Date (nextRun), new Date (now)).replace (/^(Today|Tomorrow|Yesterday)$/, value => value.toLowerCase ())} at {time (new Date (nextRun))}.</span> : null}
                    <label>Catch up a missed run within <NumberInput label="Catch-up hours" value={destination.schedule.catchUpHours} min={0} max={48} width={52}
                        onChange={catchUpHours => { schedule ({ catchUpHours }); }} /> h of its slot</label>
                </div>
            </div>
            {managed && destination.retention && <>
                <span>Keep</span>
                <RetentionFields retention={destination.retention} schedule={destination.schedule} onChange={retention => { onChange (item => ({ ...item, retention })); }} />
            </>}
            <span>Store</span>
            <div class="line">
                {managed && (
                    <select class="select" aria-label="Compression" value={destination.compression ?? 'lz4'} onChange={event => { const compression = event.currentTarget.value as Compression; onChange (item => ({ ...item, compression })); }}>
                        {COMPRESSIONS.map (item => <option key={item.value} value={item.value}>{item.label}</option>)}
                    </select>
                )}
                <label class="hint">Stop after <NumberInput label="Timeout in minutes" value={destination.timeoutMinutes} min={1} max={10080} width={72}
                    onChange={timeoutMinutes => { onChange (item => ({ ...item, timeoutMinutes })); }} /> min</label>
                <Check checked={destination.index} onChange={index => { onChange (item => ({ ...item, index })); }}>Keep a restore index</Check>
                {destination.index && destination.indexFormats?.includes ('sqlite') && (
                    <span class="hint" title="indexFormats in management.json">{destination.servedIndex === 'sqlite' ? 'serves SQLite, keeps bOt' : '+ SQLite shadow index'}</span>
                )}
            </div>
            {managed && <>
                <span>Also exclude</span>
                <LinesInput label="Patterns of this destination only" placeholder="Patterns of this destination only" rows={1} value={destination.extraPatterns}
                    onChange={extraPatterns => { onChange (item => ({ ...item, extraPatterns })); }} />
            </>}
            <span />
            <div class="line"><button type="button" class="btn s danger" onClick={onRemove}>Remove destination</button>{saved && <span class="hint">Its archives stay in the repository.</span>}</div>
        </div>
    );
}

function Times ({ times, onChange }: { times: string[]; onChange: (times: string[]) => void }) {
    const add = () => {
        const used = new Set (times);
        const free = Array.from ({ length: 24 }, (_, hour) => String (hour).padStart (2, '0') + ':00').find (time => !used.has (time));
        if (free) onChange ([...times, free]);
    };
    return (
        <>
            {times.map ((time, index) => (
                <span key={index} class="chip">
                    <input type="time" aria-label="Run time" value={time} required onChange={event => {
                        const value = event.currentTarget.value;
                        if (/^\d\d:\d\d$/.test (value)) onChange (times.map ((item, position) => position === index ? value : item));
                    }} />
                    {times.length > 1 && <button type="button" aria-label={'Remove ' + time} onClick={() => { onChange (times.filter ((_, position) => position !== index)); }}>×</button>}
                </span>
            ))}
            {times.length < 24 && <button type="button" class="btn s ghost" onClick={add}>Add time</button>}
        </>
    );
}

function timezones (): string[] {
    try { return Intl.supportedValuesOf ('timeZone'); } catch { return ['UTC']; }
}
function TimezoneSelect ({ value, onChange }: { value: string; onChange: (value: string) => void }) {
    const zones = useMemo (() => { const all = timezones (); return all.includes (value) ? all : [value, ...all]; }, [value]);
    return (
        <select class="select" aria-label="Timezone" value={value} onChange={event => { onChange (event.currentTarget.value); }}>
            {zones.map (zone => <option key={zone} value={zone}>{zone}</option>)}
        </select>
    );
}

/** "1, 15" ↔ [1, 15]; the text stays as typed while it means the same days. */
function MonthDays ({ value, onChange }: { value: number[]; onChange: (days: number[]) => void }) {
    const [text, setText] = useState (value.join (', '));
    const parse = (input: string) => [...new Set (input.split (/[\s,]+/).filter (Boolean).map (Number).filter (number => Number.isInteger (number) && number >= 1 && number <= 31))].sort ((a, b) => a - b);
    useEffect (() => { if (parse (text).join () !== value.join ()) setText (value.join (', ')); }, [value]);
    return <input class="input" style={{ width: '120px' }} aria-label="Days of the month" value={text} onInput={event => {
        const input = event.currentTarget.value;
        setText (input);
        onChange (parse (input));
    }} />;
}

const RULES: readonly { key: KeepRule; label: string }[] = [{ key: 'daily', label: 'Daily' }, { key: 'weekly', label: 'Weekly' }, { key: 'monthly', label: 'Monthly' }, { key: 'yearly', label: 'Yearly' }];
function RetentionFields ({ retention, schedule, onChange }: { retention: Retention; schedule: Schedule; onChange: (retention: Retention) => void }) {
    const preview = useMemo (() => retention.enabled ? retentionPreview (schedule, retention) : undefined, [retention, schedule]);
    return (
        <div>
            <div class="line">
                <Check checked={retention.enabled} onChange={enabled => { onChange ({ ...retention, enabled }); }}>Prune</Check>
                {retention.enabled && RULES.map (rule => (
                    <label key={rule.key} class="num">{rule.label} <NumberInput label={rule.label} value={retention[rule.key]} min={0} max={10000}
                        onChange={value => { onChange ({ ...retention, [rule.key]: value }); }} /></label>
                ))}
                <span class="hint">{preview ? (preview.ticks.length ? 'Up to ' + String (preview.ticks.length) + ' archives, reaching back ' + span (preview.oldest) : 'Keeps no archive') : 'Keeps every archive'}</span>
            </div>
            {preview && preview.ticks.length > 0 && <KeepPreviewAxis ticks={preview.ticks} oldest={preview.oldest} />}
        </div>
    );
}

/** Kept archives on a logarithmic age axis: now on the right, the oldest on the left. */
function KeepPreviewAxis ({ ticks, oldest }: { ticks: { age: number; rule: KeepRule }[]; oldest: number }) {
    const width = 620, left = 6;
    const range = Math.log1p (Math.max (oldest, 7));
    const x = (age: number) => left + width - width * Math.log1p (age) / range;
    const marks: [number, string][] = [[7, '1 week'], [30, '1 month'], [365, '1 year']];
    const labels = marks.filter (([age]) => age < oldest * 0.75 && x (age) > left + 60);
    return (
        <svg class="keep" viewBox={'0 0 ' + String (width + 2 * left) + ' 36'} role="img" aria-label={'Kept archives, reaching back ' + span (oldest)}>
            <line x1={left} x2={left + width} y1={16} y2={16} />
            {ticks.map ((tick, index) => <rect key={index} class={tick.rule} x={x (tick.age) - 1} y={6} width={2} height={12} rx={1} />)}
            <text x={left} y={32}>{span (oldest)} ago</text>
            {labels.map (([age, label]) => <text key={label} x={x (age)} y={32} text-anchor="middle">{label}</text>)}
            <text x={left + width} y={32} text-anchor="end">now</text>
        </svg>
    );
}
