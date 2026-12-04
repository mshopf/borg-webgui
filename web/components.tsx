// Small building blocks shared by the views.
import { createContext } from 'preact';
import { useContext, useEffect, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { LiveStore } from './store.js';
import type { Tone } from './jobs-model.js';
import type { User } from './types.js';

export interface Session {
    user: User;
    store: LiveStore;
    signOut: () => void;
}
export const SessionContext = createContext<Session | undefined> (undefined);
export function useSession (): Session {
    const session = useContext (SessionContext);
    if (!session) throw Error ('No session');
    return session;
}
/** Re-renders the component whenever the store changes. */
export function useStore (): LiveStore {
    const { store } = useSession ();
    const [, setVersion] = useState (store.version);
    useEffect (() => store.subscribe (() => { setVersion (store.version); }), [store]);
    return store;
}
/** The current time, refreshed every `ms` milliseconds (running durations). */
export function useNow (ms = 15000): number {
    const [now, setNow] = useState (Date.now ());
    useEffect (() => {
        const timer = window.setInterval (() => { setNow (Date.now ()); }, ms);
        return () => { window.clearInterval (timer); };
    }, [ms]);
    return now;
}

export function StatusLabel ({ tone, children, title }: { tone: Tone; children: ComponentChildren; title?: string }) {
    return <span class={'st ' + tone} title={title}>{children}</span>;
}

export interface SegOption<T extends string> { value: T; label: string }
/** A segmented control: one of a few options, each a toggle button. */
export function Seg<T extends string> ({ options, value, onChange, label, small }: { options: readonly SegOption<T>[]; value: T; onChange: (value: T) => void; label: string; small?: boolean }) {
    return (
        <span class={small ? 'seg s' : 'seg'} role="group" aria-label={label}>
            {options.map (option => (
                <button key={option.value} type="button" aria-pressed={option.value === value} onClick={() => { onChange (option.value); }}>{option.label}</button>
            ))}
        </span>
    );
}

export function Toggle ({ checked, onChange, children }: { checked: boolean; onChange: (checked: boolean) => void; children: ComponentChildren }) {
    return (
        <button type="button" class="toggle" role="switch" aria-checked={checked} onClick={() => { onChange (!checked); }}>
            <i aria-hidden="true" />{children}
        </button>
    );
}

export function Check ({ checked, onChange, disabled, children }: { checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean; children: ComponentChildren }) {
    return (
        <label class="check">
            <input type="checkbox" checked={checked} disabled={disabled} onChange={event => { onChange (event.currentTarget.checked); }} />
            {children}
        </label>
    );
}

export function Notice ({ tone = 'fail', children, action }: { tone?: 'fail' | 'warn' | 'info'; children: ComponentChildren; action?: ComponentChildren }) {
    return <div class={tone === 'fail' ? 'notice' : 'notice ' + tone} role={tone === 'fail' ? 'alert' : 'status'}>{children}{action}</div>;
}

export function Empty ({ children }: { children: ComponentChildren }) {
    return <div class="empty">{children}</div>;
}

/** One cell per day; `kind` is o (succeeded), w (warnings), f (failed), m (missed), r (running) or n (no run). */
export function RunStrip ({ days, label }: { days: readonly { kind: string; title: string }[]; label: string }) {
    return (
        <span class="strip" role="img" aria-label={label}>
            {days.map ((cell, index) => <i key={index} class={cell.kind} title={cell.title || undefined} />)}
        </span>
    );
}
