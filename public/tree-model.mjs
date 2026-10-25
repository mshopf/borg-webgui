// The API stores directory names with a leading slash and uses signed archive
// indices: a negative index marks a changed version, not a missing archive.
export function archiveIndices(values = []) {
    return new Set((Array.isArray(values) ? values : []).map(Math.abs).filter(index => index > 0));
}

export function intersectArchives(nodes) {
    if (!nodes.length) return [];
    let result = archiveIndices(nodes[0].data.a);
    for (const node of nodes.slice(1)) {
        const available = archiveIndices(node.data.a);
        result = new Set([...result].filter(index => available.has(index)));
    }
    return [...result].sort((a, b) => b - a);
}

export function archiveDate(name) {
    const match = /^(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(name || '');
    if (!match) return null;
    const date = new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`);
    return Number.isNaN(date.getTime()) ? null : date;
}

// Retain the established convention: backups before 06:00 represent the
// preceding working day. The actual capture timestamp is always shown too.
export function workingDate(name) {
    const date = archiveDate(name);
    return date ? new Date(date.getTime() - 6 * 60 * 60 * 1000) : null;
}

export function encodePath(path) {
    return path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

export class BackupTree {
    constructor(data, archives) {
        this.archives = archives;
        this.nodes = new Map();
        this.byId = new Map();
        this.selection = new Set();
        this.partial = new Set();
        this.nextId = 0;
        this.revision = 0;
        this.root = this.create('', data, null);
        this.root.open = true;
    }

    create(key, data, parent) {
        const directory = Object.hasOwn(data, 'c');
        const name = directory && key.startsWith('/') ? key.slice(1) : key;
        const node = {
            id: this.nextId++, name, data, directory, parent,
            path: parent ? parent.path + name + (directory ? '/' : '') : '',
            children: directory ? null : undefined, open: false, loading: false,
        };
        this.nodes.set(node.path, node);
        this.byId.set(node.id, node);
        if (directory && data.c !== null) this.attach(node, data.c || {});
        return node;
    }

    attach(node, children) {
        node.children = Object.entries(children).map(([key, data]) => this.create(key, data, node));
        // Keep one normalized representation of large directories in memory.
        node.data = { ...node.data, c: null };
        node.sorted = null;
        this.revision++;
    }

    async load(node, loader) {
        if (!node.directory || node.children !== null) return;
        if (node.pending) return node.pending;
        node.loading = true;
        node.error = null;
        node.pending = (async () => {
            try {
                const data = await loader(node.path);
                if (!data || !data.c || typeof data.c !== 'object') throw Error('Directory data is unavailable.');
                this.attach(node, data.c);
            } catch (error) {
                node.error = error.message;
                throw error;
            } finally {
                node.loading = false;
                node.pending = null;
            }
        })();
        return node.pending;
    }

    setOpen(node, open) {
        node.open = open;
        this.revision++;
    }

    collapseAll() {
        for (const node of this.nodes.values()) if (node !== this.root) node.open = false;
        this.revision++;
    }

    selectedAncestor(node) {
        for (let parent = node; parent; parent = parent.parent) {
            if (this.selection.has(parent)) return parent;
        }
        return null;
    }

    selectionState(node) {
        if (node === this.root && node.children?.length && this.selection.size === node.children.length && node.children.every(child => this.selection.has(child))) return 'checked';
        return this.selectedAncestor(node) ? 'checked' : this.partial.has(node) ? 'mixed' : 'none';
    }

    isWithin(node, ancestor) {
        for (let parent = node; parent; parent = parent.parent) if (parent === ancestor) return true;
        return false;
    }

    setSelected(node, selected) {
        if (node === this.root) {
            this.selection.clear();
            if (selected) for (const child of node.children || []) this.selection.add(child);
        } else {
            const ancestor = this.selectedAncestor(node);
            if (ancestor) {
                this.selection.delete(ancestor);
                // Exclude one descendant without fetching the rest of a selected
                // subtree. Every parent on a visible node's path is already loaded.
                let branch = node;
                while (branch !== ancestor) {
                    for (const sibling of branch.parent.children) if (sibling !== branch) this.selection.add(sibling);
                    branch = branch.parent;
                }
            }
            for (const entry of this.selection) if (this.isWithin(entry, node)) this.selection.delete(entry);
            if (selected) this.selection.add(node);
            // Selecting all children means restore this directory as it existed
            // in the chosen archive, including paths not currently loaded.
            for (let parent = node.parent; parent && parent !== this.root; parent = parent.parent) {
                if (!parent.children?.length || !parent.children.every(child => this.selectedAncestor(child))) break;
                for (const child of parent.children) this.selection.delete(child);
                this.selection.add(parent);
            }
        }
        this.rebuildPartial();
    }

    rebuildPartial() {
        this.partial.clear();
        for (const node of this.selection) {
            for (let parent = node.parent; parent; parent = parent.parent) this.partial.add(parent);
        }
    }

    clearSelection() {
        this.selection.clear();
        this.partial.clear();
    }

    summary() {
        const nodes = [...this.selection];
        return {
            nodes, paths: nodes.map(node => node.path).sort(),
            count: nodes.reduce((sum, node) => sum + (node.directory ? (node.data.C || 0) + 1 : 1), 0),
            size: nodes.reduce((sum, node) => sum + (node.data.S ?? node.data.s ?? 0), 0),
            archives: intersectArchives(nodes).filter(index => this.archives[index]),
        };
    }

    children(node, sort = 'name', ascending = true) {
        if (!node.children) return [];
        const key = sort + ascending;
        node.sorted ||= new Map();
        if (!node.sorted.has(key)) {
            node.sorted.set(key, [...node.children].sort((a, b) => {
                if (a.directory !== b.directory) return a.directory ? -1 : 1;
                const order = sort === 'size' ? (a.data.S ?? a.data.s ?? 0) - (b.data.S ?? b.data.s ?? 0)
                    : sort === 'modified' ? (a.data.t ?? 0) - (b.data.t ?? 0) : a.name.localeCompare(b.name);
                return (ascending ? 1 : -1) * (order || a.name.localeCompare(b.name));
            }));
        }
        return node.sorted.get(key);
    }

    visibleRows({ query = '', foldersOnly = false, sort = 'name', ascending = true, searchCollapsed = new Set() } = {}) {
        const key = JSON.stringify([this.revision, query, foldersOnly, sort, ascending, [...searchCollapsed]]);
        if (this.rowsCache?.key === key) return this.rowsCache.rows;
        const needle = query.trim().toLocaleLowerCase();
        let matches;
        if (needle) {
            matches = new Set();
            for (const node of this.nodes.values()) {
                if (node !== this.root && (!foldersOnly || node.directory) && node.path.toLocaleLowerCase().includes(needle)) {
                    for (let parent = node; parent && parent !== this.root; parent = parent.parent) matches.add(parent);
                }
            }
        }
        const rows = [];
        const stack = [];
        const push = (parent, depth) => {
            const children = this.children(parent, sort, ascending).filter(node => (!foldersOnly || node.directory) && (!matches || matches.has(node)));
            for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], depth, position: i + 1, siblings: children.length });
        };
        push(this.root, 0);
        while (stack.length) {
            const row = stack.pop();
            rows.push(row);
            if (row.node.directory && (matches ? !searchCollapsed.has(row.node.path) : row.node.open)) push(row.node, row.depth + 1);
        }
        this.rowsCache = { key, rows };
        return rows;
    }
}

// Browsers cap scrollable element heights. Compress the scroll track, rather
// than row heights, so even multi-million-row directories can reach their end.
export function virtualWindow(count, scrollTop, viewport, height = 24, buffer = 8) {
    const total = count * height;
    const physical = Math.min(total, 8_000_000);
    const travel = Math.max(0, physical - viewport);
    const offset = Math.min(travel, Math.max(0, scrollTop));
    const logical = travel ? offset / travel * Math.max(0, total - viewport) : 0;
    const length = Math.ceil(viewport / height) + buffer * 2;
    const start = Math.min(Math.max(0, count - length), Math.max(0, Math.floor(logical / height) - buffer));
    const end = Math.min(count, start + length);
    const before = Math.max(0, Math.min(physical - (end - start) * height, offset - (logical - start * height)));
    return { start, end, before, after: Math.max(0, physical - before - (end - start) * height) };
}

export function scrollForRow(index, count, viewport, height = 24) {
    const total = count * height;
    const physical = Math.min(total, 8_000_000);
    return Math.max(0, Math.min(index * height, total - viewport)) / Math.max(1, total - viewport) * Math.max(0, physical - viewport);
}
