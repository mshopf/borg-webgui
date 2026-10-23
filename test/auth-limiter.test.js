const assert = require ('node:assert/strict');
const { test } = require ('node:test');
const AuthLimiter = require ('../auth-limiter');

test ('password checks bound concurrency, backlog, failures, and tracking', async () => {
    const limiter = new AuthLimiter ({ concurrency: 1, max_pending: 1, failures: 2, clients: 2 });
    let finish;
    const first = limiter.check ('one', () => new Promise (resolve => { finish = resolve; }));
    await Promise.resolve ();
    const queued = limiter.check ('two', async () => true);
    assert.equal ((await limiter.check ('three', async () => true)).status, 503);
    finish (true);
    assert.equal ((await first).status, 200);
    assert.equal ((await queued).status, 200);
    for (let i = 0; i < 2; i++) {
        assert.equal ((await limiter.check ('one', async () => false)).status, 401);
    }
    assert.equal ((await limiter.check ('one', () => { throw Error ('must not verify'); })).status, 429);
    await assert.rejects (limiter.check ('two', async () => { throw Error ('invalid configuration'); }));
    assert.equal (limiter.active, 0);
    for (const client of ['three', 'four', 'five']) await limiter.check (client, async () => false);
    assert.equal (limiter.clients.size, 2);
    limiter.clients.get ('five').until = Date.now () - 1;
    assert.equal ((await limiter.check ('five', async () => true)).status, 200);
});

test ('pending password checks expire and release their queue entries', async () => {
    const limiter = new AuthLimiter ({ concurrency: 1, max_pending: 1, wait_ms: 10 });
    const release = await limiter.acquire ();
    assert.equal ((await limiter.check ('one', async () => true)).status, 503);
    assert.equal (limiter.pending.length, 0);
    release ();
    assert.equal ((await limiter.check ('one', async () => true)).status, 200);
});
