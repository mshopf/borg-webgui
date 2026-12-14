// Small building blocks shared by the views.
import { createContext } from 'preact';
import { useContext, useEffect, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { AdminConfig } from './config-model.js';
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
/** The configuration for the administration views, loaded when a view first needs it. */
export function useConfig (): { config?: AdminConfig; error?: string } {
    const store = useStore ();
    useEffect (() => { if (!store.config) void store.loadConfig (); }, [store]);
    return { config: store.config, error: store.config ? undefined : store.configError };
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

/** A labelled form field; `hint` goes below the control. */
export function Field ({ label, hint, children, wide }: { label: string; hint?: ComponentChildren; children: ComponentChildren; wide?: boolean }) {
    return (
        <label class={wide ? 'f wide' : 'f'}>
            <span>{label}</span>
            {children}
            {hint && <small class="hint">{hint}</small>}
        </label>
    );
}

/** One value per line; the text stays as typed while it means the same lines. */
export function LinesInput ({ value, onChange, label, rows = 3, placeholder }: { value: readonly string[]; onChange: (lines: string[]) => void; label?: string; rows?: number; placeholder?: string }) {
    const [text, setText] = useState (value.join ('\n'));
    const parsed = (input: string) => input.split ('\n').map (line => line.trim ()).filter (line => line !== '');
    useEffect (() => {
        if (parsed (text).join ('\n') !== value.join ('\n')) setText (value.join ('\n'));
    }, [value]);
    return (
        <textarea class="input area" rows={Math.max (rows, Math.min (12, value.length + 1))} aria-label={label} placeholder={placeholder} spellcheck={false} value={text}
            onInput={event => { const input = event.currentTarget.value; setText (input); onChange (parsed (input)); }} />
    );
}

/** A whole number; while the text is empty or invalid, the last valid value stays and the text as typed. */
export function NumberInput ({ value, onChange, min, max, label, width = 56 }: { value: number; onChange: (value: number) => void; min: number; max: number; label: string; width?: number }) {
    const [text, setText] = useState (String (value));
    const valid = (input: string) => input.trim () !== '' && Number.isInteger (Number (input)) && Number (input) >= min && Number (input) <= max;
    useEffect (() => { if (!valid (text) || Number (text) !== value) setText (String (value)); }, [value]);
    return (
        <input class="input int" type="number" inputMode="numeric" min={min} max={max} step={1} aria-label={label} style={{ width: String (width) + 'px' }} value={text}
            onInput={event => {
                const input = event.currentTarget.value;
                setText (input);
                if (valid (input)) onChange (Number (input));
            }} />
    );
}

/**
 * Words separated by spaces (command-line arguments), or by commas and spaces (`commas`, e.g. addresses);
 * the text stays as typed while it means the same words.
 */
export function WordsInput ({ value, onChange, label, commas, placeholder }: { value: readonly string[]; onChange: (words: string[]) => void; label?: string; commas?: boolean; placeholder?: string }) {
    const separator = commas ? ', ' : ' ';
    const [text, setText] = useState (value.join (separator));
    const parsed = (input: string) => input.split (commas ? /[\s,;]+/ : /\s+/).filter (Boolean);
    useEffect (() => { if (parsed (text).join (' ') !== value.join (' ')) setText (value.join (separator)); }, [value]);
    return <input class="input mono" aria-label={label} placeholder={placeholder} spellcheck={false} value={text}
        onInput={event => { const input = event.currentTarget.value; setText (input); onChange (parsed (input)); }} />;
}

/** Several controls under one label. */
export function Group ({ label, hint, children }: { label: string; hint?: ComponentChildren; children: ComponentChildren }) {
    return (
        <div class="f" role="group" aria-label={label}>
            <span aria-hidden="true">{label}</span>
            {children}
            {hint && <small class="hint">{hint}</small>}
        </div>
    );
}
