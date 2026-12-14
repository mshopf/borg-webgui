/** Installs a stand-in for the browser's EventSource on a jsdom window; `instances` lists every stream the page opened. */
function installEventSource (window) {
    class FakeEventSource {
        constructor (url) {
            this.url = url;
            this.readyState = FakeEventSource.CONNECTING;
            this.listeners = {};
            FakeEventSource.instances.push (this);
        }
        addEventListener (type, listener) { (this.listeners[type] ??= []).push (listener); }
        close () { this.readyState = FakeEventSource.CLOSED; }
        /** Delivers an event; `data` is serialized as the server does. */
        emit (type, data) {
            for (const listener of this.listeners[type] ?? []) listener ({ type, data: data === undefined ? undefined : JSON.stringify (data) });
        }
        open () { this.readyState = FakeEventSource.OPEN; this.emit ('open'); }
        /** A refused stream ends CLOSED; a dropped one reconnects (CONNECTING). */
        fail (closed = true) { this.readyState = closed ? FakeEventSource.CLOSED : FakeEventSource.CONNECTING; this.emit ('error'); }
    }
    FakeEventSource.CONNECTING = 0;
    FakeEventSource.OPEN = 1;
    FakeEventSource.CLOSED = 2;
    FakeEventSource.instances = [];
    window.EventSource = FakeEventSource;
    return FakeEventSource;
}
module.exports = { installEventSource };
