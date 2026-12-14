// The application shell: session, top bar and hash routing.
import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiError, errorText, json, onSignedOut, request } from './api.js';
import { atLeast, bestLevel } from './access.js';
import { Notice, SessionContext, useSession, useStore } from './components.js';
import { JobsView } from './jobs.js';
import { OverviewView } from './overview.js';
import { RestoreView } from './restore.js';
import { SignIn } from './signin.js';
import { AccessView } from './access-view.js';
import { RepositoriesView } from './repositories.js';
import { SourcesView, SourceView } from './sources.js';
import { LiveStore } from './store.js';
import { formatRoute, navigate, parseRoute } from './route.js';
import type { Route } from './route.js';
import type { User } from './types.js';

type State = { phase: 'loading' } | { phase: 'failed'; error: string } | { phase: 'signed-out' } | { phase: 'signed-in'; store: LiveStore };

/** What the user may do somewhere: browse some source, operate some source. */
export function rights (user: User): { browse: boolean; operate: boolean } {
    const best = bestLevel (user);
    return { browse: atLeast (best, 'browse'), operate: atLeast (best, 'operate') };
}
/** Where a user starts: the overview for those who run backups, otherwise restore or jobs. */
export function home (user: User): Route {
    const may = rights (user);
    if (may.operate) return { view: 'overview' };
    if (may.browse) return { view: 'restore', path: '', mode: 'all' };
    return { view: 'jobs' };
}
/**
 * `?next=` of pages outside the single-page UI that sent the browser here to sign in: a path of this
 * site other than the UI itself. Parsed as the browser would follow it (`/\host`, `/<tab>/host` leave the site).
 */
export function nextTarget (search: string, origin: string = window.location.origin): string | undefined {
    const next = new URLSearchParams (search).get ('next');
    if (!next) return undefined;
    let url: URL;
    try { url = new URL (next, origin); } catch { return undefined; }
    return url.origin === origin && url.pathname !== '/' ? url.pathname + url.search + url.hash : undefined;
}

export function App ({ host = window.location.hostname }: { host?: string }) {
    const [state, setState] = useState<State> ({ phase: 'loading' });
    const [route, setRoute] = useState (() => parseRoute (window.location.hash));
    const signedIn = (user: User) => {
        const next = nextTarget (window.location.search);
        if (next) { window.location.assign (next); return; }
        const store = new LiveStore (user);
        store.start ();
        setState ({ phase: 'signed-in', store });
    };
    const signedOut = () => {
        setState (current => {
            if (current.phase === 'signed-in') current.store.stop ();
            return { phase: 'signed-out' };
        });
    };
    useEffect (() => {
        json<User> ('/api/session', { unauthorizedIsAnswer: true }).then (signedIn).catch ((error: unknown) => {
            if (error instanceof ApiError && error.status === 401) setState ({ phase: 'signed-out' });
            else setState ({ phase: 'failed', error: errorText (error) });
        });
        const stopListening = onSignedOut (signedOut);
        const onHash = () => { setRoute (parseRoute (window.location.hash)); };
        window.addEventListener ('hashchange', onHash);
        return () => { stopListening (); window.removeEventListener ('hashchange', onHash); };
    }, []);
    useEffect (() => () => { if (state.phase === 'signed-in') state.store.stop (); }, [state]);

    switch (state.phase) {
    case 'loading': return null;
    case 'failed': return <main class="signin"><Notice action={<button type="button" class="btn s" onClick={() => { window.location.reload (); }}>Reload</button>}>{state.error}</Notice></main>;
    case 'signed-out': return <SignIn host={host} onSignedIn={signedIn} />;
    case 'signed-in': {
        const signOut = () => {
            state.store.stop ();
            void request ('/api/session', { method: 'DELETE', body: {}, unauthorizedIsAnswer: true }).catch (() => {});
            setState ({ phase: 'signed-out' });
        };
        return <SignedIn host={host} route={route} store={state.store} signOut={signOut} />;
    }
    }
}

/** The views of a signed-in user; the user is the store's, which follows changes of the own account. */
function SignedIn ({ host, route, store, signOut }: { host: string; route: Route; store: LiveStore; signOut: () => void }) {
    const [user, setUser] = useState (store.user);
    useEffect (() => store.subscribe (() => { setUser (store.user); }), [store]);
    return (
        <SessionContext.Provider value={{ user, store, signOut }}>
            <TopBar host={host} route={route} />
            <main><View route={route} /></main>
        </SessionContext.Provider>
    );
}

function View ({ route }: { route: Route }) {
    const { user } = useSession ();
    useEffect (() => { if (route.view === 'home') navigate (home (user), true); }, [route, user]);
    switch (route.view) {
    case 'overview': return <OverviewView />;
    case 'restore': return <RestoreView route={route} />;
    case 'jobs': return <JobsView route={route} />;
    case 'sources': return user.admin ? <SourcesView /> : <AdminOnly />;
    case 'source': return user.admin ? <SourceView key={route.id} id={route.id} /> : <AdminOnly />;
    case 'repositories': return user.admin ? <RepositoriesView /> : <AdminOnly />;
    case 'access': return user.admin ? <AccessView /> : <AdminOnly />;
    case 'home': return null;
    }
}

function AdminOnly () {
    return <div class="page"><Notice tone="info">Only administrators can change the configuration.</Notice></div>;
}

function TopBar ({ host, route }: { host: string; route: Route }) {
    const { user } = useSession ();
    const store = useStore ();
    const may = rights (user);
    const activity = store.activity ();
    const items: { label: string; href: string; current: boolean }[] = [];
    if (may.browse) items.push ({ label: 'Overview', href: formatRoute ({ view: 'overview' }), current: route.view === 'overview' });
    if (may.browse) items.push ({ label: 'Restore', href: formatRoute ({ view: 'restore', path: '', mode: 'all' }), current: route.view === 'restore' });
    if (user.admin) items.push ({ label: 'Sources', href: formatRoute ({ view: 'sources' }), current: route.view === 'sources' || route.view === 'source' });
    if (user.admin) items.push ({ label: 'Repositories', href: formatRoute ({ view: 'repositories' }), current: route.view === 'repositories' });
    items.push ({ label: 'Jobs', href: formatRoute ({ view: 'jobs' }), current: route.view === 'jobs' });
    if (user.admin) items.push ({ label: 'Access', href: formatRoute ({ view: 'access' }), current: route.view === 'access' });
    return (
        <header class="bar">
            <a class="brand" href="#/"><img src="borg.png" alt="" />{host}</a>
            <nav aria-label="Sections">
                {items.map (item => <a key={item.label} href={item.href} aria-current={item.current ? 'page' : undefined}>{item.label}</a>)}
            </nav>
            <div class="right">
                {activity.running > 0 ? <a class="live" href={formatRoute ({ view: 'jobs' })}><i />{activity.running} running</a>
                    : activity.queued > 0 ? <a class="live queued" href={formatRoute ({ view: 'jobs' })}><i />{activity.queued} queued</a> : null}
                <UserMenu />
            </div>
        </header>
    );
}

function UserMenu () {
    const { user, signOut } = useSession ();
    const [open, setOpen] = useState (false);
    const root = useRef<HTMLDivElement> (null);
    useEffect (() => {
        if (!open) return undefined;
        const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen (false); };
        const onClick = (event: MouseEvent) => { if (!root.current?.contains (event.target as Node)) setOpen (false); };
        document.addEventListener ('keydown', onKey);
        document.addEventListener ('click', onClick);
        return () => { document.removeEventListener ('keydown', onKey); document.removeEventListener ('click', onClick); };
    }, [open]);
    return (
        <div class="user" ref={root}>
            <button type="button" aria-expanded={open} aria-haspopup="true" onClick={() => { setOpen (!open); }}>
                <b aria-hidden="true">{user.id.slice (0, 1).toUpperCase ()}</b>{user.id}
            </button>
            {open && (
                <div class="menu">
                    <p>{user.admin ? 'Administrator' : 'Signed in'}</p>
                    <button type="button" class="btn" onClick={signOut}>Sign out</button>
                </div>
            )}
        </div>
    );
}
