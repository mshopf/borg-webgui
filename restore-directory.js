const fs = require ('node:fs/promises');
const path = require ('node:path');

module.exports = async function create_restore_directory (root, archive, handle) {
    await fs.mkdir (root, { recursive: true, mode: 0o700 });
    const info = await fs.lstat (root);
    if (! info.isDirectory () || info.isSymbolicLink ()) {
        throw Error ('Restore root must be a real directory.');
    }
    const real_root = await fs.realpath (root);
    const directory = path.join (real_root, archive+'-'+handle);
    // mkdir without recursive creation rejects every existing leaf, including links.
    // Check the result as well. These path checks cannot atomically bind spawn's
    // later cwd lookup: the root and its parents must remain service-owned and
    // unwritable by restore recipients. A private fresh leaf limits that race.
    await fs.mkdir (directory, { mode: 0o700 });
    const created = await fs.lstat (directory);
    if (! created.isDirectory () || created.isSymbolicLink () ||
        await fs.realpath (directory) !== directory) {
        throw Error ('Restore directory changed during creation.');
    }
    return directory;
};
