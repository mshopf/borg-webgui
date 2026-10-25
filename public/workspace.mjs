import { BackupTree, archiveIndices, encodePath, virtualWindow, scrollForRow } from './tree-model.mjs';
import { icon, esc, bytes, number, timestamp, archiveLabel, captureLabel, api, shell, renderSources, pollStatus, showDialog, toast, jobRow, jobHref, validHandle, emptyState } from './ui.mjs';

export function startWorkspace() {
    shell(`<main class="browser-main" id="main" tabindex="-1">
        <div class="page-title"><h1>Backup tree</h1><span id="archive-count" class="source-stat"></span></div>
        <div class="path-bar"><nav id="breadcrumbs" class="breadcrumbs" aria-label="Current path"><span>Choose a backup source</span></nav><button class="icon-button" data-action="refresh" aria-label="Refresh status" title="Refresh status">${icon('restore')}</button></div>
        <div class="browser-tools"><label class="search-field">${icon('search')}<input type="search" id="file-search" placeholder="Filter loaded paths…" aria-label="Filter loaded paths" title="Searches paths in directories opened during this session; does not scan unopened directories."><kbd>/</kbd></label><div class="segmented" role="group" aria-label="Path types"><button data-filter="all" aria-pressed="true">All paths</button><button data-filter="folders" aria-pressed="false">Folders</button></div><button class="small-button" data-action="collapse-all">${icon('list')}Collapse all</button><button class="icon-button" data-action="density" aria-label="Use 28 pixel rows" title="Toggle row density">${icon('sliders')}</button></div>
        <div id="tree-notice" class="notice" role="status" hidden></div>
        <div id="tree-viewport" class="tree-viewport" tabindex="0" aria-label="Backup file tree">
            <table id="tree-table" class="file-table" role="treegrid" aria-label="Backup file tree" aria-multiselectable="true" aria-describedby="tree-instructions" hidden><thead><tr role="row"><th role="columnheader"><div class="name-heading"><input id="select-all" type="checkbox" aria-label="Select the complete source"><button data-sort="name">Name <span class="sort-indicator"></span></button><span>Entries</span></div></th><th role="columnheader"><button data-sort="size">Size <span class="sort-indicator"></span></button></th><th role="columnheader"><button data-sort="modified">Modified <span class="sort-indicator"></span></button></th><th role="columnheader"><span id="version-range">Archives</span></th></tr></thead><tbody id="tree-body"></tbody></table>
            <div id="tree-message">${emptyState('Loading workspace', 'Connecting to the backup service…')}</div>
        </div>
        <div class="browser-foot"><span id="tree-stats">Directories load when opened</span><span id="tree-instructions">↑ ↓ Navigate · ← → Open/close · Space Select</span></div>
        <section class="activity-panel"><div class="section-heading"><h2>${icon('activity')}Restore activity</h2><a href="/activity.html">View all</a></div><div id="recent-jobs"><p class="quiet">Loading activity…</p></div></section>
    </main><aside class="restore-inspector" aria-label="Restore plan"><div class="inspector-heading"><span class="accent-icon">${icon('restore')}</span><h2>Restore plan</h2><span id="selected-pill" class="count-pill">0</span></div><div id="restore-plan"></div><div class="inspector-foot">${icon('check')}Archives are opened read-only</div></aside>`);

    const state = {
        source: null, model: null, status: null, statusError: null, sourceError: null,
        query: '', searchCollapsed: new Set(), foldersOnly: false, sort: 'name', ascending: true, rowHeight: 24,
        activeId: null, pathId: null, archive: null, rows: [], summary: null, generation: 0,
        loading: false, stale: false, submitting: false, checking: false,
    };
    const models = new Map();
    let controller, windowKey, scrollFrame, reviewPlan, inspectorKey;
    const app = document.getElementById('app');
    const viewport = document.getElementById('tree-viewport');
    const tbody = document.getElementById('tree-body');
    const table = document.getElementById('tree-table');
    const search = document.getElementById('file-search');
    const dialog = document.getElementById('dialog');
    const archiveOrder = () => (state.model?.archives || []).map((name, index) => ({ name, index })).filter(item => item.name).sort((a, b) => b.name.localeCompare(a.name));
    const available = () => state.summary?.nodes.length ? state.summary.archives : archiveOrder().map(item => item.index);
    const restoreAllowed = () => state.status?.restorable?.[state.source] !== false;
    const canReview = () => !!state.summary?.nodes.length && state.summary.paths.length <= 10000 && available().includes(state.archive) && restoreAllowed() && !state.stale && !state.statusError && !state.loading && !state.submitting && !state.checking;
    const isExpanded = node => state.query ? node.children !== null && !state.searchCollapsed.has(node.path) : node.open;
    const rowNode = element => state.model?.byId.get(Number(element?.closest('[data-node]')?.dataset.node));

    function setMessage(title, message, retry = false) {
        table.hidden = true;
        document.getElementById('tree-message').hidden = false;
        document.getElementById('tree-message').innerHTML = emptyState(title, message, retry ? '<button class="button secondary" data-action="reload-source">Retry</button>' : '');
    }

    async function activate(name, force = false) {
        if (!name || (name === state.source && state.loading && !force)) return;
        controller?.abort();
        controller = new AbortController();
        const generation = ++state.generation;
        state.source = name;
        state.model = null;
        state.sourceError = null;
        state.stale = false;
        state.loading = true;
        state.query = search.value = '';
        state.searchCollapsed.clear();
        state.foldersOnly = false;
        state.activeId = null;
        state.pathId = null;
        state.archive = null;
        state.summary = null;
        state.rows = [];
        viewport.scrollTop = 0;
        renderSources(state.status || { backups: {} }, name);
        renderInspector(); renderPath(); renderControls();
        document.title = `${name} · Borg restore`;
        setMessage('Loading backup tree', name);
        try {
            if (!Object.hasOwn(state.status?.backups || {}, name)) throw Error('This backup source is not available. Choose another source from the sidebar.');
            let model = force ? null : models.get(name);
            if (!model) {
                const [archives, data] = await Promise.all([
                    api(`/api/archives/${encodeURIComponent(name)}`, { signal: controller.signal }),
                    api(`/api/data/${encodeURIComponent(name)}/`, { signal: controller.signal }),
                ]);
                model = new BackupTree(data, archives);
            }
            if (generation !== state.generation) return;
            models.set(name, model);
            state.model = model;
            state.archive = archiveOrder()[0]?.index ?? null;
            state.loading = false;
            refreshSelection(); renderTree(); renderPath();
        } catch (error) {
            if (generation !== state.generation || error.name === 'AbortError') return;
            state.loading = false;
            state.sourceError = error.message;
            setMessage('Unable to open source', error.message, true);
            renderInspector();
        }
    }

    function renderPath() {
        const node = state.model?.byId.get(state.pathId);
        const ancestors = [];
        for (let parent = node?.directory ? node : node?.parent; parent && parent !== state.model?.root; parent = parent.parent) ancestors.unshift(parent);
        const root = state.source ? `<button data-action="tree-top">${icon('server')}${esc(state.source)}</button>` : '<span>Choose a backup source</span>';
        document.getElementById('breadcrumbs').innerHTML = root + ancestors.map(parent => `${icon('right')}<button data-focus-node="${parent.id}" title="${esc(parent.path)}">${esc(parent.name)}</button>`).join('');
        document.getElementById('archive-count').textContent = state.status && state.source ? `${number(state.status.backups[state.source])} archives${restoreAllowed() ? '' : ' · browse only'}` : '';
    }

    function renderControls() {
        app.querySelectorAll('[data-filter]').forEach(button => button.setAttribute('aria-pressed', (button.dataset.filter === 'folders') === state.foldersOnly));
        app.querySelector('[data-action="density"]').setAttribute('aria-label', `Use ${state.rowHeight === 24 ? 28 : 24} pixel rows`);
        table.querySelectorAll('[data-sort]').forEach(button => {
            button.querySelector('.sort-indicator').textContent = button.dataset.sort === state.sort ? state.ascending ? '↑' : '↓' : '';
            button.closest('th').setAttribute('aria-sort', button.dataset.sort === state.sort ? state.ascending ? 'ascending' : 'descending' : 'none');
        });
    }

    function refreshSelection() {
        state.summary = state.model?.summary() || null;
        if (!state.summary?.nodes.length && state.archive === null) state.archive = archiveOrder()[0]?.index ?? null;
        if (state.summary?.nodes.length && !available().includes(state.archive)) state.archive = null;
        renderInspector();
    }

    function renderInspector() {
        const summary = state.summary;
        const nodes = summary?.nodes || [];
        const dates = archiveOrder();
        const compatible = new Set(available());
        const signature = JSON.stringify([state.source, state.model?.archives, summary?.paths, summary?.count, summary?.size, state.archive, restoreAllowed(), state.stale, !!state.statusError, state.loading, state.submitting, state.checking]);
        if (inspectorKey === signature) return;
        inspectorKey = signature;
        const focusedId = document.getElementById('restore-plan').contains(document.activeElement) ? document.activeElement.id : null;
        document.getElementById('selected-pill').textContent = number(summary?.count);
        document.getElementById('restore-plan').innerHTML = `
            <div class="selection-label"><h3>Selected paths</h3><button class="text-button" data-action="clear" ${nodes.length ? '' : 'disabled'}>Clear</button></div>
            ${nodes.length ? `<ul class="selection-list">${nodes.slice(0,50).map(node => `<li><span class="file-icon">${icon(node.directory ? 'folder' : node.data.l !== undefined ? 'link' : 'file')}</span><span><strong title="${esc(node.path)}">${esc(node.name)}</strong><small title="${esc(node.path)}">${esc(node.path)} · ${bytes(node.data.S ?? node.data.s ?? 0)}</small></span><button class="icon-button small" data-remove="${node.id}" aria-label="Remove ${esc(node.path)}">${icon('close')}</button></li>`).join('')}${nodes.length > 50 ? `<li class="quiet">${number(nodes.length - 50)} more selected paths</li>` : ''}</ul>` : '<p class="empty-selection">Select files or directories in the tree.</p>'}
            <div class="inspector-divider"></div>
            <label class="archive-select"><span>Restore from</span><select id="restore-archive" ${dates.length ? '' : 'disabled'}><option value="" ${state.archive === null ? 'selected' : ''} disabled>Choose a compatible archive</option>${dates.map(({name,index}) => `<option value="${index}" ${state.archive === index ? 'selected' : ''} ${compatible.has(index) ? '' : 'disabled'}>${esc(archiveLabel(name))}${index === dates[0].index ? ' (latest)' : ''}</option>`).join('')}</select></label>
            <p class="archive-caption">${state.archive ? `Captured ${esc(captureLabel(state.model.archives[state.archive]))}` : 'Dates before 06:00 represent the previous day.'}</p>
            ${nodes.length && !compatible.size ? '<p class="notice warning">No archive contains this combination. Select fewer paths or select a whole directory.</p>' : nodes.length && state.archive === null ? '<p class="notice">Choose an archive containing all selected paths.</p>' : ''}
            ${!restoreAllowed() ? '<p class="notice">This source is available for browsing only.</p>' : ''}
            ${nodes.length > 10000 ? '<p class="notice warning">Select at most 10,000 paths. Selecting a whole directory counts as one path.</p>' : ''}
            <div class="destination"><span>Destination directory</span><code>${state.archive ? esc(state.model.archives[state.archive]) : 'ARCHIVE'}-&lt;job handle&gt;</code><small>Created in the configured restore location. The job log contains the full path.</small></div>
            <dl class="restore-totals"><div><dt>Selected entries</dt><dd>${number(summary?.count)}</dd></div><div><dt>Estimated size</dt><dd>${bytes(summary?.size)}</dd></div></dl>
            <button class="button primary" data-action="review" ${canReview() ? '' : 'disabled'}>${icon('restore')}${state.checking ? 'Checking archive…' : state.submitting ? 'Submitting…' : 'Review restore'}</button><p class="review-hint">Counts and sizes are maximum estimates.</p>`;
        const all = document.getElementById('select-all');
        const selected = state.model?.selectionState(state.model.root);
        all.checked = selected === 'checked'; all.indeterminate = selected === 'mixed';
        all.disabled = !state.model;
        if (focusedId) document.getElementById(focusedId)?.focus({ preventScroll: true });
    }

    function renderTree(keepFocus = true) {
        if (!state.model) return;
        state.rows = state.model.visibleRows(state);
        document.getElementById('tree-message').hidden = state.rows.length > 0;
        if (!state.rows.length) document.getElementById('tree-message').innerHTML = emptyState(state.query ? 'No matching loaded paths' : 'No paths to display', state.query ? 'Try another filter, or clear it and open more directories.' : 'This source or folder filter contains no entries.');
        table.hidden = !state.rows.length;
        table.setAttribute('aria-rowcount', state.rows.length + 1);
        if (!state.rows.some(row => row.node.id === state.activeId)) state.activeId = state.rows[0]?.node.id ?? null;
        viewport.style.setProperty('--row-height', `${state.rowHeight}px`);
        viewport.style.setProperty('--tree-content-height', `${Math.min(540,state.rows.length * state.rowHeight + 26)}px`);
        const dates = archiveOrder().slice(0,7);
        document.getElementById('version-range').textContent = dates.length ? `${archiveLabel(dates[0].name,true)} → ${archiveLabel(dates.at(-1).name,true)}` : 'Archives';
        document.getElementById('tree-stats').textContent = `${number(state.rows.length)} rows · ${number(state.model.nodes.size - 1)} loaded paths · ${number(state.model.root.data.C)} source entries`;
        const notice = document.getElementById('tree-notice');
        notice.hidden = !state.stale;
        notice.innerHTML = 'The archive index changed. Reload this source before restoring. <button class="text-button" data-action="reload-source">Reload source</button>';
        renderControls();
        windowKey = null;
        renderWindow(keepFocus);
    }

    function renderWindow(keepFocus = true) {
        if (!state.model || table.hidden) return;
        const win = virtualWindow(state.rows.length, viewport.scrollTop, Math.max(24, viewport.clientHeight - 26), state.rowHeight);
        const signature = `${win.start}:${win.end}:${win.before}:${win.after}`;
        if (windowKey === signature) return;
        windowKey = signature;
        const focused = keepFocus && tbody.contains(document.activeElement) ? { id: rowNode(document.activeElement)?.id, control: document.activeElement.dataset.control || 'row' } : null;
        const dates = archiveOrder().slice(0,7);
        tbody.innerHTML = `<tr class="tree-spacer" aria-hidden="true"><td colspan="4" id="spacer-top"></td></tr>` + state.rows.slice(win.start,win.end).map(({node,depth,position,siblings},offset) => {
            const selected = state.model.selectionState(node);
            const indices = archiveIndices(node.data.a);
            const expanded = isExpanded(node);
            return `<tr role="row" data-node="${node.id}" data-control="row" tabindex="${node.id === state.activeId ? 0 : -1}" aria-level="${depth + 1}" aria-posinset="${position}" aria-setsize="${siblings}" aria-rowindex="${win.start + offset + 2}" aria-selected="${selected === 'checked'}" ${node.directory ? `aria-expanded="${expanded}"` : ''} ${node.loading ? 'aria-busy="true"' : ''} class="tree-row ${selected === 'checked' ? 'selected' : ''} ${node.directory ? 'directory-row' : ''}" aria-label="${esc(node.path)}, ${bytes(node.data.S ?? node.data.s ?? 0)}">
                <td role="gridcell"><div class="file-name"><input type="checkbox" tabindex="-1" data-select="${node.id}" data-control="select" aria-label="Select ${esc(node.path)}" ${selected === 'checked' ? 'checked' : ''} ${selected === 'mixed' ? 'data-mixed' : ''}>${node.directory ? `<button class="disclosure" tabindex="-1" data-toggle="${node.id}" data-control="toggle" aria-label="${expanded ? 'Collapse' : 'Expand'} ${esc(node.path)}" aria-expanded="${expanded}">${node.loading ? '<span class="spinner"></span>' : icon(expanded ? 'down' : 'right')}</button>` : '<span class="disclosure-spacer"></span>'}<span class="file-icon">${icon(node.directory ? 'folder' : node.data.l !== undefined ? 'link' : 'file')}</span><button class="file-link" tabindex="-1" data-${node.directory ? 'toggle' : 'inspect'}="${node.id}" data-control="name" title="${esc(node.path)}"><span>${esc(node.name)}</span></button>${node.directory ? `<span class="child-count" title="Estimated descendant entries">${number(node.data.C)}</span>` : ''}${node.data.l !== undefined ? '<span class="link-label">Link</span>' : ''}${node.error ? '<button class="load-error" tabindex="-1" data-toggle="'+node.id+'" data-control="retry" title="Retry directory loading">Retry</button>' : ''}</div></td>
                <td role="gridcell" tabindex="-1">${bytes(node.data.S ?? node.data.s ?? 0)}</td><td role="gridcell" tabindex="-1" class="modified-cell" title="${esc(timestamp(node.data.t))}">${node.data.t !== undefined ? esc(timestamp(node.data.t)) : '—'}</td>
                <td role="gridcell"><div class="version-band" aria-label="Available in ${indices.size} archives">${dates.map(({name,index}) => `<button tabindex="-1" data-archive="${index}" data-control="archive-${index}" class="${indices.has(index) ? 'present' : ''} ${node.data.a?.includes(-index) ? 'changed' : ''} ${state.archive === index ? 'current' : ''}" ${indices.has(index) ? '' : 'disabled'} aria-label="Use ${esc(archiveLabel(name))} archive" title="${esc(captureLabel(name))}: ${indices.has(index) ? node.data.a.includes(-index) ? 'changed version' : 'available' : 'not present'}"></button>`).join('')}</div></td>
            </tr>`;
        }).join('') + '<tr class="tree-spacer" aria-hidden="true"><td colspan="4" id="spacer-bottom"></td></tr>';
        // Direct style properties retain the strict CSP; no inline style strings.
        document.getElementById('spacer-top').style.height = `${win.before}px`;
        document.getElementById('spacer-bottom').style.height = `${win.after}px`;
        tbody.querySelectorAll('.tree-row').forEach((row,index) => {
            const name = row.querySelector('.file-name');
            const depth = state.rows[win.start + index].depth * 14;
            name.style.paddingLeft = `${depth}px`;
            name.style.backgroundSize = `${depth}px 100%`;
        });
        tbody.querySelectorAll('[data-mixed]').forEach(input => { input.indeterminate = true; });
        if (focused) {
            const row = tbody.querySelector(`[data-node="${focused.id}"]`);
            (row?.querySelector(`[data-control="${focused.control}"]`) || row || viewport).focus({ preventScroll: true });
        }
    }

    function focusRow(index) {
        if (!state.rows.length) return;
        index = Math.max(0,Math.min(state.rows.length - 1,index));
        state.activeId = state.pathId = state.rows[index].node.id;
        const height = Math.max(24,viewport.clientHeight - 26);
        const first = virtualWindow(state.rows.length,viewport.scrollTop,height,state.rowHeight,0).start;
        const page = Math.max(1,Math.floor(height / state.rowHeight));
        if (index < first || index >= first + page) viewport.scrollTop = scrollForRow(index < first ? index : Math.max(0,index - page + 1),state.rows.length,height,state.rowHeight);
        windowKey = null; renderWindow(false);
        tbody.querySelector(`[data-node="${state.activeId}"]`)?.focus({ preventScroll: true });
        renderPath();
    }

    async function toggleDirectory(node, requested) {
        if (!node?.directory) return;
        const model = state.model, generation = state.generation;
        const open = requested ?? !isExpanded(node);
        if (state.query) { if (open) state.searchCollapsed.delete(node.path); else state.searchCollapsed.add(node.path); }
        model.setOpen(node, open);
        if (node.open && node.children === null) {
            const promise = model.load(node,path => api(`/api/data/${encodeURIComponent(state.source)}/${encodePath(path)}`, { signal: controller.signal }));
            renderTree();
            try { await promise; }
            catch (error) {
                if (generation === state.generation && error.name !== 'AbortError') { model.setOpen(node,false); toast(error.message); }
            }
        }
        if (generation === state.generation) { renderTree(); renderPath(); }
    }

    function inspect(node) {
        if (!node) return;
        const indices = archiveIndices(node.data.a);
        const dates = archiveOrder();
        showDialog(node.name, `<p class="path-text">${esc(node.path)}</p><dl class="detail-grid"><div><dt>Size</dt><dd>${bytes(node.data.S ?? node.data.s ?? 0)}</dd></div><div><dt>Modified</dt><dd>${esc(timestamp(node.data.t))}</dd></div>${node.data.l !== undefined ? `<div><dt>Link target</dt><dd>${esc(node.data.l)}</dd></div>` : ''}</dl><h3>Archive history</h3><div class="archive-history">${dates.map(({name,index}) => `<button data-archive="${index}" ${indices.has(index) ? '' : 'disabled'} class="${state.archive === index ? 'active' : ''}"><span><strong>${esc(archiveLabel(name))}</strong><small>Captured ${esc(captureLabel(name))}</small></span><span>${indices.has(index) ? node.data.a.includes(-index) ? 'Changed' : 'Available' : 'Not present'}</span></button>`).join('')}</div><p class="quiet detail-note">Metadata only. File contents are accessed through the restored filesystem.</p><div class="dialog-actions"><button class="button secondary" data-close>Close</button></div>`);
    }

    async function review() {
        if (!canReview()) return;
        const model = state.model, source = state.source;
        state.checking = true; renderInspector();
        try {
            const archives = await api(`/api/archives/${encodeURIComponent(source)}`, { signal: controller.signal });
            if (model !== state.model) return;
            if (JSON.stringify(archives) !== JSON.stringify(model.archives)) {
                state.stale = true; renderTree();
                toast('The archive index changed. Reload this source before restoring.');
                return;
            }
            const summary = state.summary;
            const config = state.status?.config || {};
            const large = summary.count > (config.max_restore_entries_trivial ?? 1000) || summary.size > (config.max_restore_size_trivial ?? 100 * 1024 * 1024);
            reviewPlan = { source, model, archive: model.archives[state.archive], paths: [...summary.paths] };
            showDialog('Review restore', `<p class="dialog-intro">Check the archive and paths before queuing extraction.</p><dl class="review-source"><dt>Backup source</dt><dd>${esc(source)}</dd><dt>Archive</dt><dd>${esc(archiveLabel(reviewPlan.archive))}<small>Captured ${esc(captureLabel(reviewPlan.archive))}</small></dd></dl><ul class="review-paths">${summary.paths.slice(0,100).map(path => `<li>${icon(path.endsWith('/') ? 'folder' : 'file')}<code>${esc(path)}</code></li>`).join('')}</ul>${summary.paths.length > 100 ? `<p class="quiet">${number(summary.paths.length - 100)} additional paths</p>` : ''}<div class="review-destination"><span>New destination directory</span><code>${esc(reviewPlan.archive)}-&lt;job handle&gt;</code><small>Inside the configured restore root; the full path appears in the job log.</small></div><div class="dialog-summary"><span>${number(summary.count)} entries, estimated</span><strong>${bytes(summary.size)}</strong></div>${large ? '<label class="large-confirmation"><input type="checkbox" id="large-confirmation">I confirm this large restore and have checked the available destination space.</label>' : ''}<p id="restore-error" class="notice error" role="alert" hidden></p><div class="dialog-actions"><button class="button secondary" data-close>Back to selection</button><button class="button primary" data-action="confirm-restore" ${large ? 'disabled' : ''}>${icon('restore')}Queue restore</button></div>`);
        } catch (error) {
            if (model === state.model && error.name !== 'AbortError') toast(error.message);
        } finally { state.checking = false; renderInspector(); }
    }

    async function submitRestore() {
        if (!reviewPlan || state.submitting || reviewPlan.model !== state.model) return;
        state.submitting = true;
        const button = dialog.querySelector('[data-action="confirm-restore"]');
        button.disabled = true; button.textContent = 'Submitting…'; renderInspector();
        try {
            const handle = await api(`/api/restore/${encodeURIComponent(reviewPlan.source)}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Borg-WebGUI': '1' },
                body: JSON.stringify({ archive: reviewPlan.archive, list: reviewPlan.paths }),
            });
            if (!validHandle(handle)) throw Error('The server returned an unexpected job identifier. Check activity before retrying.');
            reviewPlan.model.clearSelection(); reviewPlan = null;
            refreshSelection(); renderTree();
            showDialog('Restore queued', `<p class="dialog-intro">The worker will extract the selected paths into a new private directory.</p><code class="job-handle">${esc(handle)}</code><p class="quiet">You can continue browsing while extraction runs.</p><div class="dialog-actions"><button class="button secondary" data-close>Continue browsing</button><a class="button primary" href="${jobHref(handle)}">View job ${icon('right')}</a></div>`);
            refreshStatus();
        } catch (error) {
            const target = document.getElementById('restore-error');
            if (target) { target.hidden = false; target.textContent = `${error.message} If the connection was interrupted, check activity before submitting again.`; }
            else toast(error.message);
            button.disabled = false; button.innerHTML = `${icon('restore')}Queue restore`;
        } finally { state.submitting = false; renderInspector(); }
    }

    app.addEventListener('click', event => {
        const target = event.target.closest('button,a');
        if (!target) return;
        if (target.dataset.source !== undefined && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.button === 0) {
            event.preventDefault();
            const url = new URL(location.href); url.searchParams.set('backup',target.dataset.source); history.pushState(null,'',url);
            activate(target.dataset.source); return;
        }
        if (target.dataset.toggle !== undefined) { state.activeId = state.pathId = Number(target.dataset.toggle); toggleDirectory(state.model.byId.get(state.activeId)); return; }
        if (target.dataset.inspect !== undefined) { state.activeId = state.pathId = Number(target.dataset.inspect); renderPath(); inspect(state.model.byId.get(state.activeId)); return; }
        if (target.dataset.remove !== undefined) { state.model.setSelected(state.model.byId.get(Number(target.dataset.remove)),false); refreshSelection(); windowKey = null; renderWindow(false); return; }
        if (target.dataset.archive !== undefined) {
            const index = Number(target.dataset.archive);
            if (!available().includes(index)) { toast('This archive does not contain all selected paths.'); return; }
            state.archive = index; renderInspector(); windowKey = null; renderWindow();
            dialog.querySelectorAll('[data-archive]').forEach(button => button.classList.toggle('active',Number(button.dataset.archive) === index)); return;
        }
        if (target.dataset.filter) { state.foldersOnly = target.dataset.filter === 'folders'; viewport.scrollTop = 0; renderTree(); return; }
        if (target.dataset.sort) { state.ascending = target.dataset.sort === state.sort ? !state.ascending : true; state.sort = target.dataset.sort; viewport.scrollTop = 0; renderTree(); return; }
        if (target.dataset.focusNode) { focusRow(state.rows.findIndex(row => row.node.id === Number(target.dataset.focusNode))); return; }
        switch (target.dataset.action) {
            case 'refresh': refreshStatus(); break;
            case 'reload-source': activate(state.source,true); break;
            case 'tree-top': focusRow(0); break;
            case 'collapse-all': state.model?.collapseAll(); viewport.scrollTop = 0; renderTree(); break;
            case 'density': state.rowHeight = state.rowHeight === 24 ? 28 : 24; viewport.scrollTop = 0; renderTree(); break;
            case 'clear': state.model?.clearSelection(); refreshSelection(); windowKey = null; renderWindow(false); break;
            case 'review': review(); break;
            case 'confirm-restore': submitRestore(); break;
        }
    });

    app.addEventListener('change', event => {
        if (event.target.id === 'select-all' && state.model) state.model.setSelected(state.model.root,event.target.checked);
        else if (event.target.dataset.select !== undefined) state.model.setSelected(state.model.byId.get(Number(event.target.dataset.select)),event.target.checked);
        else if (event.target.id === 'restore-archive') state.archive = Number(event.target.value);
        else return;
        refreshSelection(); windowKey = null; renderWindow();
    });
    search.addEventListener('input', () => { state.query = search.value; state.searchCollapsed.clear(); viewport.scrollTop = 0; renderTree(false); });
    dialog.addEventListener('change', event => { if (event.target.id === 'large-confirmation') dialog.querySelector('[data-action="confirm-restore"]').disabled = !event.target.checked; });
    viewport.addEventListener('scroll', () => { if (!scrollFrame) scrollFrame = requestAnimationFrame(() => { scrollFrame = null; renderWindow(); }); });
    viewport.addEventListener('focusin', event => {
        const node = rowNode(event.target);
        if (node) { state.activeId = state.pathId = node.id; tbody.querySelectorAll('.tree-row').forEach(row => { row.tabIndex = Number(row.dataset.node) === node.id ? 0 : -1; }); renderPath(); }
    });
    viewport.addEventListener('keydown', event => {
        const node = rowNode(event.target);
        if (!node) {
            if (state.rows.length && ['ArrowDown','ArrowUp','Home','End'].includes(event.key)) { event.preventDefault(); focusRow(event.key === 'End' ? state.rows.length - 1 : 0); }
            return;
        }
        const index = state.rows.findIndex(row => row.node === node);
        const page = Math.max(1,Math.floor(viewport.clientHeight / state.rowHeight) - 1);
        if (['ArrowDown','ArrowUp','PageDown','PageUp','Home','End'].includes(event.key)) {
            event.preventDefault();
            focusRow(event.key === 'Home' ? 0 : event.key === 'End' ? state.rows.length - 1 : index + ({ ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page }[event.key]));
        } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            if (node.directory && !isExpanded(node)) toggleDirectory(node,true);
            else if (node.directory && state.rows[index + 1]?.node.parent === node) focusRow(index + 1);
        } else if (event.key === 'ArrowLeft') {
            event.preventDefault();
            if (node.directory && isExpanded(node)) toggleDirectory(node,false);
            else if (node.parent !== state.model.root) focusRow(state.rows.findIndex(row => row.node === node.parent));
        } else if (event.key === ' ' && event.target.type !== 'checkbox') {
            event.preventDefault(); state.model.setSelected(node,state.model.selectionState(node) !== 'checked'); refreshSelection(); windowKey = null; renderWindow();
        } else if (event.key === 'Enter' && event.target.matches('.tree-row')) {
            event.preventDefault(); node.directory ? toggleDirectory(node) : inspect(node);
        }
    });
    document.addEventListener('keydown', event => {
        if (dialog.open) return;
        if (event.key === '/' && !['INPUT','SELECT','TEXTAREA'].includes(document.activeElement.tagName)) { event.preventDefault(); search.focus(); }
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); review(); }
    });
    window.addEventListener('popstate', () => activate(new URLSearchParams(location.search).get('backup') || Object.keys(state.status?.backups || {}).sort()[0]));
    new ResizeObserver(() => { windowKey = null; renderWindow(); }).observe(viewport);

    const refreshStatus = pollStatus(async status => {
        state.status = status; state.statusError = null;
        renderSources(status,state.source);
        const jobs = [...(status.state || [])].reverse();
        const recent = document.getElementById('recent-jobs');
        const signature = JSON.stringify(jobs.slice(0,2));
        if (recent.dataset.signature !== signature) { recent.dataset.signature = signature; recent.innerHTML = jobs.length ? jobs.slice(0,2).map(jobRow).join('') : '<p class="quiet">No restore activity yet.</p>'; }
        if (!state.source) {
            const name = new URLSearchParams(location.search).get('backup') || Object.keys(status.backups || {}).sort((a,b) => a.localeCompare(b))[0];
            if (name) await activate(name);
            else setMessage('No backup sources available','The service has not loaded any enabled backup indexes yet. This view refreshes automatically.');
        }
        if (state.model && !Object.hasOwn(status.backups,state.source)) { state.stale = true; renderTree(); }
        renderPath(); renderInspector();
    }, error => {
        state.statusError = error;
        if (!state.model) setMessage('Service unavailable',error.message,true);
        renderInspector();
    });
}
