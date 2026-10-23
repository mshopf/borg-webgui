const cp = require ('node:child_process');
const stream_p = require ('node:stream/promises');
const byline = require ('byline');

const DEFAULT_TIMEOUT_MS = 72 * 60 * 60 * 1000;
function positive (value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
    return Number.isSafeInteger (value) && value > 0 && value <= maximum ? value : fallback;
}

async function run_borg (args, cwd, log, options = {}) {
    const grouped = process.platform !== 'win32';
    const child = cp.spawn (options.command ?? 'borg', args, {
        cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: grouped,
    });
    const terminate = signal => {
        try {
            if (grouped && child.pid) process.kill (-child.pid, signal);
            else child.kill (signal);
        } catch (error) {
            if (error.code !== 'ESRCH') throw error;
        }
    };
    const closed = new Promise ((resolve, reject) => {
        child.once ('error', reject);
        child.once ('close', (code, signal) => resolve ({ code, signal }));
    });
    let timed_out = false, force_timer;
    const timer = setTimeout (() => {
        timed_out = true;
        terminate ('SIGTERM');
        force_timer = setTimeout (() => terminate ('SIGKILL'),
            positive (options.kill_grace_ms, 60000, 2147483647));
        force_timer.unref ();
    }, positive (options.timeout_ms, DEFAULT_TIMEOUT_MS, 2147483647));
    timer.unref ();
    let lines = 0, bytes = 0, truncated = false;
    const max_bytes = positive (options.log_bytes, 256 * 1024 * 1024);
    const write = text => new Promise ((resolve, reject) => {
        log.write (text, error => error ? reject (error) : resolve ());
    });
    async function consume (source) {
        for await (const line of source) {
            lines++;
            const text = line+'\n';
            const length = Buffer.byteLength (text);
            if (bytes + length <= max_bytes && ! truncated) {
                bytes += length;
                await write (text);
            } else if (! truncated) {
                truncated = true;
                await write ('\n[Borg output log limit reached; extraction continues.]\n');
            }
        }
    }
    const stdout = stream_p.pipeline (child.stdout, new byline.LineStream (), consume);
    const stderr = stream_p.pipeline (child.stderr, new byline.LineStream (), consume);
    try {
        const [result] = await Promise.all ([closed, stdout, stderr]);
        if (timed_out) throw Error ('Borg extraction exceeded its configured timeout.');
        return { ...result, lines };
    } catch (error) {
        terminate ('SIGKILL');
        await Promise.allSettled ([closed, stdout, stderr]);
        throw error;
    } finally {
        clearTimeout (timer);
        clearTimeout (force_timer);
    }
}

module.exports = { run_borg, DEFAULT_TIMEOUT_MS, positive };
