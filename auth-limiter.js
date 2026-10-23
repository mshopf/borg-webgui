function integer (value, fallback, minimum = 1) {
    return Number.isSafeInteger (value) && value >= minimum ? value : fallback;
}

module.exports = class AuthLimiter {
    constructor (options = {}) {
        this.concurrency = integer (options.concurrency, 4);
        this.max_pending = integer (options.max_pending, 64, 0);
        this.wait_ms = integer (options.wait_ms, 30000);
        this.failures = integer (options.failures, 20);
        this.window_ms = integer (options.window_ms, 15 * 60 * 1000);
        this.max_clients = integer (options.clients, 4096);
        this.active = 0;
        this.pending = [];
        this.clients = new Map ();
    }

    retry_after (client) {
        const state = this.clients.get (client);
        if (! state) return 0;
        if (state.until <= Date.now ()) {
            this.clients.delete (client);
            return 0;
        }
        return state.count >= this.failures ? Math.ceil ((state.until - Date.now ()) / 1000) : 0;
    }

    failed (client) {
        let state = this.clients.get (client);
        if (! state || state.until <= Date.now ()) {
            if (this.clients.size >= this.max_clients) {
                this.clients.delete (this.clients.keys ().next ().value);
            }
            state = { count: 0, until: Date.now () + this.window_ms };
            this.clients.set (client, state);
        }
        state.count++;
    }

    acquire () {
        if (this.active < this.concurrency) {
            this.active++;
            return Promise.resolve (() => this.release ());
        }
        if (this.pending.length >= this.max_pending) return Promise.resolve (null);
        return new Promise (resolve => {
            const item = { resolve, timer: null };
            item.timer = setTimeout (() => {
                this.pending.splice (this.pending.indexOf (item), 1);
                resolve (null);
            }, this.wait_ms);
            this.pending.push (item);
        });
    }

    release () {
        const item = this.pending.shift ();
        if (item) {
            clearTimeout (item.timer);
            item.resolve (() => this.release ());
        } else {
            this.active--;
        }
    }

    async check (client, verify) {
        let retry = this.retry_after (client);
        if (retry) return { status: 429, retry };
        const release = await this.acquire ();
        if (! release) return { status: 503, retry: 1 };
        try {
            retry = this.retry_after (client);
            if (retry) return { status: 429, retry };
            const valid = await verify ();
            if (! valid) this.failed (client);
            return { status: valid ? 200 : 401 };
        } finally {
            release ();
        }
    }
};
