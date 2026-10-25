import { icon, esc, bytes, timestamp, archiveLabel, captureLabel, shell, renderSources, pollStatus, jobRow, statusBadge, validHandle, sourceHref, emptyState } from './ui.mjs';

const page = location.pathname.split('/').pop();
if (page === 'activity.html') activityPage();
else if (page === 'job.html') jobPage();
else if (page === 'help.html') helpPage();
else notFoundPage();

function activityPage() {
    shell(`<main class="page-main" id="main" tabindex="-1"><div class="page-heading"><div><h1>Restore activity</h1><p>Queued extractions, completed restores and backup events.</p></div><a class="button secondary" href="/">${icon('folder')}Browse backups</a></div><div class="page-toolbar"><label class="search-field">${icon('search')}<input id="activity-search" type="search" aria-label="Filter activity" placeholder="Filter jobs or events…"><kbd>/</kbd></label><div class="segmented" role="group" aria-label="Activity status">${[['all','All'],['active','Active'],['done','Completed'],['err','Failed'],['backup','Backups']].map(([key,label]) => `<button data-filter="${key}" aria-pressed="${key === 'all'}">${label}</button>`).join('')}</div></div><p class="notice error page-error" id="activity-error" role="alert" hidden></p><div id="activity-list" class="activity-list">${emptyState('Loading activity','Connecting to the backup service…')}</div><p class="page-note">Recent activity is retained according to the server configuration. Job logs require authentication.</p></main>`,'activity');
    let jobs = [], filter = 'all', query = '', signature;
    const render = () => {
        const list = jobs.filter(job => (filter === 'all' || (filter === 'active' ? ['wait','run'].includes(job.state) : job.state === filter)) && [job.handle,job.backup,job.archive,job.short,job.info].some(value => String(value || '').toLocaleLowerCase().includes(query)));
        const next = JSON.stringify(list);
        if (signature === next) return;
        signature = next;
        document.getElementById('activity-list').innerHTML = list.length ? list.map(jobRow).join('') : emptyState('No matching activity',jobs.length ? 'Choose another filter to see more jobs.' : 'Restore jobs and backup events will appear here.');
    };
    document.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => {
        filter = button.dataset.filter;
        document.querySelectorAll('[data-filter]').forEach(target => target.setAttribute('aria-pressed',target === button));
        render();
    }));
    document.getElementById('activity-search').addEventListener('input',event => { query = event.target.value.trim().toLocaleLowerCase(); render(); });
    searchShortcut('activity-search');
    pollStatus(status => { renderSources(status); jobs = [...(status.state || [])].reverse(); document.getElementById('activity-error').hidden = true; render(); },error => {
        const target = document.getElementById('activity-error'); target.textContent = error.message; target.hidden = false;
    });
}

function jobPage() {
    const handle = new URLSearchParams(location.search).get('handle');
    shell(`<main class="page-main" id="main" tabindex="-1"><div class="page-heading"><div><h1>Restore job</h1><p id="job-handle"></p></div><a class="button secondary" href="/activity.html">${icon('activity')}All activity</a></div><div id="job-overview" class="job-overview"></div><p class="job-description" id="job-description" role="status">Loading job details…</p><p class="notice error log-error" id="job-error" role="alert" hidden></p><section class="log-panel"><div class="log-heading"><h2>${icon('terminal')}Job log</h2><div><button class="small-button" data-action="refresh-log">${icon('restore')}Refresh</button> <a id="download-log" class="button secondary" hidden>Download full log</a></div></div><pre class="job-log" id="job-log" tabindex="0" aria-label="Job log">Loading log…</pre><p id="log-note" class="log-note">Only this job's extraction log is shown.</p></section></main>`,'activity');
    if (!validHandle(handle)) {
        document.getElementById('job-description').textContent = 'This job identifier is invalid. Open a job from Restore activity.';
        document.getElementById('job-log').textContent = 'No log requested.';
        document.querySelector('[data-action="refresh-log"]').disabled = true;
        pollStatus(status => renderSources(status));
        return;
    }
    document.title = `Job ${handle.slice(0,8)} · Borg restore`;
    document.getElementById('job-handle').textContent = handle;
    const download = document.getElementById('download-log');
    download.href = `/log/${handle}.log`; download.download = `${handle}.log`; download.hidden = false;
    let job, fetching = false, logLoaded = false;
    const loadLog = async () => {
        if (fetching) return;
        fetching = true;
        const output = document.getElementById('job-log');
        const follow = logLoaded && output.scrollHeight - output.clientHeight - output.scrollTop < 30;
        try {
            const response = await fetch(`/log/${handle}.log`, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(30000) });
            if (!response.ok) {
                const message = response.status === 404 ? job?.state === 'wait' ? 'The log will appear when the worker starts.' : 'This job log is not available on the server.' : response.status === 401 ? 'Authentication is required to read this log. Sign in and refresh.' : 'The job log could not be loaded. Please refresh.';
                throw Error(message);
            }
            // A long extraction can produce hundreds of megabytes. Bound the
            // browser preview and retain a separate authenticated download link.
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            const limit = 1024 * 1024;
            let remaining = limit, text = '', truncated = false;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const take = value.subarray(0,remaining);
                    text += decoder.decode(take,{ stream: true });
                    remaining -= take.byteLength;
                    if (remaining === 0) { truncated = true; await reader.cancel(); break; }
                }
                text += decoder.decode();
            } finally { reader.releaseLock(); }
            output.textContent = text || 'The log is empty. Waiting for worker output…';
            if (follow) output.scrollTop = output.scrollHeight;
            document.getElementById('log-note').textContent = truncated ? 'Preview limited to the first 1 MiB. Download the full log for the remaining output.' : ['wait','run'].includes(job?.state) ? 'Updates every five seconds while this job is queued or running.' : 'The full destination path and extraction result are recorded in this log.';
            document.getElementById('job-error').hidden = true;
            logLoaded = true;
        } catch (error) {
            const target = document.getElementById('job-error'); target.textContent = error.message; target.hidden = false;
            if (!logLoaded) output.textContent = 'No log output loaded.';
        } finally { fetching = false; }
    };
    document.querySelector('[data-action="refresh-log"]').addEventListener('click',loadLog);
    let signature = null;
    pollStatus(status => {
        job = (status.state || []).find(entry => entry.handle === handle);
        renderSources(status,job?.backup);
        const next = JSON.stringify(job);
        if (signature !== next) {
            signature = next;
            document.getElementById('job-overview').innerHTML = job ? `<div><dt>Status</dt><dd>${statusBadge(job)}</dd></div><div><dt>Backup source</dt><dd>${job.backup ? `<a class="text-button" href="${sourceHref(job.backup)}">${esc(job.backup)}</a>` : '—'}</dd></div><div><dt>Archive</dt><dd title="${esc(captureLabel(job.archive))}">${esc(archiveLabel(job.archive))}</dd></div><div><dt>Queued</dt><dd>${esc(timestamp(job.tschedule))}</dd></div><div><dt>Started</dt><dd>${esc(timestamp(job.texecute))}</dd></div><div><dt>Finished</dt><dd>${esc(timestamp(job.tfinish))}</dd></div>` : '';
            document.getElementById('job-description').textContent = job ? job.info || job.short || 'Job details are available in the log.' : 'This job is no longer in recent activity. Its log may still be available.';
        }
        if (!logLoaded || ['wait','run'].includes(job?.state) || next !== loadLog.lastJob) { loadLog.lastJob = next; loadLog(); }
    },error => {
        const target = document.getElementById('job-error'); target.textContent = error.message; target.hidden = false;
        if (!logLoaded) loadLog();
    });
    loadLog();
}

function helpPage() {
    shell(`<main class="page-main" id="main" tabindex="-1"><div class="page-heading"><div><h1>Operator guide</h1><p>Browse indexed backups and queue restores.</p></div><a class="button secondary" href="/">${icon('folder')}Open workspace</a></div><article class="help-content"><section><h2>Browse the directory tree</h2><p>Choose a backup source from the rail. The tree combines paths from every indexed archive. Click a directory name or its arrow to open or close it. Directories load only when opened; closing a branch preserves its selections and nested expansion state.</p><p>The filter searches only paths already loaded during this session. It does not recursively scan unopened directories. Clear the filter and open more branches to include their paths. Click a column heading to sort; the density button switches between 24 and 28 pixel rows.</p></section><section><h2>Select paths and an archive</h2><ol><li>Use the checkboxes to select files, links or complete directories.</li><li>Choose a compatible archive in the restore plan. Unavailable dates are disabled.</li><li>Review the exact paths, archive and estimated size, then queue the restore.</li></ol><p>A mixed checkbox means that part of a directory is selected. Selecting all children selects the directory as a whole: Borg reconstructs that directory as it existed in the chosen archive, rather than requiring every historical child to coexist. Counts and sizes are maximum estimates.</p><p>Archive labels represent the working day. Captures before 06:00 count toward the preceding day. The actual capture time is shown in the restore plan and review. Darker history marks indicate changed versions; click a file name to inspect its complete archive history.</p></section><section><h2>Follow a restore</h2><p>Activity lists queued, running, completed and failed jobs. Open a job to read its extraction log and see the full destination path. Long jobs can take hours. The preview shows at most the first 1 MiB; the full authenticated log can be downloaded separately.</p><p>Each job extracts into a new private <code>ARCHIVE-JOB_HANDLE</code> directory within the source's configured restore root. Access restored files through the regular filesystem or network share. The web interface does not serve archived or restored file contents.</p><p>Large restores require an extra confirmation. Check destination capacity before queuing them. If a submission loses its connection, check Activity before retrying to avoid duplicate jobs.</p></section><section><h2>Keyboard shortcuts</h2><table class="shortcuts"><tbody><tr><th><kbd>/</kbd></th><td>Focus the path filter</td></tr><tr><th><kbd>↑</kbd> <kbd>↓</kbd></th><td>Move through tree rows</td></tr><tr><th><kbd>→</kbd> <kbd>←</kbd></th><td>Expand/collapse a directory or move to its child/parent</td></tr><tr><th><kbd>Space</kbd></th><td>Select or deselect the focused row</td></tr><tr><th><kbd>Enter</kbd></th><td>Open a directory or inspect a file</td></tr><tr><th><kbd>Home</kbd> <kbd>End</kbd></th><td>Move to the first/last visible tree entry</td></tr><tr><th><kbd>Page Up</kbd> <kbd>Page Down</kbd></th><td>Move one screen through the tree</td></tr><tr><th><kbd>Ctrl / ⌘ + Enter</kbd></th><td>Review the current restore selection</td></tr><tr><th><kbd>Escape</kbd></th><td>Close a dialog</td></tr></tbody></table></section><section><h2>Access and administration</h2><p>Backup browsing, restore requests and logs use the configured HTTP Basic account. Your browser or authentication proxy handles sign-in. Backup names and recent activity are visible without authentication by design; the tool is intended for instructed operators.</p><p><a href="https://github.com/mshopf/borg-webgui#client-usage" target="_blank" rel="noopener noreferrer">Project documentation ${icon('right')}</a></p></section></article></main>`,'help');
    pollStatus(status => renderSources(status));
}

function notFoundPage() {
    shell(`<main class="page-main" id="main" tabindex="-1"><div class="page-heading"><h1>Page not found</h1></div>${emptyState('This page is unavailable','Use the source rail to browse backups or return to the workspace.','<a class="button primary" href="/">Open workspace</a>')}</main>`,'error');
    // Error screens need no authenticated directory read.
    pollStatus(status => renderSources(status));
}

function searchShortcut(id) {
    document.addEventListener('keydown',event => {
        if (event.key === '/' && !['INPUT','SELECT','TEXTAREA'].includes(document.activeElement.tagName)) {
            event.preventDefault(); document.getElementById(id).focus();
        }
    });
}
