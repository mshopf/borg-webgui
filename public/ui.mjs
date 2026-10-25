import { archiveDate, workingDate } from './tree-model.mjs';

const paths = {
    archive: 'M4 7h16v13H4z M3 3h18v4H3z M9 11h6',
    server: 'M4 3h16v7H4z M4 14h16v7H4z M7 6h1 M7 17h1',
    folder: 'M3 6h6l2 3h10v11H3z', file: 'M6 3h8l4 4v14H6z M14 3v5h5',
    link: 'm10 13 4-4 M8 15l-1 1a4 4 0 0 1-5-5l4-4a4 4 0 0 1 5 0 M13 9l1-1a4 4 0 0 1 5 5l-4 4a4 4 0 0 1-5 0',
    search: 'm20 20-4-4 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
    down: 'm5 9 7 7 7-7', right: 'm9 5 7 7-7 7', up: 'm5 14 7-7 7 7',
    restore: 'M4 11a8 8 0 1 1 2 7 M4 4v7h7', close: 'm6 6 12 12 M18 6 6 18',
    activity: 'm3 12 4 0 3-8 4 16 3-8h4', clock: 'M12 6v6l4 2 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
    check: 'm5 12 4 4L19 6', info: 'M12 11v6 M12 7h.01 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
    list: 'M8 6h12 M8 12h12 M8 18h12 M3 6h1 M3 12h1 M3 18h1',
    sliders: 'M4 7h16 M4 17h16 M8 4v6 M16 14v6', terminal: 'm4 6 6 6-6 6 M13 18h7',
    help: 'M9 8a3 3 0 1 1 4 3c-1 1-1 1-1 3 M12 18h.01 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
};
export const icon = name => `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name] || paths.file}"/></svg>`;
export const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const number = value => Number(value || 0).toLocaleString();
export function bytes(value = 0) {
    if (!Number.isFinite(value)) return '—';
    if (value < 1024) return `${value} B`;
    const exponent = Math.min(4, Math.floor(Math.log(value) / Math.log(1024)));
    return `${(value / 1024 ** exponent).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][exponent]}`;
}
export const timestamp = value => value !== null && value !== undefined && value !== '' && Number.isFinite(new Date(value).getTime()) ? new Date(value).toLocaleString() : '—';
export const shortTime = value => value ? new Date(value).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '—';
export function archiveLabel(name, short = false) {
    const date = workingDate(name);
    return date ? date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(short ? {} : { year: 'numeric' }) }) : String(name || 'Unknown archive');
}
export const captureLabel = name => timestamp(archiveDate(name));
export const sourceHref = name => `/?backup=${encodeURIComponent(name)}`;
export const jobHref = handle => `/job.html?handle=${encodeURIComponent(handle)}`;
export const validHandle = handle => /^(?:[a-f0-9]{8}|[a-f0-9]{32})$/.test(handle || '');

export async function api(url, options = {}) {
    const response = await fetch(url, {
        ...options, credentials: 'same-origin', cache: 'no-store',
        signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000),
        headers: { Accept: 'application/json', ...options.headers },
    });
    if (!response.ok) {
        const messages = {
            400: 'The request could not be accepted. Reload the source and try again.',
            401: 'Authentication is required. Sign in with your configured account and retry.',
            403: 'This operation is not permitted for this source.',
            404: 'The requested source, archive, or path is no longer available.',
            429: 'The server is busy. Wait before trying again.',
        };
        const error = Error(messages[response.status] || 'The server could not complete the request. Please retry.');
        error.status = response.status;
        throw error;
    }
    return response.json();
}

export function shell(content, active = 'browse') {
    document.getElementById('app').innerHTML = `
        <a class="skip-link" href="#main">Skip to workspace</a>
        <header class="app-header">
            <a class="brand" href="/" aria-label="Borg restore home"><span class="brand-mark">${icon('archive')}</span><span>borg<span class="brand-sub">restore</span></span></a>
            <span class="header-context"><i class="connection-dot"></i>Restore workspace</span>
            <nav class="header-nav" aria-label="Workspace"><a href="/" ${active === 'browse' ? 'aria-current="page"' : ''}>Browse backups</a><a href="/activity.html" ${active === 'activity' ? 'aria-current="page"' : ''}>Activity</a><a href="/help.html" ${active === 'help' ? 'aria-current="page"' : ''}>Help</a></nav>
        </header>
        <div class="app-layout ${active === 'browse' ? 'with-inspector' : ''}">
            <aside class="source-rail"><div class="rail-heading"><h2>Backup sources</h2><span id="source-count">—</span></div><nav id="sources" aria-label="Backup sources"><p class="rail-message">Loading sources…</p></nav><div class="rail-bottom"><a href="/activity.html">${icon('activity')}Restore activity</a><a href="/help.html">${icon('help')}Operator guide</a></div></aside>
            ${content}
        </div>
        <footer class="app-footer"><span id="connection" role="status">Connecting…</span><span>${icon('check')}Backup archives remain unchanged</span>${active === 'browse' ? '<span class="keyboard-hint"><kbd>/</kbd> Search <kbd>Ctrl ↵</kbd> Review</span>' : location.pathname.endsWith('/activity.html') ? '<span class="keyboard-hint"><kbd>/</kbd> Search</span>' : '<a class="keyboard-hint" href="/help.html">Operator guide</a>'}</footer>
        <dialog id="dialog" aria-labelledby="dialog-title"></dialog><div id="toast" class="toast" role="status"></div>`;
    const dialog = document.getElementById('dialog');
    dialog.addEventListener('click', event => {
        if (event.target.closest('[data-close]')) dialog.close();
        if (event.target === dialog) {
            const rect = dialog.getBoundingClientRect();
            if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
        }
    });
}

export function renderSources(status, selected) {
    const names = Object.keys(status.backups || {}).sort((a, b) => a.localeCompare(b));
    const container = document.getElementById('sources');
    const signature = JSON.stringify([status.backups, selected]);
    if (container.dataset.signature === signature) return;
    container.dataset.signature = signature;
    document.getElementById('source-count').textContent = names.length;
    container.innerHTML = names.length ? names.map(name => `<a class="source-item ${name === selected ? 'active' : ''}" href="${sourceHref(name)}" data-source="${esc(name)}" ${name === selected ? 'aria-current="true"' : ''}><span class="source-glyph">${icon('server')}</span><span><strong>${esc(name)}</strong><small>${number(status.backups[name])} archives</small></span>${name === selected ? icon('right') : ''}</a>`).join('') : '<p class="rail-message">No sources available.</p>';
}

export function connection(error) {
    const target = document.getElementById('connection');
    target.classList.toggle('offline', !!error);
    target.textContent = error ? 'Connection unavailable · retrying' : `Connected · updated ${shortTime(Date.now())}`;
}

export function pollStatus(onStatus, onError = () => {}) {
    let stopped = false, running = false;
    const refresh = async () => {
        if (stopped || running) return;
        running = true;
        try {
            const status = await api('/api/status');
            if (!stopped) { connection(); await onStatus(status); }
        } catch (error) {
            if (!stopped) { connection(error); onError(error); }
        } finally { running = false; }
    };
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
    const visible = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', visible);
    const hide = event => {
        // A back/forward-cache entry is frozen, not destroyed. Resume its
        // existing poller when the operator returns from a job or help page.
        if (event.persisted) return;
        stopped = true; clearInterval(timer);
        document.removeEventListener('visibilitychange', visible);
        window.removeEventListener('pageshow', visible);
        window.removeEventListener('pagehide', hide);
    };
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', visible);
    refresh();
    return refresh;
}

export function showDialog(title, content) {
    const dialog = document.getElementById('dialog');
    if (dialog.open) dialog.close();
    dialog.innerHTML = `<button class="icon-button dialog-close" data-close aria-label="Close dialog">${icon('close')}</button><h2 id="dialog-title">${esc(title)}</h2>${content}`;
    dialog.showModal();
    return dialog;
}

let toastTimer;
export function toast(message) {
    const target = document.getElementById('toast');
    target.textContent = message;
    target.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => target.classList.remove('visible'), 4500);
}

export function statusBadge(job) {
    const label = { wait: 'Queued', run: 'Restoring', done: 'Restored', err: 'Failed', backup: 'Backup' }[job.state] || 'Unknown';
    const state = ['wait', 'run', 'done', 'err', 'backup'].includes(job.state) ? job.state : 'unknown';
    return `<span class="status ${state}">${job.state === 'run' ? '<i></i>' : ''}${label}</span>`;
}

export function jobRow(job) {
    const tag = validHandle(job.handle) ? 'a' : 'div';
    return `<${tag} class="job-row" ${tag === 'a' ? `href="${jobHref(job.handle)}"` : ''}><span class="job-icon">${icon(job.state === 'run' ? 'activity' : job.state === 'wait' ? 'clock' : job.state === 'err' ? 'info' : 'check')}</span><span class="job-summary"><strong title="${esc(job.short || job.archive || 'Backup event')}">${esc(job.short || job.archive || 'Backup event')}</strong><small>${esc(job.backup || job.archive || '')}</small></span><span class="job-info">${esc(job.info || '')}</span>${statusBadge(job)}<time>${esc(shortTime(job.tfinish || job.texecute || job.tschedule))}</time>${tag === 'a' ? icon('right') : ''}</${tag}>`;
}

export function emptyState(title, message, action = '') {
    return `<div class="empty-state">${icon('archive')}<h2>${esc(title)}</h2><p>${esc(message)}</p>${action}</div>`;
}
