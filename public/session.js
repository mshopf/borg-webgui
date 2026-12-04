// Shared by every page. API requests carry the UI header: the server then answers 401 without opening
// the browser's Basic-auth dialog, and accepts cookie-authenticated writes.

function signInPage () {
    location.assign ('/login.html?next=' + encodeURIComponent (location.pathname + location.search));
}
/** fetch() for /api and /log URLs; a 401 leads to the sign-in page. */
async function apiFetch (url, options = {}) {
    const headers = { 'X-Requested-With': 'borg-webgui', Accept: 'application/json', ...options.body === undefined ? {} : { 'Content-Type': 'application/json' }, ...options.headers };
    const response = await fetch (url, { cache: 'no-store', ...options, headers });
    if (response.status === 401) {
        signInPage ();
        throw Error ('Sign-in required');
    }
    return response;
}
/** JSON of a successful response; otherwise throws the server's error message. */
async function apiJson (url, options) {
    const response = await apiFetch (url, options);
    const json = await response.json ().catch (() => null);
    if (!response.ok) throw Error (json?.error ?? 'Request failed (' + response.status + ')');
    return json;
}
async function signOut () {
    await fetch ('/api/session', { method: 'DELETE', headers: { 'X-Requested-With': 'borg-webgui', 'Content-Type': 'application/json' }, body: '{}' }).catch (() => {});
    location.assign ('/login.html');
}
document.addEventListener ('click', event => {
    if (!(event.target instanceof Element) || !event.target.closest ('[data-sign-out]')) return;
    event.preventDefault ();
    void signOut ();
});
