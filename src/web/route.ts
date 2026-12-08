// Hash routes: #/overview, #/restore/DESTINATION?path=&archive=&mode=one, #/sources, #/sources/ID (or new),
// #/repositories, #/jobs?filter=, #/jobs/ID, #/access.
import type { JobFilter } from './jobs-model.js';

export type RestoreMode = 'all' | 'one';
export type Route =
    | { view: 'overview' }
    | { view: 'restore'; destination?: string; path: string; archive?: string; mode: RestoreMode }
    | { view: 'jobs'; id?: string; filter?: JobFilter }
    | { view: 'sources' }
    | { view: 'source'; id: string }
    | { view: 'repositories' }
    | { view: 'access' }
    | { view: 'home' };

/** Directory paths in routes end with "/"; the tree root is "". */
function directory (path: string): string {
    const parts = path.split ('/').filter (part => part !== '' && part !== '.' && part !== '..');
    return parts.length ? parts.join ('/') + '/' : '';
}
export function parseRoute (hash: string): Route {
    const [location = '', search = ''] = hash.replace (/^#/, '').split ('?', 2);
    const parts = location.split ('/').filter (part => part !== '').map (part => {
        try { return decodeURIComponent (part); } catch { return part; }
    });
    const query = new URLSearchParams (search);
    switch (parts[0]) {
    case 'overview': return { view: 'overview' };
    case 'sources': return parts[1] === undefined ? { view: 'sources' } : { view: 'source', id: parts[1] };
    case 'repositories': return { view: 'repositories' };
    case 'access': return { view: 'access' };
    case 'restore': return { view: 'restore', destination: parts[1], path: directory (query.get ('path') ?? ''),
        archive: query.get ('archive') ?? undefined, mode: query.get ('mode') === 'one' ? 'one' : 'all' };
    case 'jobs': {
        const filter = query.get ('filter');
        return { view: 'jobs', id: parts[1], filter: filter === 'backups' || filter === 'restores' || filter === 'maintenance' ? filter : undefined };
    }
    default: return { view: 'home' };
    }
}
export function formatRoute (route: Route): string {
    switch (route.view) {
    case 'overview': return '#/overview';
    case 'sources': return '#/sources';
    case 'source': return '#/sources/' + encodeURIComponent (route.id);
    case 'repositories': return '#/repositories';
    case 'access': return '#/access';
    case 'jobs': return '#/jobs' + (route.id ? '/' + encodeURIComponent (route.id) : '') + (route.filter ? '?filter=' + route.filter : '');
    case 'home': return '#/';
    case 'restore': {
        const query = new URLSearchParams ();
        if (route.path) query.set ('path', route.path);
        if (route.archive) query.set ('archive', route.archive);
        if (route.mode === 'one') query.set ('mode', 'one');
        const search = query.toString ();
        return '#/restore' + (route.destination ? '/' + encodeURIComponent (route.destination) : '') + (search ? '?' + search : '');
    }
    }
}
/** Changes the address: a new history entry, or (`replace`) the current one for changes like the pinned backup. */
export function navigate (route: Route, replace = false): void {
    const hash = formatRoute (route);
    if (window.location.hash === hash) return;
    if (replace) {
        window.history.replaceState (window.history.state, '', hash);
        window.dispatchEvent (new window.HashChangeEvent ('hashchange'));
    } else window.location.hash = hash;
}
