// Overview: what needs attention, every destination grouped by source with its last result, the last
// 30 days and the next run, the latest restores and (administrators) the repositories.
import { useState } from 'preact/hooks';
import { errorText, exportKey, json } from './api.js';
import { parseArchives } from './archives.js';
import { bytes, count, duration, time, when } from './format.js';
import { active, selection, stateLabel, tone } from './jobs-model.js';
import { attentionDestination, attentionRepository, attentionText, destinationLabel, nextUp, ORIGIN_LABELS, repositoryFlags, result } from './overview-model.js';
import { DiskFree, LastCheck } from './repositories.js';
import { Empty, Notice, RunStrip, StatusLabel, useNow, useSession, useStore } from './components.js';
import { formatRoute } from './route.js';
import type { Attention, DayStatus, Job, Overview, OverviewDestination, OverviewSource } from './types.js';

const dayKinds: Record<DayStatus, string> = { ok: 'o', warning: 'w', failed: 'f', missed: 'm', running: 'r', none: 'n' };
const dayWords: Record<DayStatus, string> = { ok: 'succeeded', warning: 'warnings', failed: 'failed', missed: 'missed', running: 'running', none: 'no run' };
const dayFormat = new Intl.DateTimeFormat ('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

export function OverviewView () {
    const store = useStore ();
    const { user } = useSession ();
    const now = useNow ();
    const [error, setError] = useState<string> ();
    const [busy, setBusy] = useState<string> ();
    const overview = store.overview;
    if (!overview) return store.error ? <div class="page"><Notice>{store.error}</Notice></div> : null;
    const act = async (key: string, url: string, failed: string) => {
        setBusy (key);
        setError (undefined);
        try { await json (url, { method: 'POST', body: {} }); }
        catch (reason) { setError (failed + ': ' + errorText (reason)); }
        finally { setBusy (undefined); }
    };
    const run = (id: string) => act ('run ' + id, '/api/destinations/' + encodeURIComponent (id) + '/run', 'Not started');
    const cancel = (job: Job) => act ('cancel ' + job.id, '/api/jobs/' + encodeURIComponent (job.id) + '/cancel', 'Not cancelled');
    const check = (id: string) => act ('check ' + id, '/api/admin/repositories/' + encodeURIComponent (id) + '/check', 'Check not started');
    const saveKey = async (id: string) => {
        setBusy ('key ' + id);
        setError (undefined);
        try { await exportKey (id); }
        catch (reason) { setError ('Key not exported: ' + errorText (reason)); }
        finally { setBusy (undefined); }
    };
    const destinations = overview.sources.reduce ((sum, source) => sum + source.destinations.length, 0);
    const next = nextUp (overview);
    return (
        <div class="page">
            <div class="head">
                <div>
                    <h1>Overview</h1>
                    <p class="sub">
                        {count (destinations)} {destinations === 1 ? 'destination' : 'destinations'} on {count (overview.sources.length)} {overview.sources.length === 1 ? 'source' : 'sources'}.
                        {next && ' Next: ' + destinationLabel (next.source, next.destination) + ' at ' + time (new Date (next.at)) + ' (in ' + duration (Math.max (0, next.at - now)) + ').'}
                    </p>
                </div>
                {user.admin && <div class="acts"><a class="btn" href={formatRoute ({ view: 'source', id: 'new' })}>Add source</a></div>}
            </div>
            <div class="stack">
                {error && <Notice>{error}</Notice>}
                {overview.attention.length > 0 && (
                    <section class="attn" aria-label="Needs attention">
                        {overview.attention.map ((item, index) => <AttentionItem key={index} item={item} overview={overview} now={now} busy={busy} onRun={run} onCheck={check} onExportKey={saveKey} />)}
                    </section>
                )}
                <section class="panel" aria-label="Destinations">
                    {overview.sources.length ? (
                        <div class="scroll-x">
                            <table class="t status">
                                <thead><tr><th>Destination</th><th>Last result</th><th>Last 30 days</th><th>Next run</th><th class="r">Archives</th><th class="r" title="Original size of the last successful backup">Backup size</th><th /></tr></thead>
                                <tbody>
                                    {overview.sources.map (source => <SourceRows key={source.id} source={source} now={now} busy={busy} onRun={run} onCancel={cancel} />)}
                                </tbody>
                            </table>
                        </div>
                    ) : <Empty>{user.admin ? <>No sources yet. <a href={formatRoute ({ view: 'source', id: 'new' })}>Add a source</a> to start backing up.</> : 'No sources are available to you.'}</Empty>}
                </section>
                {(overview.restores.length > 0 || overview.repositories) && (
                    <div class="two">
                        <Restores overview={overview} now={now} />
                        {overview.repositories && <Repositories overview={overview} now={now} />}
                    </div>
                )}
            </div>
        </div>
    );
}

function AttentionItem ({ item, overview, now, busy, onRun, onCheck, onExportKey }: {
    item: Attention; overview: Overview; now: number; busy?: string; onRun: (id: string) => Promise<void>; onCheck: (id: string) => Promise<void>; onExportKey: (id: string) => Promise<void>;
}) {
    const text = attentionText (item, overview, now);
    const destinationId = attentionDestination (item), repositoryId = attentionRepository (item);
    const { jobId } = item.target;
    return (
        <div class={'a ' + (item.level === 'error' ? 'fail' : 'warn')}>
            <b>{text.title}</b>
            {text.detail && <p>{text.detail}</p>}
            <div class="acts">
                {item.actions.includes ('log') && jobId && <a class="btn s" href={formatRoute ({ view: 'jobs', id: jobId })}>Open log</a>}
                {item.actions.includes ('run') && destinationId !== undefined && (
                    <button type="button" class="btn s" disabled={busy === 'run ' + destinationId} onClick={() => { void onRun (destinationId); }}>
                        {item.kind === 'failed' ? 'Run again' : 'Run now'}
                    </button>
                )}
                {item.actions.includes ('check') && repositoryId !== undefined && (
                    <button type="button" class="btn s" disabled={busy === 'check ' + repositoryId} onClick={() => { void onCheck (repositoryId); }}>Run check</button>
                )}
                {item.actions.includes ('key-export') && repositoryId !== undefined && (
                    <button type="button" class="btn s" disabled={busy === 'key ' + repositoryId} onClick={() => { void onExportKey (repositoryId); }}>Export key</button>
                )}
            </div>
        </div>
    );
}

function SourceRows ({ source, now, busy, onRun, onCancel }: {
    source: OverviewSource; now: number; busy?: string; onRun: (id: string) => Promise<void>; onCancel: (job: Job) => Promise<void>;
}) {
    const { user } = useSession ();
    return (
        <>
            <tr class="src">
                <td colSpan={7}>
                    <div class="srcline">
                        <b>{source.name}</b>
                        <span class="tag">{ORIGIN_LABELS[source.origin.type]}</span>
                        {source.origin.host && <span class="mono muted">{source.origin.host}</span>}
                        {source.origin.type === 'external' && <span class="faint">Written by another host; this server keeps the restore index.</span>}
                        {user.admin && <a class="end" href={formatRoute ({ view: 'source', id: source.id })}>Edit source</a>}
                    </div>
                </td>
            </tr>
            {source.destinations.map (destination => <DestinationRow key={destination.id} destination={destination} now={now} busy={busy} onRun={onRun} onCancel={onCancel} />)}
            {!source.destinations.length && <tr><td class="dest faint" colSpan={7}>No destinations yet.</td></tr>}
        </>
    );
}

function DestinationRow ({ destination, now, busy, onRun, onCancel }: {
    destination: OverviewDestination; now: number; busy?: string; onRun: (id: string) => Promise<void>; onCancel: (job: Job) => Promise<void>;
}) {
    const store = useStore ();
    const job = store.latestJob (destination.id, destination.lastJob);
    const running = job !== undefined && active (job.state);
    const shown = result (job, destination, now);
    const browsable = destination.archives !== null && store.status !== undefined && destination.id in store.status.backups;
    const today = new Date (now);
    return (
        <tr>
            <td class="dest"><div>{destination.name}</div><span class="mono">{destination.repository.location}</span></td>
            <td>
                <StatusLabel tone={job ? tone (job.state) : 'idle'} title={job?.message}>{shown.label}</StatusLabel>
                {job?.state === 'running'
                    ? <div class="prog" role="progressbar" aria-label="Progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={job.progress?.percent}>
                        <i style={{ width: String (job.progress?.percent ?? 0) + '%' }} />
                    </div>
                    : shown.line && <div class="when">{shown.line}</div>}
            </td>
            <td>
                <RunStrip days={destination.days.map (cell => ({ kind: dayKinds[cell.status], title: dayFormat.format (new Date (cell.date + 'T00:00:00Z')) + ': ' + dayWords[cell.status] }))}
                    label={'Last 30 days of ' + destination.name} />
            </td>
            <td class="nowrap">{destination.nextRun ? when (new Date (destination.nextRun), today) : <span class="faint">{destination.enabled ? 'Not scheduled' : 'Manual only'}</span>}</td>
            <td class="r">{destination.archives === null ? <span class="faint">None</span> : count (destination.archives)}</td>
            <td class="r">{destination.lastArchiveBytes === null ? <span class="faint">{destination.kind === 'index' ? 'n/a' : ''}</span> : bytes (destination.lastArchiveBytes)}</td>
            <td class="acts">
                {running && <a class="btn s" href={formatRoute ({ view: 'jobs', id: job.id })}>Watch</a>}
                {running && job.canOperate && <button type="button" class="btn s danger" disabled={busy === 'cancel ' + job.id} onClick={() => { void onCancel (job); }}>Cancel</button>}
                {!running && destination.canRun && (
                    <button type="button" class="btn s" disabled={busy === 'run ' + destination.id} onClick={() => { void onRun (destination.id); }}>
                        {destination.kind === 'index' ? 'Refresh index' : 'Run now'}
                    </button>
                )}
                {browsable && !running && <a class="btn s" href={formatRoute ({ view: 'restore', destination: destination.id, path: '', mode: 'all' })}>Browse</a>}
            </td>
        </tr>
    );
}

function Restores ({ overview, now }: { overview: Overview; now: number }) {
    const store = useStore ();
    const today = new Date (now);
    return (
        <section class="panel">
            <h2 class="ph">Recent restores<span class="acts"><a href={formatRoute ({ view: 'jobs', filter: 'restores' })}>All restores</a></span></h2>
            {overview.restores.length ? (
                <div class="scroll-x">
                    <table class="t">
                        <thead><tr><th>Requested</th><th>By</th><th>From</th><th>Selection</th><th>Result</th></tr></thead>
                        <tbody>
                            {overview.restores.map (known => {
                                const job = store.jobs.get (known.id) ?? known;
                                const names = store.names (job);
                                const archive = job.restore ? parseArchives ([null, job.restore.archive], today)[0] : undefined;
                                return (
                                    <tr key={job.id}>
                                        <td class="nowrap"><a href={formatRoute ({ view: 'jobs', id: job.id })}>{when (new Date (job.queuedAt), today).replace (/^Today /, '')}</a></td>
                                        <td>{job.requestedBy}</td>
                                        <td class="nowrap" title={archive?.title}>{names.source ?? names.destination}{archive ? ', ' + archive.day : ''}</td>
                                        <td class="mono ellipsis" title={job.restore?.firstPath}>{selection (job)}</td>
                                        <td><StatusLabel tone={tone (job.state)} title={job.message}>{stateLabel (job, now)}</StatusLabel></td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            ) : <Empty>No restores yet.</Empty>}
        </section>
    );
}

function Repositories ({ overview, now }: { overview: Overview; now: number }) {
    const repositories = overview.repositories ?? [];
    return (
        <section class="panel">
            <h2 class="ph">Repositories<span class="acts"><a href={formatRoute ({ view: 'repositories' })}>Manage</a></span></h2>
            {repositories.length ? (
                <div class="scroll-x">
                    <table class="t">
                        <thead><tr><th>Repository</th><th class="r" title="Deduplicated size of all archives">Size</th><th>Disk free</th><th>Last check</th><th>Now</th></tr></thead>
                        <tbody>
                            {repositories.map (repository => (
                                <tr key={repository.id}>
                                    <td class="ellipsis" title={repository.location}>{repository.name} <span class="mono faint">{repository.location}</span></td>
                                    <td class="r">{typeof repository.sizeBytes === 'number' ? bytes (repository.sizeBytes) : <span class="faint">Unknown</span>}</td>
                                    <td><DiskFree repository={repository} low={repositoryFlags (overview, repository.id).low} /></td>
                                    <td><LastCheck repository={repository} overdue={repositoryFlags (overview, repository.id).overdue} now={now} /></td>
                                    <td class="ellipsis" title={[...repository.lock.holders, ...repository.lock.waiting].join ('\n') || undefined}>
                                        {repository.lock.holders.length ? <StatusLabel tone="run">In use</StatusLabel> : <span class="faint">Idle</span>}
                                        {repository.lock.waiting.length > 0 && <span class="muted"> {count (repository.lock.waiting.length)} waiting</span>}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : <Empty>No repositories yet.</Empty>}
        </section>
    );
}
