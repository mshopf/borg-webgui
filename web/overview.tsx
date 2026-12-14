// Overview (interim): the destinations the user may see, with their last result and next run, and the
// latest jobs.
import { useMemo, useState } from 'preact/hooks';
import { errorText, json } from './api.js';
import { count, when } from './format.js';
import { active, jobItems, stateLabel, summary, tone } from './jobs-model.js';
import { Empty, Notice, RunStrip, StatusLabel, useNow, useStore } from './components.js';
import { formatRoute } from './route.js';
import type { DayStatus } from './types.js';

const RECENT_JOBS = 8;
const dayKinds: Record<DayStatus, string> = { ok: 'o', warning: 'w', failed: 'f', missed: 'm', running: 'r', none: 'n' };

export function OverviewView () {
    const store = useStore ();
    const now = useNow ();
    const [error, setError] = useState<string> ();
    const [starting, setStarting] = useState<string> ();
    const overview = store.overview;
    const recent = useMemo (() => jobItems (store.jobs.values (), job => store.names (job)).slice (0, RECENT_JOBS), [store.version]);
    if (!overview) return store.error ? <div class="page"><Notice>{store.error}</Notice></div> : null;
    const rows = overview.sources.flatMap (source => source.destinations.map (destination => ({ source, destination })));
    const runNow = async (id: string) => {
        setStarting (id);
        setError (undefined);
        try { await json ('/api/destinations/' + encodeURIComponent (id) + '/run', { method: 'POST', body: {} }); }
        catch (reason) { setError ('Not started: ' + errorText (reason)); }
        finally { setStarting (undefined); }
    };
    const today = new Date (now);
    return (
        <div class="page">
            <div class="head"><h1>Overview</h1></div>
            <div class="stack">
                {error && <Notice>{error}</Notice>}
                <section class="panel">
                    <h2 class="ph">Destinations</h2>
                    {rows.length ? (
                        <div class="scroll-x">
                            <table class="t">
                                <thead><tr><th>Destination</th><th>Last result</th><th>Last 30 days</th><th>Next run</th><th class="r">Archives</th><th /></tr></thead>
                                <tbody>
                                    {rows.map (({ source, destination }) => {
                                        const run = store.latestJob (destination.id, destination.lastJob);
                                        const busy = run !== undefined && active (run.state);
                                        return (
                                            <tr key={destination.id}>
                                                <td>{source.name}<div class="muted">{destination.name}</div></td>
                                                <td>{run ? <>
                                                    <StatusLabel tone={tone (run.state)} title={run.message}>{stateLabel (run, now)}</StatusLabel>
                                                    <div class="muted">{when (new Date (Date.parse (run.startedAt ?? run.queuedAt)), today)}</div>
                                                    {run.state === 'running' && run.progress?.percent !== undefined && <div class="prog"><i style={{ width: String (run.progress.percent) + '%' }} /></div>}
                                                </> : <span class="faint">No runs yet</span>}</td>
                                                <td><RunStrip days={destination.days.map (cell => ({ kind: dayKinds[cell.status], title: cell.date }))} label={'Runs of the last 30 days for ' + destination.name} /></td>
                                                <td class="nowrap">{destination.nextRun ? when (new Date (destination.nextRun), today) : <span class="faint">Not scheduled</span>}</td>
                                                <td class="r">{destination.archives === null ? '' : count (destination.archives)}</td>
                                                <td class="acts">
                                                    {destination.canRun && (busy
                                                        ? <a class="btn s" href={formatRoute ({ view: 'jobs', id: run.id })}>Watch</a>
                                                        : <button type="button" class="btn s" disabled={starting === destination.id} onClick={() => { void runNow (destination.id); }}>Run now</button>)}
                                                    {destination.archives !== null && <a class="btn s" href={formatRoute ({ view: 'restore', destination: destination.id, path: '', mode: 'all' })}>Browse</a>}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    ) : <Empty>No destinations are available to you.</Empty>}
                </section>
                <section class="panel">
                    <h2 class="ph">Recent jobs<span class="acts"><a href={formatRoute ({ view: 'jobs' })}>All jobs</a></span></h2>
                    {recent.length ? (
                        <div class="scroll-x">
                            <table class="t">
                                <tbody>
                                    {recent.map (item => (
                                        <tr key={item.id}>
                                            <td class="nowrap">{when (new Date (item.at), today)}</td>
                                            <td><a href={formatRoute ({ view: 'jobs', id: item.id })}>{item.title}</a></td>
                                            <td><StatusLabel tone={tone (item.state)}>{stateLabel (item.job, now)}</StatusLabel></td>
                                            <td class="muted">{summary (item, now)}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    ) : <Empty>No jobs yet.</Empty>}
                </section>
            </div>
        </div>
    );
}
