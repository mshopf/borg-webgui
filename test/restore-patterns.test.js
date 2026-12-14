const { test } = require ('node:test');
const assert = require ('node:assert/strict');
const fs = require ('node:fs/promises');
const os = require ('node:os');
const path = require ('node:path');
const { execFile, spawnSync } = require ('node:child_process');
const { promisify } = require ('node:util');
const { restorePatterns } = require ('../dist/restore/restore-patterns');

const run = promisify (execFile);
const version = spawnSync ('borg', ['--version'], { encoding: 'utf8' });
const hasBorg1 = version.status === 0 && /^borg 1\./.test (version.stdout);

test ('paths that a pattern file cannot hold literally become exact regular expressions', () => {
    const { patterns } = restorePatterns (['a/plain', 'a/trailing ', 'a/dir \t/', 'a/line\nbreak']);
    assert.deepEqual (patterns.split ('\n'), [
        '+pf:a', '+pf:a/plain',
        '+re:^a/trailing\\U00000020$',
        // The directory as a parent has trailing whitespace; with its trailing slash, `pp:` is safe.
        '+re:^a/dir\\U00000020\\U00000009$', '+pp:a/dir \t/',
        '+re:^a/line\\U0000000abreak$',
        '!*', '']);
});

test ('Borg 1.2 extracts exactly the selected entries, also with trailing spaces and line breaks', { skip: hasBorg1 ? false : 'Borg 1 is required' }, async t => {
    const root = await fs.mkdtemp (path.join (os.tmpdir (), 'borg-patterns-'));
    t.after (() => fs.rm (root, { recursive: true, force: true }));
    const env = { ...process.env, BORG_BASE_DIR: root, BORG_UNKNOWN_UNENCRYPTED_REPO_ACCESS_IS_OK: 'yes', LC_ALL: 'C.UTF-8' };
    const borg = (args, cwd = root) => run ('borg', args, { env, cwd });
    const files = ['in/report', 'in/report ', 'in/dir /x', 'in/dir/y', 'in/a\nb', 'in/a'];
    for (const file of files) {
        await fs.mkdir (path.join (root, path.dirname (file)), { recursive: true });
        await fs.writeFile (path.join (root, file), file);
    }
    await borg (['init', '--encryption=none', 'repo']);
    await borg (['create', '--noxattrs', 'repo::a', 'in']);
    const extract = async selection => {
        const out = await fs.mkdtemp (path.join (root, 'out-'));
        await fs.writeFile (path.join (root, 'patterns'), restorePatterns (selection).patterns);
        await borg (['extract', '--patterns-from', path.join (root, 'patterns'), path.join (root, 'repo') + '::a'], out);
        const found = [];
        const walk = async dir => {
            for (const entry of await fs.readdir (dir, { withFileTypes: true })) {
                const full = path.join (dir, entry.name);
                if (entry.isDirectory ()) await walk (full); else found.push (path.relative (out, full));
            }
        };
        await walk (out);
        return found.sort ();
    };
    assert.deepEqual (await extract (['in/report ']), ['in/report ']);
    assert.deepEqual (await extract (['in/dir /']), ['in/dir /x']);
    assert.deepEqual (await extract (['in/a\nb']), ['in/a\nb']);
    assert.deepEqual (await extract (['in/report', 'in/dir/']), ['in/dir/y', 'in/report']);
});
