// Every request of the UI goes through here: it marks requests as coming from the UI (so the server
// answers 401 without a browser login dialog and accepts cookie-authenticated writes), turns a 401 into
// the sign-in view and server errors into readable messages.

export class ApiError extends Error {
    /** `retryAfter`: seconds the server asks to wait (throttled sign-ins). */
    constructor (message: string, readonly status: number, readonly retryAfter?: number) { super (message); }
}

const signedOut = new Set<() => void> ();
/** Called when a request finds the session gone; returns a function that removes the listener. */
export function onSignedOut (listener: () => void): () => void {
    signedOut.add (listener);
    return () => { signedOut.delete (listener); };
}

export interface RequestOptions {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    /** Sent as JSON. */
    body?: unknown;
    signal?: AbortSignal;
    /** A 401 is an answer here (sign-in, session check), not a lost session. */
    unauthorizedIsAnswer?: boolean;
}

function message (status: number, error: unknown): string {
    if (typeof error === 'object' && error !== null && 'error' in error && typeof error.error === 'string' && error.error) return error.error;
    if (status === 403) return 'You are not allowed to do this.';
    if (status === 404) return 'Not found. It may have been removed; reload the page.';
    if (status >= 500) return 'The server could not complete the request (' + String (status) + '). Details are in the server log.';
    return 'Request failed (' + String (status) + ').';
}

export async function request (url: string, options: RequestOptions = {}): Promise<Response> {
    const headers: Record<string, string> = { 'X-Requested-With': 'borg-webgui', Accept: 'application/json' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
        response = await window.fetch (url, { method: options.method ?? 'GET', headers, cache: 'no-store', credentials: 'same-origin', signal: options.signal,
            body: options.body === undefined ? undefined : JSON.stringify (options.body) });
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new ApiError ('Cannot reach the server. Check the connection and try again.', 0);
    }
    if (response.status === 401 && !options.unauthorizedIsAnswer) {
        for (const listener of [...signedOut]) listener ();
        throw new ApiError ('Sign-in required.', 401);
    }
    if (!response.ok) {
        const body: unknown = await response.json ().catch (() => null);
        const retryAfter = Number (response.headers.get ('Retry-After'));
        throw new ApiError (message (response.status, body), response.status, retryAfter > 0 ? retryAfter : undefined);
    }
    return response;
}
/** The JSON answer of a successful request. The server is trusted to send the documented shape. */
export async function json<T> (url: string, options: RequestOptions = {}): Promise<T> {
    const response = await request (url, options);
    return await response.json () as T;
}
export async function text (url: string, options: RequestOptions = {}): Promise<string> {
    return (await request (url, options)).text ();
}
/** A path segment for URLs: `/api/data/web/` + segments ("srv/my dir/" → "srv/my%20dir/"). */
export function pathUrl (path: string): string {
    return path.split ('/').map (encodeURIComponent).join ('/');
}
export function errorText (error: unknown): string {
    return error instanceof Error ? error.message : 'Something went wrong.';
}
/** Saves the body of a successful response as a file, named as the server says (else `fallback`); returns its size. */
export async function saveFile (response: Response, fallback: string): Promise<number> {
    const blob = await response.blob ();
    const name = /filename="([^"/\\]+)"/.exec (response.headers.get ('Content-Disposition') ?? '')?.[1] ?? fallback;
    const url = URL.createObjectURL (blob);
    const link = document.createElement ('a');
    link.href = url;
    link.download = name;
    document.body.append (link);
    link.click ();
    link.remove ();
    // The browser may still read the object URL after the click returns.
    window.setTimeout (() => { URL.revokeObjectURL (url); }, 60000);
    return blob.size;
}
/** Lets the browser fetch and save `url` itself (a same-origin link answered as an attachment), without holding it in memory. */
export function openDownload (url: string): void {
    const link = document.createElement ('a');
    link.href = url;
    link.download = '';
    link.hidden = true;
    document.body.append (link);
    link.click ();
    link.remove ();
}
/** `POST /api/admin/repositories/ID/key-export`: the key as a file. */
export async function exportKey (repository: string): Promise<void> {
    await saveFile (await request ('/api/admin/repositories/' + encodeURIComponent (repository) + '/key-export', { method: 'POST', body: {} }), repository + '.key');
}
