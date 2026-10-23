const cp = require ('node:child_process');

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
        let has_content = false;
        // Consume bounded stream chunks rather than accumulating entire lines.
        for await (const chunk of source) {
            for (const byte of chunk) {
                if (byte === 10 || byte === 13) {
                    if (has_content) lines++;
                    has_content = false;
                } else {
                    has_content = true;
                }
            }
            if (! truncated) {
                const part = chunk.subarray (0, Math.min (chunk.length, max_bytes - bytes));
                bytes += part.length;
                const notify = part.length < chunk.length;
                if (notify) truncated = true;
                if (part.length) await write (part);
                if (notify) await write ('\n[Borg output log limit reached; extraction continues.]\n');
            }
        }
        if (has_content) lines++;
    }
    const stdout = consume (child.stdout);
    const stderr = consume (child.stderr);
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
