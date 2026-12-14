// Runs the compiled web UI (public/app) in jsdom: a window, a fake fetch and fake event streams.
const { JSDOM } = require ('jsdom');
const { installEventSource } = require ('./fake-event-source');

/** Waits for promises, Preact renders and effects to finish. */
async function settle (rounds = 30) {
    for (let i = 0; i < rounds; i++) await new Promise (resolve => { setTimeout (resolve, 0); });
}
/** A JSON response like the server's. */
function reply (data, status = 200, headers = {}) {
    return new Response (data === undefined ? null : JSON.stringify (data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

/**
 * A jsdom window as the global window and document, with `fetch` answered by `route (url, options, body)`
 * (return a value for JSON, or a Response). Returns the window, the requests and the fake EventSource class.
 */
async function webDom (t, url, route) {
    const dom = new JSDOM ('<!doctype html><html><body><div id="app"></div></body></html>', { url, pretendToBeVisual: true });
    const { window } = dom;
    const requests = [];
    window.fetch = async (target, options = {}) => {
        const body = typeof options.body === 'string' ? JSON.parse (options.body) : undefined;
        requests.push ({ url: target, method: options.method ?? 'GET', headers: options.headers ?? {}, body });
        const answer = await route (target, options, body);
        return answer instanceof Response ? answer : reply (answer);
    };
    const EventSource = installEventSource (window);
    globalThis.window = window;
    globalThis.document = window.document;
    const { options, render, h } = await import ('preact');
    // Effects run soon after a render instead of after an animation frame.
    options.requestAnimationFrame = callback => { setTimeout (callback, 0); };
    const container = window.document.getElementById ('app');
    t.after (async () => {
        render (null, container);
        // Preact 11 runs the effect cleanups of unmounted components after the next frame.
        await settle ();
        window.close ();
        delete globalThis.window;
        delete globalThis.document;
    });
    const mount = async (component, props = {}) => { render (h (component, props), container); await settle (); };
    return { window, document: window.document, requests, EventSource, mount, container };
}
/** The text of every element matching `selector`. */
function texts (document, selector) { return [...document.querySelectorAll (selector)].map (element => element.textContent.trim ()); }
function button (document, label) {
    return [...document.querySelectorAll ('button')].find (element => element.textContent.trim () === label || element.getAttribute ('aria-label') === label);
}

module.exports = { webDom, settle, reply, texts, button };
