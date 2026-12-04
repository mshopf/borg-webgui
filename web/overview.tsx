// Overview (interim): the destinations the user may run or browse, with their last result and next
// run, and the latest jobs.
import { useMemo, useState } from 'preact/hooks';
import { errorText, json } from './api.js';
import { count, when } from './format.js';
import { active, dailyStrip, jobItems, stateLabel, summary, tone } from './jobs-model.js';
import { Empty, Notice, RunStrip, StatusLabel, useNow, useStore } from './components.js';
import { destinationLabels } from './restore.js';
import { formatRoute } from './route.js';
import type { BackupRun } from './types.js';

const RECENT_JOBS = 8;

export function OverviewView () {
    const store = useStore ();
    const now = useNow ();
    const [error, setError] = useState<string> ();
    const [starting, setStarting] = useState<string> ();
    const status = store.status;
    const runs = useMemo (() => store.sortedRuns (), [store.version]);
    if (!status) return store.error ? <div class="page"><Notice>{store.error}</Notice></div> : null;
    const labels = destinationLabels (status);
    const scheduled = new Map (status.scheduled.map (backup => [backup.id, backup]));
    const ids = [...new Set ([...status.scheduled.map (backup => backup.id), ...Object.keys (status.backups)])]
        .sort ((a, b) => (labels.get (a) ?? scheduled.get (a)?.name ?? a).localeCompare (labels.get (b) ?? scheduled.get (b)?.name ?? b));
    const latest = new Map<string, BackupRun> ();
    // Runs are oldest first: the newest one of each destination stays, missed slots included.
    for (const run of runs) if (run.action === 'backup') latest.set (run.backupId, run);
    const runNow = async (id: string) => {
        setStarting (id);
        setError (undefined);
        try { await json ('/api/admin/backups/' + encodeURIComponent (id) + '/run', { method: 'POST', body: {} }); }
        catch (reason) { setError ('Not started: ' + errorText (reason)); }
        finally { setStarting (undefined); }
    };
    const recent = jobItems (store.runs.values (), store.restores.values ()).slice (0, RECENT_JOBS);
    const today = new Date (now);
    return (
        <div class="page">
            <div class="head"><h1>Overview</h1></div>
            <div class="stack">
                {error && <Notice>{error}</Notice>}
                <section class="panel">
                    <h2 class="ph">Destinations</h2>
                    {ids.length ? (
                        <div class="scroll-x">
                            <table class="t">
                                <thead><tr><th>Destination</th><th>Last result</th><th>Last 30 days</th><th>Next run</th><th class="r">Archives</th><th /></tr></thead>
                                <tbody>
                                    {ids.map (id => {
                                        const backup = scheduled.get (id);
                                        const run = latest.get (id);
                                        const busy = run !== undefined && active (run.state);
                                        const item = run && { state: run.state, run };
                                        return (
                                            <tr key={id}>
                                                <td>{labels.get (id) ?? backup?.name ?? id}<div class="mono faint">{id}</div></td>
                                                <td>{item && run ? <>
                                                    <StatusLabel tone={tone (run.state)} title={run.message}>{stateLabel (item, now)}</StatusLabel>
                                                    <div class="muted">{when (new Date (Date.parse (run.startedAt ?? run.queuedAt)), today)}</div>
                                                    {run.state === 'running' && run.progress?.percent !== undefined && <div class="prog"><i style={{ width: String (run.progress.percent) + '%' }} /></div>}
                                                </> : <span class="faint">{backup ? 'No runs yet' : 'Index only'}</span>}</td>
                                                <td>{backup && <RunStrip days={dailyStrip (runs, id, 30, today)} label={'Runs of the last 30 days for ' + (backup.name)} />}</td>
                                                <td class="nowrap">{backup?.nextRun ? when (new Date (backup.nextRun), today) : backup ? <span class="faint">Not scheduled</span> : ''}</td>
                                                <td class="r">{id in status.backups ? count (status.backups[id] ?? 0) : ''}</td>
                                                <td class="acts">
                                                    {backup?.canRun && (busy && run
                                                        ? <a class="btn s" href={formatRoute ({ view: 'jobs', id: run.id })}>Watch</a>
                                                        : <button type="button" class="btn s" disabled={starting === id} onClick={() => { void runNow (id); }}>Run now</button>)}
                                                    {id in status.backups && <a class="btn s" href={formatRoute ({ view: 'restore', destination: id, path: '', mode: 'all' })}>Browse</a>}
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
                                            <td><StatusLabel tone={tone (item.state)}>{stateLabel (item, now)}</StatusLabel></td>
                                            <td class="muted">{summary (item, now)}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    ) : <Empty>No jobs yet.</Empty>}
                </section>
                {store.legacy.length > 0 && (
                    <section class="panel">
                        <h2 class="ph">Legacy backup log</h2>
                        <div class="scroll-x">
                            <table class="t">
                                <tbody>
                                    {store.legacy.slice (-20).reverse ().map ((entry, index) => {
                                        const at = entry.tfinish ?? entry.texecute ?? entry.tschedule;
                                        return (
                                            <tr key={index}>
                                                <td class="nowrap">{at === null ? '' : when (new Date (at), today)}</td>
                                                <td class="mono">{entry.archive}</td>
                                                <td>{entry.short}</td>
                                                <td class="muted">{entry.info}</td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </section>
                )}
            </div>
        </div>
    );
}
