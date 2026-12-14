import path from 'node:path';
import { promises as fs } from 'node:fs';

function code (error: unknown): unknown { return error instanceof Error && 'code' in error ? error.code : undefined; }

/**
 * True when `directory` lies below `root` and every folder from there down is a real directory: a
 * symbolic link put in place of a folder on the way must not redirect a restore or a removal. With
 * `create`, missing folders are made one by one, each only after its parent was found plain.
 */
export async function plainBelow (root: string, directory: string, { create = false }: { create?: boolean } = {}): Promise<boolean> {
    const relative = path.relative (root, directory);
    if (!relative || relative.startsWith ('..') || path.isAbsolute (relative)) return false;
    if (!(await fs.lstat (root)).isDirectory ()) return false;
    let current = path.resolve (root);
    for (const part of relative.split (path.sep)) {
        current = path.join (current, part);
        if (create && current === path.resolve (directory)) {
            await fs.mkdir (current, { mode: 0o700 });
            return (await fs.lstat (current)).isDirectory ();
        }
        try {
            if (!(await fs.lstat (current)).isDirectory ()) return false;
        } catch (error) {
            if (!create || code (error) !== 'ENOENT') throw error;
            await fs.mkdir (current);
        }
    }
    return true;
}

/**
 * Restores run as root: what Borg extracted must not hand privileges to the users who read the folder.
 * Removes setuid and setgid bits of regular files, and device nodes, FIFOs and sockets, without following
 * symbolic links; reports each change. The folder must not be reachable by others meanwhile (mode 0700).
 */
export async function sanitizeRestore (directory: string, report: (change: string) => void): Promise<void> {
    const walk = async (folder: string): Promise<void> => {
        for (const entry of await fs.readdir (folder, { withFileTypes: true })) {
            const file = path.join (folder, entry.name);
            const shown = path.relative (directory, file);
            if (entry.isDirectory ()) await walk (file);
            else if (entry.isFile ()) {
                const { mode } = await fs.lstat (file);
                if ((mode & 0o6000) === 0) continue;
                await fs.chmod (file, mode & 0o1777);
                report ('Removed setuid/setgid bits: ' + shown + ' (' + (mode & 0o7777).toString (8) + ' -> ' + (mode & 0o1777).toString (8) + ')');
            } else if (entry.isBlockDevice () || entry.isCharacterDevice () || entry.isFIFO () || entry.isSocket ()) {
                await fs.unlink (file);
                report ('Removed ' + (entry.isFIFO () ? 'FIFO' : entry.isSocket () ? 'socket' : 'device node') + ': ' + shown);
            }
        }
    };
    await walk (directory);
}
