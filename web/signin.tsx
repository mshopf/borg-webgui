// The sign-in view, shown whenever the server has no session for this browser.
import { useRef, useState } from 'preact/hooks';
import { ApiError, errorText, json } from './api.js';
import type { User } from './types.js';

/** "Too many failed attempts. Try again in 15 minutes." */
export function lockoutMessage (seconds: number): string {
    return 'Too many failed attempts. Try again in ' + (seconds >= 120 ? String (Math.ceil (seconds / 60)) + ' minutes.' : String (seconds) + ' seconds.');
}

export function SignIn ({ host, onSignedIn }: { host: string; onSignedIn: (user: User) => void }) {
    const [error, setError] = useState<string> ();
    const [busy, setBusy] = useState (false);
    const password = useRef<HTMLInputElement> (null);
    const submit = async (event: SubmitEvent) => {
        event.preventDefault ();
        const form = event.currentTarget as HTMLFormElement;
        const field = (name: string) => { const input = form.elements.namedItem (name); return input instanceof window.HTMLInputElement ? input.value : ''; };
        setBusy (true);
        setError (undefined);
        try {
            const user = await json<User> ('/api/session', { method: 'POST', body: { user: field ('user'), password: field ('password') }, unauthorizedIsAnswer: true });
            onSignedIn (user);
        } catch (reason) {
            setError (reason instanceof ApiError && reason.status === 429 && reason.retryAfter ? lockoutMessage (reason.retryAfter) : errorText (reason));
            if (password.current) { password.current.value = ''; password.current.focus (); }
        } finally { setBusy (false); }
    };
    return (
        <main class="signin">
            <form onSubmit={event => { void submit (event); }}>
                <h1><img src="borg.png" alt="" />{host}</h1>
                <label class="field">User<input class="input" name="user" required maxLength={64} autoComplete="username" autoCapitalize="none" spellcheck={false} autoFocus /></label>
                <label class="field">Password<input class="input" ref={password} name="password" type="password" required maxLength={1024} autoComplete="current-password" /></label>
                <div role="alert">{error && <div class="notice">{error}</div>}</div>
                <button class="btn primary" type="submit" disabled={busy}>Sign in</button>
            </form>
        </main>
    );
}
