// Editing one object of the configuration: a draft against the revision it was read at, save and
// delete with that revision, and "changed by someone else" when the stored object moves on.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { ApiError, errorText, json } from './api.js';
import { changedFields } from './config-model.js';
import { useStore } from './components.js';
import type { AdminConfig } from './config-model.js';

export type Collection = 'repositories' | 'credentials' | 'users';
const singular: Record<Collection, string> = { repositories: 'repository', credentials: 'credential', users: 'user' };
export const CONFLICT = 'Changed by someone else. Reload to see the saved version; your changes here are kept until then.';

export interface Editing<T> {
    /** The stored object the draft started from; undefined for a new one. */
    base?: T;
    draft: T;
    /** Fields that differ from the stored object. */
    changed: number;
    stale: boolean;
    busy: boolean;
    error?: string;
    update: (change: (draft: T) => T) => void;
    /** Saves the draft (`payload` turns it into what the API takes); returns the stored object. Not while stale. */
    save: () => Promise<T | undefined>;
    remove: () => Promise<boolean>;
    /** Drops the draft for the object as the server stores it now; keeps it when that cannot be read. */
    reload: () => Promise<void>;
}

export function useEditing<K extends Collection> (collection: K, config: AdminConfig, saved: AdminConfig[K][number] | undefined, fresh: () => AdminConfig[K][number],
    payload: (draft: AdminConfig[K][number]) => unknown = draft => draft): Editing<AdminConfig[K][number]> {
    type T = AdminConfig[K][number];
    const store = useStore ();
    const [base, setBase] = useState<T | undefined> (saved);
    const [draft, setDraft] = useState<T> (() => structuredClone (saved ?? fresh ()));
    const [stale, setStale] = useState (false);
    const [busy, setBusy] = useState (false);
    const [error, setError] = useState<string> ();
    const changed = useMemo (() => changedFields (base ?? fresh (), draft), [base, draft]);
    const find = (id: string): T | undefined => (config[collection] as T[]).find (item => item.id === id);

    // Someone else saved this object: follow silently while nothing is edited here.
    useEffect (() => {
        if (!base) return;
        const current = find (base.id);
        if (current?.revision === base.revision) return;
        if (current && changedFields (base, draft) === 0) { setBase (current); setDraft (structuredClone (current)); }
        else setStale (true);
    }, [config]);

    const url = (id: string) => '/api/admin/' + collection + '/' + encodeURIComponent (id);
    return {
        base, draft, changed, stale, busy, error,
        update: change => { setDraft (current => change (current)); },
        save: async () => {
            // The revision read is outdated: saving would only be refused.
            if (stale) return undefined;
            setBusy (true);
            setError (undefined);
            try {
                const answer = await json<Record<string, unknown>> (url (draft.id), { method: 'PUT', body: { revision: base?.revision ?? null, [singular[collection]]: payload (draft) } });
                const stored = answer[singular[collection]] as T;
                setBase (stored);
                setDraft (structuredClone (stored));
                setStale (false);
                store.saved (collection, stored);
                return stored;
            } catch (reason) {
                if (reason instanceof ApiError && reason.status === 409 && base) setStale (true);
                setError ('Not saved: ' + errorText (reason));
                return undefined;
            } finally { setBusy (false); }
        },
        remove: async () => {
            if (!base || stale) return false;
            setBusy (true);
            setError (undefined);
            try {
                await json (url (base.id), { method: 'DELETE', body: { revision: base.revision } });
                store.saved (collection, base, true);
                return true;
            } catch (reason) {
                setError ('Not deleted: ' + errorText (reason));
                return false;
            } finally { setBusy (false); }
        },
        reload: async () => {
            setBusy (true);
            try {
                await store.refreshConfig (stored => {
                    const current = base && (stored[collection] as T[]).find (item => item.id === base.id);
                    if (current) { setBase (current); setDraft (structuredClone (current)); }
                    setStale (false);
                    setError (undefined);
                });
            } catch (reason) {
                setError ('Not reloaded: ' + errorText (reason));
            } finally { setBusy (false); }
        }
    };
}
