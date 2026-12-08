// Notifications (email, webhook, stale hours, warnings) and the Prometheus endpoint: one settings object,
// saved with the revision it was read at; tokens are write-only like passphrases.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { ApiError, errorText, json } from './api.js';
import { changedFields } from './config-model.js';
import { CONFLICT } from './editing.js';
import { Check, Notice, StatusLabel, Toggle, useStore, WordsInput } from './components.js';
import type { AdminConfig, Settings } from './config-model.js';

interface TestResult { channel: 'email' | 'webhook'; ok: boolean; error?: string }
const CHANNELS: Record<TestResult['channel'], string> = { email: 'Email', webhook: 'Webhook' };

/** Only what the API takes: tokens only when typed, their removal only when asked for. */
export function settingsPayload (draft: Settings): unknown {
    const { email, webhook, staleHours, warnings, webhookToken, clearWebhookToken } = draft.notifications;
    const { enabled, token, clearToken } = draft.metrics;
    return { notifications: { email, webhook, staleHours, warnings, ...webhookToken ? { webhookToken } : {}, ...clearWebhookToken ? { clearWebhookToken } : {} },
        metrics: { enabled, ...token ? { token } : {}, ...clearToken ? { clearToken } : {} } };
}

/** A whole number or nothing (empty text); invalid text keeps the last valid value. */
function OptionalNumber ({ value, onChange, min, max, label, placeholder }: { value: number | null; onChange: (value: number | null) => void; min: number; max: number; label: string; placeholder: string }) {
    const parse = (input: string): number | null | undefined => {
        if (input.trim () === '') return null;
        const number = Number (input);
        return Number.isInteger (number) && number >= min && number <= max ? number : undefined;
    };
    const [text, setText] = useState (value === null ? '' : String (value));
    useEffect (() => { if (parse (text) !== value) setText (value === null ? '' : String (value)); }, [value]);
    return (
        <input class="input int" type="number" inputMode="numeric" min={min} max={max} step={1} aria-label={label} placeholder={placeholder} style={{ width: '72px' }} value={text}
            onInput={event => {
                const input = event.currentTarget.value;
                setText (input);
                const parsed = parse (input);
                if (parsed !== undefined) onChange (parsed);
            }} />
    );
}

/** A write-only token: empty keeps the stored one, which can be removed. */
function Token ({ label, value, stored, clear, onValue, onClear }: {
    label: string; value?: string; stored: boolean; clear: boolean; onValue: (value: string) => void; onClear: (clear: boolean) => void;
}) {
    return (
        <>
            <input class="input" type="password" aria-label={label} autoComplete="new-password" disabled={clear} value={value ?? ''} placeholder={stored ? 'Unchanged' : 'None'}
                onInput={event => { onValue (event.currentTarget.value); }} />
            {stored && <Check checked={clear} onChange={onClear}>Remove token</Check>}
        </>
    );
}

export function NotificationsPanel ({ config }: { config: AdminConfig }) {
    const store = useStore ();
    const [base, setBase] = useState (config.settings);
    const [draft, setDraft] = useState (() => structuredClone (config.settings));
    const [stale, setStale] = useState (false);
    const [busy, setBusy] = useState (false);
    const [savedNow, setSavedNow] = useState (false);
    const [error, setError] = useState<string> ();
    const [testing, setTesting] = useState (false);
    const [results, setResults] = useState<TestResult[]> ();
    const changed = useMemo (() => changedFields (base, draft), [base, draft]);

    // Someone else saved the settings: follow silently while nothing is edited here.
    useEffect (() => {
        const current = config.settings;
        if (current.revision === base.revision) return;
        if (changedFields (base, draft) === 0) { setBase (current); setDraft (structuredClone (current)); }
        else setStale (true);
    }, [config]);

    const edit = (change: (settings: Settings) => Settings) => { setDraft (change); setSavedNow (false); };
    const notifications = (change: Partial<Settings['notifications']>) => { edit (item => ({ ...item, notifications: { ...item.notifications, ...change } })); };
    const metrics = (change: Partial<Settings['metrics']>) => { edit (item => ({ ...item, metrics: { ...item.metrics, ...change } })); };
    // A typed token replaces the stored one; removing it drops what was typed.
    const webhookToken = (value: string, clear: boolean) => {
        edit (item => {
            const next: Settings['notifications'] = { ...item.notifications };
            delete next.webhookToken;
            delete next.clearWebhookToken;
            if (clear) next.clearWebhookToken = true; else if (value) next.webhookToken = value;
            return { ...item, notifications: next };
        });
    };
    const metricsToken = (value: string, clear: boolean) => {
        edit (item => {
            const next: Settings['metrics'] = { ...item.metrics };
            delete next.token;
            delete next.clearToken;
            if (clear) next.clearToken = true; else if (value) next.token = value;
            return { ...item, metrics: next };
        });
    };
    const reset = (settings: Settings) => { setBase (settings); setDraft (structuredClone (settings)); setStale (false); setError (undefined); };
    // The settings as the server stores them now: the cached configuration may lag behind a refused save.
    const reload = async () => {
        setBusy (true);
        try { await store.refreshConfig (stored => { reset (stored.settings); }); }
        catch (reason) { setError ('Not reloaded: ' + errorText (reason)); }
        finally { setBusy (false); }
    };
    const save = async () => {
        if (stale) return;
        setBusy (true);
        setError (undefined);
        try {
            const answer = await json<{ settings: Settings }> ('/api/admin/settings', { method: 'PUT', body: { revision: base.revision, settings: settingsPayload (draft) } });
            reset (answer.settings);
            setSavedNow (true);
            store.savedSettings (answer.settings);
        } catch (reason) {
            if (reason instanceof ApiError && reason.status === 409) setStale (true);
            setError ('Not saved: ' + errorText (reason));
        } finally { setBusy (false); }
    };
    const test = async () => {
        setTesting (true);
        setError (undefined);
        setResults (undefined);
        try { setResults ((await json<{ results: TestResult[] }> ('/api/admin/notifications/test', { method: 'POST', body: {} })).results); }
        catch (reason) { setError ('Not sent: ' + errorText (reason)); }
        finally { setTesting (false); }
    };
    const { notifications: shown } = draft;
    const hasToken = base.notifications.hasWebhookToken === true, hasMetricsToken = base.metrics.hasToken === true;
    return (
        <section class="panel">
            <h2 class="ph">Notifications</h2>
            <div class="edg settings">
                {stale && <><span /><Notice tone="warn" action={<button type="button" class="btn s" disabled={busy} onClick={() => { void reload (); }}>Reload</button>}>{CONFLICT}</Notice></>}
                {error && <><span /><Notice>{error}</Notice></>}
                <span>Email to</span>
                <div class="line">
                    <WordsInput commas label="Email recipients" placeholder="backup-admins@example.org" value={shown.email} onChange={email => { notifications ({ email }); }} />
                    <span class="hint">Sent with the server's sendmail</span>
                </div>
                <span>Webhook</span>
                <div class="line">
                    <input class="input mono" aria-label="Webhook URL" placeholder="https://hooks.example.org/backup" spellcheck={false} value={shown.webhook ?? ''}
                        onInput={event => { const webhook = event.currentTarget.value.trim (); notifications ({ webhook: webhook || null }); }} />
                    <span class="hint">Receives each message as JSON</span>
                </div>
                {(shown.webhook !== null || hasToken) && <>
                    <span>Webhook token</span>
                    <div class="line">
                        <Token label="Webhook token" value={shown.webhookToken} stored={hasToken} clear={shown.clearWebhookToken === true}
                            onValue={value => { webhookToken (value, false); }} onClear={clear => { webhookToken ('', clear); }} />
                        <span class="hint">Sent as a bearer token</span>
                    </div>
                </>}
                <span>Stale after</span>
                <div class="line">
                    <span class="num"><OptionalNumber label="Stale after so many hours" placeholder="36" min={1} max={8760} value={shown.staleHours} onChange={staleHours => { notifications ({ staleHours }); }} />
                        hours without a successful backup</span>
                    <span class="hint">Empty: stale_hours of server.json</span>
                </div>
                <span />
                <div class="line"><Check checked={shown.warnings} onChange={warnings => { notifications ({ warnings }); }}>Also notify about runs that finished with warnings</Check></div>
                <span>Metrics</span>
                <div class="line"><Toggle checked={draft.metrics.enabled} onChange={enabled => { metrics ({ enabled }); }}>Serve Prometheus metrics at <span class="mono">/metrics</span></Toggle></div>
                {draft.metrics.enabled && <>
                    <span>Metrics token</span>
                    <div class="line">
                        <Token label="Metrics token" value={draft.metrics.token} stored={hasMetricsToken} clear={draft.metrics.clearToken === true}
                            onValue={value => { metricsToken (value, false); }} onClear={clear => { metricsToken ('', clear); }} />
                        <span class="hint">For Prometheus; users who may operate can sign in instead</span>
                    </div>
                </>}
                <span />
                <div class="line">
                    <button type="button" class="btn s primary" disabled={busy || changed === 0 || stale} onClick={() => { void save (); }}>Save settings</button>
                    {changed > 0 && <button type="button" class="btn s" onClick={() => { reset (config.settings); }}>Discard</button>}
                    <button type="button" class="btn s" disabled={testing || changed > 0} title={changed > 0 ? 'Save the settings first' : undefined} onClick={() => { void test (); }}>
                        {testing ? 'Sending…' : 'Send test notification'}
                    </button>
                    <span class="hint" aria-live="polite">{savedNow && changed === 0 ? 'Saved' : ''}</span>
                    {results?.map (result => (
                        <span key={result.channel} class="line">
                            <StatusLabel tone={result.ok ? 'ok' : 'fail'}>{CHANNELS[result.channel]} {result.ok ? 'sent' : 'failed'}</StatusLabel>
                            {result.error && <span class="hint">{result.error}</span>}
                        </span>
                    ))}
                </div>
            </div>
        </section>
    );
}
