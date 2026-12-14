'use strict';
const form = document.getElementById ('login-form');
const notice = document.getElementById ('notice');
/** Only paths of this site: `//host` or `/\host` would leave it. */
function target () {
    const next = new URLSearchParams (location.search).get ('next') ?? '';
    return /^\/(?![/\\])/.test (next) && !next.startsWith ('/login.html') ? next : '/';
}
form.addEventListener ('submit', event => {
    event.preventDefault ();
    const submit = form.querySelector ('button[type=submit]');
    submit.disabled = true; notice.textContent = ''; notice.className = '';
    void (async () => {
        try {
            const response = await fetch ('/api/session', { method: 'POST', cache: 'no-store',
                headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'borg-webgui' },
                body: JSON.stringify ({ user: form.elements.namedItem ('user').value, password: form.elements.namedItem ('password').value }) });
            if (response.ok) { location.assign (target ()); return; }
            const result = await response.json ().catch (() => null);
            const wait = Number (response.headers.get ('Retry-After'));
            throw Error (response.status === 429 && wait > 0 ? 'Too many failed attempts. Try again in ' + (wait >= 120 ? Math.ceil (wait / 60) + ' minutes.' : wait + ' seconds.')
                : result?.error ?? 'Sign-in failed (' + response.status + ')');
        } catch (error) {
            notice.textContent = error.message; notice.className = 'error';
            form.elements.namedItem ('password').value = '';
            form.elements.namedItem ('password').focus ();
        } finally { submit.disabled = false; }
    }) ();
});
