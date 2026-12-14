// Jobs: backups, maintenance, restores and downloads, grouped by day, with the details, live progress
// and log of the selected one.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { errorText, json } from './api.js';
import { bytes, count, duration, elapsed, when } from './format.js';
import { active, groupByDay, jobItems, logLevel, matches, progressNote, removedText, restoreTarget, selection, stages, stateLabel, summary, tone, trend } from './jobs-model.js';
import { Check, Empty, Notice, Seg, StatusLabel, Toggle, useNow, useStore } from './components.js';
import { followLog } from './events.js';
import { formatRoute } from './route.js';
import type { JobFilter, JobItem } from './jobs-model.js';
import type { Route } from './route.js';
import type { BackupProgress, Job } from './types.js';

const filters = [{ value: 'all', label: 'All' }, { value: 'backups', label: 'Backups' }, { value: 'restores', label: 'Restores' }, { value: 'maintenance', label: 'Maintenance' }] as const;
/** Characters of log output kept in the page; older output is dropped (the download has all of it). */
const LOG_LIMIT = 512 * 1024;

export function JobsView ({ route }: { route: Extract<Route, { view: 'jobs' }> }) {
    const store = useStore ();
    const now = useNow ();
    const [filter, setFilter] = useState<JobFilter> (route.filter ?? 'all');
    // Links such as "All restores" choose the filter.
    useEffect (() => { if (route.filter) setFilter (route.filter); }, [route.filter]);
    const [problemsOnly, setProblemsOnly] = useState (false);
    const [error, setError] = useState<string> ();
    const items = useMemo (() => jobItems (store.jobs.values (), job => store.names (job)), [store.version]);
    const shown = items.filter (item => matches (item, filter, problemsOnly));
    const selected = route.id ? items.find (item => item.id === route.id) : shown[0];
    const loadOlder = () => { store.loadOlderJobs ().catch ((reason: unknown) => { setError (errorText (reason)); }); };
    return (
        <div class="page">
            <div class="head"><h1>Jobs</h1></div>
            {store.error && <Notice>{store.error}</Notice>}
            <div class="cols">
                <section class="panel" aria-label="Job list">
                    <div class="filters">
                        <Seg small label="Show" options={filters} value={filter} onChange={setFilter} />
                        <Check checked={problemsOnly} onChange={setProblemsOnly}>Problems only</Check>
                    </div>
                    {groupByDay (shown, new Date (now)).map (group => (
                        <div key={group.label}>
                            <div class="day">{group.label}</div>
                            {group.items.map (item => <JobRow key={item.id} item={item} current={item === selected} now={now} />)}
                        </div>
                    ))}
                    {!shown.length && <Empty>{items.length ? 'No jobs match this filter.' : 'No jobs yet.'}</Empty>}
                    {store.moreJobs && (
                        <div class="more">
                            <button type="button" class="btn s" disabled={store.loadingJobs} onClick={loadOlder}>{store.loadingJobs ? 'Loading…' : 'Load older'}</button>
                            {error && <Notice>{error}</Notice>}
                        </div>
                    )}
                </section>
                <section class="panel" aria-label="Job details">
                    {selected ? <JobDetail key={selected.id} item={selected} now={now} />
                        : <Empty>{route.id ? 'This job is not among the loaded jobs. Load older jobs to find it.' : 'Select a job.'}</Empty>}
                </section>
            </div>
        </div>
    );
}

function JobRow ({ item, current, now }: { item: JobItem; current: boolean; now: number }) {
    const at = new Date (item.at);
    return (
        <a class="job" href={formatRoute ({ view: 'jobs', id: item.id })} aria-current={current ? 'true' : undefined}>
            <span class={'sq ' + tone (item.state)} title={stateLabel (item.job, now)} />
            <b>{item.title}</b>
            <time dateTime={at.toISOString ()}>{when (at, new Date (now)).replace (/^(Today|Yesterday) /, '')}</time>
            <small>{summary (item, now)}</small>
        </a>
    );
}

const origins: Record<Job['origin'], string> = { scheduled: 'Scheduled run', manual: 'Run now', 'catch-up': 'Catch-up run' };

function JobDetail ({ item, now }: { item: JobItem; now: number }) {
    const job = item.job;
    const [error, setError] = useState<string> ();
    const [cancelling, setCancelling] = useState (false);
    const cancel = async () => {
        setCancelling (true);
        setError (undefined);
        try { await json ('/api/jobs/' + encodeURIComponent (job.id) + '/cancel', { method: 'POST', body: {} }); }
        catch (reason) { setError ('Not cancelled: ' + errorText (reason)); }
        finally { setCancelling (false); }
    };
    // Finished jobs say so in their status; other states explain themselves in the message.
    const messageTone = ['error', 'interrupted'].includes (job.state) ? 'fail' : ['skipped', 'waiting'].includes (job.state) ? 'warn' : undefined;
    const showMessage = job.state !== 'done' && job.state !== 'warning' && job.state !== 'running';
    const target = restoreTarget (job);
    const requested = job.kind === 'restore' || job.kind === 'download';
    const archive = job.archive ?? job.restore?.archive ?? job.details?.archive;
    const picked = selection (job);
    const url = '/api/jobs/' + encodeURIComponent (job.id) + '/log';
    return (
        <>
            <div class="dh">
                <div>
                    <h2>{item.title}</h2>
                    <div class="meta">
                        <StatusLabel tone={tone (job.state)}>{stateLabel (job, now)}</StatusLabel>
                        {archive && <span class="mono">{archive}</span>}
                        {requested ? job.requestedBy && <span class="muted">Requested by {job.requestedBy}</span>
                            : <span class="muted">{origins[job.origin]}{job.requestedBy ? ' by ' + job.requestedBy : ''}</span>}
                        {job.kind === 'check' && job.details?.verifyData && <span class="muted">With data verification</span>}
                        {picked && <span class="mono" title={job.restore?.firstPath ?? job.details?.firstPath}>{picked}</span>}
                        <Times job={job} now={now} />
                    </div>
                </div>
                <div class="acts">
                    {job.canOperate && active (job.state) && <button type="button" class="btn danger" disabled={cancelling} onClick={() => { void cancel (); }}>Cancel</button>}
                </div>
            </div>
            {error && <div class="message fail" role="alert">{error}</div>}
            {showMessage && job.message && <div class={'message' + (messageTone ? ' ' + messageTone : '')}>{job.message}</div>}
            {target && <div class="message">Restored into <span class="mono">{target}</span></div>}
            <Stages job={job} now={now} />
            {job.progress && job.state === 'running' && <Progress id={job.id} progress={job.progress} />}
            {!active (job.state) && job.statistics && <Statistics job={job} />}
            {!active (job.state) && <Outcome job={job} />}
            {/* Missed and skipped slots never ran, so they have no log. */}
            {job.canOperate && job.state !== 'skipped' && <Log key={job.id} stream={url + '/stream'} download={url} />}
            {(job.kind === 'backup' || job.kind === 'index') && job.destinationId && <Trend destinationId={job.destinationId} current={job.id} />}
        </>
    );
}

function Times ({ job, now }: { job: Job; now: number }) {
    const today = new Date (now);
    if (!job.startedAt) return null;
    const took = elapsed (job.startedAt, job.finishedAt, now) ?? 0;
    return (
        <span class="muted">
            Started {when (new Date (job.startedAt), today)}
            {job.finishedAt ? ', took ' + duration (took) : ''}
            {job.state === 'waiting' && job.waitingSince ? ', waiting since ' + when (new Date (job.waitingSince), today) : ''}
        </span>
    );
}

function Stages ({ job, now }: { job: Job; now: number }) {
    const list = stages (job, now);
    if (!list.length) return null;
    return (
        <ol class="steps" aria-label="Stages">
            {list.map ((stage, index) => (
                <li key={index} class={'step ' + stage.state} aria-current={stage.state === 'now' ? 'step' : undefined}>
                    <em>{index + 1}</em>{stage.label}{stage.took && <b>{stage.took}</b>}
                </li>
            ))}
        </ol>
    );
}

function Progress ({ id, progress }: { id: string; progress: BackupProgress }) {
    // The rate comes from successive progress events of this run.
    const previous = useRef<{ id: string; bytes: number; at: number }> ();
    const [rate, setRate] = useState<number> ();
    useEffect (() => {
        const at = Date.parse (progress.updatedAt);
        const last = previous.current;
        if (last?.id === id && at > last.at) setRate ((progress.originalBytes - last.bytes) * 1000 / (at - last.at));
        previous.current = { id, bytes: progress.originalBytes, at };
    }, [id, progress]);
    const note = progressNote (progress.expectedFiles, progress.percent);
    return (
        <div class="stats">
            {progress.percent !== undefined && <div class="bigbar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}><i style={{ width: String (progress.percent) + '%' }} /></div>}
            {note && <div class="muted">{note}</div>}
            <div class="kv">
                <div><span>Files</span><b>{count (progress.files)}</b></div>
                <div><span>Read</span><b>{bytes (progress.originalBytes)}</b></div>
                <div><span>Compressed</span><b>{bytes (progress.compressedBytes)}</b></div>
                <div><span>New after deduplication</span><b>{bytes (progress.deduplicatedBytes)}</b></div>
                {rate !== undefined && rate >= 0 && <div><span>Rate</span><b>{bytes (rate)}/s</b></div>}
            </div>
            {progress.path && <div class="mono muted ellipsis" title={progress.path}>{progress.path}</div>}
        </div>
    );
}

function Statistics ({ job }: { job: Job }) {
    const statistics = job.statistics ?? {};
    return (
        <div class="stats">
            <div class="kv">
                {statistics.files !== undefined && <div><span>Files</span><b>{count (statistics.files)}</b></div>}
                {statistics.originalBytes !== undefined && <div><span>Read</span><b>{bytes (statistics.originalBytes)}</b></div>}
                {statistics.compressedBytes !== undefined && <div><span>Compressed</span><b>{bytes (statistics.compressedBytes)}</b></div>}
                {statistics.deduplicatedBytes !== undefined && <div><span>New after deduplication</span><b>{bytes (statistics.deduplicatedBytes)}</b></div>}
            </div>
        </div>
    );
}

/** What a finished download sent, and which folders a cleanup removed. */
function Outcome ({ job }: { job: Job }) {
    const details = job.details;
    if (job.kind === 'download' && details?.bytes) {
        return <div class="stats"><div class="kv"><div><span>Sent</span><b>{bytes (details.bytes)}</b></div></div></div>;
    }
    if (job.kind === 'cleanup' && details && (details.removed?.length || details.missing)) {
        const removed = details.removed ?? [];
        return (
            <div class="stats">
                <div class="muted">{removedText (details)}</div>
                {removed.length > 0 && <pre class="patterns" aria-label="Removed folders">{removed.join ('\n')}</pre>}
            </div>
        );
    }
    return null;
}

/** A job's log, followed live until the job has finished. */
function Log ({ stream, download }: { stream: string; download: string }) {
    const [output, setOutput] = useState ({ text: '', truncated: false, available: true, loaded: false });
    const [tab, setTab] = useState<'output' | 'warnings'> ('output');
    const [follow, setFollow] = useState (true);
    const box = useRef<HTMLPreElement> (null);
    useEffect (() => followLog (stream, {
        output: data => { setOutput ({ ...data, loaded: true }); },
        append: added => {
            setOutput (current => {
                const all = current.text + added;
                // A queued job's log appears once it starts.
                return all.length > LOG_LIMIT ? { ...current, available: true, text: all.slice (all.indexOf ('\n', all.length - LOG_LIMIT) + 1), truncated: true }
                    : { ...current, available: true, text: all };
            });
        },
        end: () => {}
    }), [stream]);
    const lines = useMemo (() => output.text.split ('\n').filter ((line, index, all) => line !== '' || index < all.length - 1), [output.text]);
    const warnings = useMemo (() => lines.filter (line => logLevel (line) !== undefined), [lines]);
    const shown = tab === 'output' ? lines : warnings;
    useEffect (() => {
        if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
    }, [shown, follow]);
    return (
        <>
            <div class="tabs" role="tablist">
                <button type="button" role="tab" aria-selected={tab === 'output'} onClick={() => { setTab ('output'); }}>Output</button>
                <button type="button" role="tab" aria-selected={tab === 'warnings'} onClick={() => { setTab ('warnings'); }}>Warnings ({count (warnings.length)})</button>
                <span class="right">
                    <Toggle checked={follow} onChange={setFollow}>Follow</Toggle>
                    <a href={download} download>Download log</a>
                </span>
            </div>
            <pre class="log" ref={box} role="tabpanel" tabIndex={0} aria-label={tab === 'output' ? 'Output' : 'Warnings'}>
                {output.truncated && tab === 'output' && <span class="faint">Earlier output is in the downloaded log.{'\n'}</span>}
                {!output.loaded ? 'Loading…' : !output.available ? 'No log yet.' : shown.length ? shown.map ((line, index) => {
                    const level = logLevel (line);
                    return level ? <span key={index} class={level === 'error' ? 'e' : 'w'}>{line}{'\n'}</span> : line + '\n';
                }) : tab === 'warnings' ? 'No warnings.' : 'No output yet.'}
            </pre>
        </>
    );
}

/** Duration of the destination's last 30 finished backups, coloured by result. */
function Trend ({ destinationId, current }: { destinationId: string; current: string }) {
    const store = useStore ();
    const data = useMemo (() => trend (store.sortedJobs (), destinationId), [store.version, destinationId]);
    if (data.bars.length < 2) return null;
    const longest = Math.max (...data.bars.map (bar => bar.took), 1);
    const step = 20;
    const kinds: Record<string, string> = { done: 'ok', warning: 'warn', error: 'fail' };
    const median = [data.medianTook === undefined ? '' : 'Median ' + duration (data.medianTook), data.medianNew === undefined ? '' : bytes (data.medianNew) + ' new'].filter (Boolean).join (', ');
    return (
        <div class="trend">
            <p>Previous {data.bars.length} runs{median && <b>{median}</b>}</p>
            <svg viewBox={'0 0 ' + String (30 * step) + ' 44'} preserveAspectRatio="xMinYMax meet" role="img" aria-label={'Durations of the previous ' + String (data.bars.length) + ' runs'}>
                {data.bars.map ((bar, index) => {
                    const height = Math.max (2, Math.round (bar.took / longest * 42));
                    return (
                        <a key={bar.id} href={formatRoute ({ view: 'jobs', id: bar.id })} aria-current={bar.id === current ? 'true' : undefined}>
                            <title>{bar.label}</title>
                            <rect class={kinds[bar.state] ?? 'ok'} x={index * step} y={44 - height} width={14} height={height} rx={1.5} opacity={bar.id === current ? 1 : 0.85} />
                        </a>
                    );
                })}
            </svg>
        </div>
    );
}

