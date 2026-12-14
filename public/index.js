const html_root  = document.getElementById ('root');
const html_state = document.getElementById ('state');
var config = {};

/* global apiJson, liveUpdates */
// The newest snapshot of /api/status, kept current by events: restores and legacy lines oldest first.
let activity = [], scheduled = [], backupRuns = [];
/** Entries kept on the page between snapshots; finished backup runs shown. */
const ACTIVITY_LIMIT = 200, RUN_LIMIT = 30;

function fetch_status () {
    return apiJson ('/api/status')
    .then (json => {
        update_backups (json.backups);
        config = json.config;
        document.getElementById ('admin-nav').hidden = !json.admin;
        activity = json.state ?? []; scheduled = json.scheduled ?? []; backupRuns = json.backupRuns ?? [];
        render ();
    }).catch (error => { html_root.textContent = error.message; });
}
function render () {
    update_state (activity.slice ().reverse ());
    update_scheduled (scheduled, backupRuns);
}
function upsert (list, item) {
    const index = list.findIndex (entry => entry.id === item.id);
    if (index >= 0) list[index] = item; else list.push (item);
}
liveUpdates ({
    job: data => {
        if (data.kind === 'restore') {
            upsert (activity, data.restore);
            activity.splice (0, Math.max (0, activity.length - ACTIVITY_LIMIT));
        } else {
            upsert (backupRuns, data.run);
            backupRuns.sort ((a, b) => a.queuedAt < b.queuedAt ? -1 : a.queuedAt > b.queuedAt ? 1 : 0);
            backupRuns.splice (0, Math.max (0, backupRuns.length - RUN_LIMIT));
        }
        render ();
    },
    progress: data => {
        const run = backupRuns.find (entry => entry.id === data.id);
        if (run) { run.progress = data.progress; render (); }
    },
    schedule: data => {
        for (const backup of scheduled) if (backup.id in data.nextRuns) backup.nextRun = data.nextRuns[backup.id];
        render ();
    },
    config: () => fetch_status (),
    legacy: data => {
        activity.push (data.entry);
        activity.splice (0, Math.max (0, activity.length - ACTIVITY_LIMIT));
        render ();
    }
}, fetch_status);

function escapeHtml(x) {
    if (x == null) {
        return '';
    }
    return x .replaceAll ('&', '&amp;') .replaceAll ('<', '&lt;') .replaceAll ('>', '&gt;') .replaceAll ('"', '&quot;');
}
function escapeQuery(x) {
    return encodeURIComponent (x) .replaceAll ('%20', '+');
}

async function update_backups (backups) {
    var html = '<ul>';
    for (const e in backups) {
        html += `<li><a href="listing.html?backup=${escapeQuery(e)}"><div class=entry>${escapeHtml(''+backups[e])} Archives</div><div class=path><b>${escapeHtml(e)}</b></div></a></li>`;
    }
    html_root.innerHTML = html+'</ul>';
}

async function update_state (state) {
    var html = '<ul>';
    for (const e of state) {
        var info = escapeHtml (e.info);
        // A restore can wait for a backup of the same repository or for a lock held by another program.
        if (e.twait) {
            info += ' - Waiting since ' + (new Date (e.twait) .toLocaleTimeString());
        }
        if (e.tretry) {
            info += ' - Next attempt ' + (new Date (e.tretry) .toLocaleTimeString());
        }
        if (e.texecute && !e.twait) {
            info += ' - Started ' + (new Date (e.texecute) .toLocaleTimeString());
        } else if (e.tschedule && !e.texecute) {
            info += ' - Requested ' + (new Date (e.tschedule) .toLocaleString());
        }
        if (e.tfinish) {
            info += ' - Finished ' + (new Date (e.tfinish) .toLocaleTimeString());
        }

        html += `<li><div class="entry ${e.twait ? 'waiting' : escapeHtml(e.state)}" title="${info}">${info}</div><div class=path><div>`;
        if (e.handle != null) {
            html += `<a href="log/${escapeHtml(e.handle)}.log"><b>${escapeHtml(e.handle)}</b></a> `;
        }
        html += `(${escapeHtml(e.archive)}): ${escapeHtml(e.short)}`;
        if (e.cancellable && e.id) {
            html += ` <button type=button data-cancel="${escapeHtml(e.id)}">Cancel</button>`;
        }
        html += '</div></div></li>';
    }
    if (state.length == 0) {
        html += '<li>None</li>'
    }
    html_state.innerHTML = html+'</ul>';
    for (const button of html_state.querySelectorAll ('[data-cancel]')) {
        button.addEventListener ('click', async () => {
            if (!confirm ('Cancel this restore?')) return;
            button.disabled = true;
            try {
                await apiJson ('/api/restores/' + encodeURIComponent (button.dataset.cancel) + '/cancel', { method: 'POST', body: '{}' });
            } catch (error) { alert (error.message); button.disabled = false; }
        });
    }
}

const runStates = { queued: 'Queued', waiting: 'Waiting', running: 'Running', done: 'Succeeded', warning: 'Warning', error: 'Failed', cancelled: 'Cancelled', interrupted: 'Interrupted', skipped: 'Skipped' };
function update_scheduled (backups, runs) {
    const root = document.getElementById ('scheduled'); root.replaceChildren ();
    for (const backup of backups) {
        const row = document.createElement ('p');
        row.textContent = backup.name + ' — ' + (backup.nextRun ? new Date (backup.nextRun).toLocaleString () : 'Schedule disabled') + ' ';
        if (backup.canRun) {
            const button = document.createElement ('button'); button.type = 'button'; button.textContent = 'Run now';
            button.addEventListener ('click', async () => {
                if (!confirm ('Run ' + backup.name + ' now?')) return;
                button.disabled = true;
                try {
                    await apiJson ('/api/admin/backups/' + encodeURIComponent (backup.id) + '/run', { method: 'POST', body: '{}' });
                } catch (error) { alert (error.message); }
                finally { button.disabled = false; }
            }); row.appendChild (button);
        }
        root.appendChild (row);
    }
    if (!backups.length) root.textContent = 'No scheduled backups available.';
    const log = document.getElementById ('backup-runs'); log.replaceChildren ();
    for (const run of runs.slice ().reverse ().slice (0, RUN_LIMIT)) {
        const row = document.createElement ('p');
        const label = run.destinationName ? (run.sourceName ? run.sourceName + ' to ' : '') + run.destinationName : run.backupId;
        const since = run.state !== 'waiting' ? '' : (run.waitingSince ? ' (since ' + new Date (run.waitingSince).toLocaleTimeString () + ')' : '') +
            (run.retryAt ? ' — next attempt ' + new Date (run.retryAt).toLocaleTimeString () : '');
        const progress = run.state !== 'running' || !run.progress ? '' : ' — ' + (run.progress.percent === undefined ? run.progress.files.toLocaleString () + ' files' : run.progress.percent + '%');
        row.textContent = label + (run.origin === 'catch-up' ? ' (catch-up)' : '') + ': ' + (runStates[run.state] ?? run.state) + ' — ' + run.message + progress + since + ' ';
        if (['queued', 'waiting'].includes (run.state)) row.className = 'waiting';
        // Missed and skipped slots never ran, so they have no log.
        if (run.archive) {
            const link = document.createElement ('a'); link.textContent = 'Log'; link.href = '/api/admin/runs/' + encodeURIComponent (run.id) + '/log'; row.appendChild (link);
        }
        log.appendChild (row);
        if (['queued', 'waiting', 'running'].includes (run.state)) {
            const cancel = document.createElement ('button'); cancel.type = 'button'; cancel.textContent = 'Cancel';
            cancel.addEventListener ('click', async () => {
                cancel.disabled = true;
                try {
                    await apiJson ('/api/admin/runs/' + encodeURIComponent (run.id) + '/cancel', { method: 'POST', body: '{}' });
                } catch (error) { alert (error.message); }
                finally { cancel.disabled = false; }
            }); row.appendChild (cancel);
        }
    }
    if (!runs.length) log.textContent = 'No backup runs yet.';
}
