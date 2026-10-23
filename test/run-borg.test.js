const assert = require ('node:assert/strict');
const { Writable } = require ('node:stream');
const { test } = require ('node:test');
const { run_borg, DEFAULT_TIMEOUT_MS } = require ('../run-borg');

function output () {
    let text = '';
    const stream = new Writable ({ write (chunk, _, done) { text += chunk; done (); } });
    return { stream, text: () => text };
}

test ('Borg process completion awaits both output streams and handles launch errors', async () => {
    const log = output ();
    const result = await run_borg (['-e', 'console.log("file"); console.error("diagnostic")'], process.cwd (), log.stream, { command: process.execPath });
    assert.equal (result.code, 0);
    assert.equal (result.lines, 2);
    assert.match (log.text (), /file/);
    assert.match (log.text (), /diagnostic/);
    await assert.rejects (run_borg ([], process.cwd (), output ().stream, { command: '/no-such-borg-executable' }), { code: 'ENOENT' });
});

test ('Borg timeout supports multi-day defaults and kills unresponsive processes', async () => {
    assert.equal (DEFAULT_TIMEOUT_MS, 72 * 60 * 60 * 1000);
    await assert.rejects (run_borg (['-e', 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'], process.cwd (), output ().stream,
        { command: process.execPath, timeout_ms: 200, kill_grace_ms: 20 }), /timeout/);
});

test ('Borg output is bounded while the extraction continues', async () => {
    const log = output ();
    const result = await run_borg (['-e', 'for(let i=0;i<100;i++) console.log("a long path");'], process.cwd (), log.stream,
        { command: process.execPath, log_bytes: 20 });
    assert.equal (result.code, 0);
    assert.equal (result.lines, 100);
    assert.equal ((log.text ().match (/limit reached/g) ?? []).length, 1);
    assert.ok (Buffer.byteLength (log.text ()) < 100);
});

test ('unterminated Borg output is streamed without collecting a complete line', async () => {
    const log = output ();
    const result = await run_borg (['-e', 'process.stdout.write(Buffer.alloc(8*1024*1024, 120))'], process.cwd (), log.stream,
        { command: process.execPath, log_bytes: 32 });
    assert.equal (result.code, 0);
    assert.equal (result.lines, 1);
    assert.ok (Buffer.byteLength (log.text ()) < 100);
    assert.match (log.text (), /limit reached/);
});
