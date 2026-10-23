const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { execFile } = require ('node:child_process');
const { promisify } = require ('node:util');

const run = promisify (execFile);
const project = path.resolve (__dirname, '..');
const archive = '2026-10-22-120000';
const next_archive = '2026-10-23-120000';
const legacy_hash = '$argon2id$v=19$m=65536,t=3,p=4$pxZKX/+NxOaln4c8Z7xzXg$OhJ+PjiPKmzqNAblkr1++VEfhR6W/6h8dUiH+BjCK/8';

async function sandbox (t) {
    const dir = await fs.mkdtemp (path.join (os.tmpdir(), 'borg-webgui-test-'));
    t.after (() => fs.rm (dir, { recursive: true, force: true }));
    for (const file of ['server.js', 'tree.js', 'dbuffer.js', 'restore-directory.js', 'auth-limiter.js', 'run-borg.js']) {
        await fs.copyFile (path.join (project, file), path.join (dir, file));
    }
    await fs.symlink (path.join (project, 'node_modules'), path.join (dir, 'node_modules'));
    await fs.cp (path.join (project, 'public'), path.join (dir, 'public'), { recursive: true });
    await fs.mkdir (path.join (dir, 'log'));
    await fs.writeFile (path.join (dir, 'config.js'), '{ data: [] }');
    await fs.copyFile (path.join (__dirname, 'fixtures', 'listing.json.bz2'),
                       path.join (dir, `backup-${archive}.json.bz2`));
    await fs.copyFile (path.join (__dirname, 'fixtures', 'listing.json'),
                       path.join (dir, `backup-${archive}.json`));
    return dir;
}

async function tree (dir, ...args) {
    return run (process.execPath, ['tree.js', ...args], { cwd: dir, timeout: 10000 });
}

async function dump (dir, file) {
    const { stdout } = await tree (dir, '-p', file);
    const end = stdout.indexOf (']') + 1;
    return { archives: JSON.parse (stdout.slice (0, end)), root: JSON.parse (stdout.slice (end)) };
}

async function waitFor (check) {
    const deadline = Date.now() + 10000;
    do {
        const value = await check();
        if (value) {
            return value;
        }
        await new Promise (resolve => setTimeout (resolve, 25));
    } while (Date.now() < deadline);
    assert.fail ('Timed out waiting for server state');
}

module.exports = { archive, next_archive, legacy_hash, sandbox, tree, dump, waitFor };
