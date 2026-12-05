import path from 'node:path';
import { promises as fs } from 'node:fs';
import { BackupLog } from './backup-process';
import type { Job } from './state-store';

/** A folder a restore job extracted into: `…/ARCHIVE/USER-HANDLE`. */
export interface CleanupFolder { job: string; directory: string; archive: string; user: string; handle: string }
/** `root` is the source's restore directory now: folders elsewhere (an old setting) are left alone. */
export interface CleanupPlan { kind: 'cleanup'; source: { id: string; name: string }; root: string; keepDays: number; folders: CleanupFolder[] }
/** How a folder was handled: removed, already gone, or left alone (not a restore folder, or removal failed). */
export type CleanupOutcome = 'removed' | 'missing' | 'skipped';

export function cleanupFolder (job: Job): CleanupFolder | undefined {
    if (!job.params || !job.handle || !job.requestedBy) return undefined;
    return { job: job.id, directory: job.params.directory, archive: job.params.archive, user: job.requestedBy, handle: job.handle };
}
function missing (error: unknown): boolean { return error instanceof Error && 'code' in error && error.code === 'ENOENT'; }
/**
 * True when `directory` lies below `root` and every folder from there down is a real directory: a
 * symbolic link put in place of the archive folder (or of the folder itself) must not redirect the removal.
 */
async function plainBelow (root: string, directory: string): Promise<boolean> {
    const relative = path.relative (root, directory);
    if (!relative || relative.startsWith ('..') || path.isAbsolute (relative)) return false;
    let current = root;
    for (const part of relative.split (path.sep)) {
        current = path.join (current, part);
        if (!(await fs.lstat (current)).isDirectory ()) return false;
    }
    return true;
}

/**
 * Removes the folders of finished restores, and nothing else: each must be an absolute directory named
 * `USER-HANDLE` of its job inside a folder named after its archive (which is removed, too, when empty),
 * below the source's restore directory and reached without symbolic links.
 * Returns 2 when a folder could not be removed; it is tried again by the next cleanup.
 */
export async function removeRestoreFolders (plan: CleanupPlan, logFile: string, signal: AbortSignal, handled: (folder: CleanupFolder, outcome: CleanupOutcome) => void): Promise<number> {
    await fs.mkdir (path.dirname (logFile), { recursive: true, mode: 0o700 });
    const log = new BackupLog (logFile);
    let code = 0;
    try {
        log.write (JSON.stringify ({ source: plan.source.id, action: 'cleanup', keepDays: plan.keepDays, folders: plan.folders.length }) + '\n');
        for (const folder of plan.folders) {
            signal.throwIfAborted ();
            const { directory } = folder;
            if (!path.isAbsolute (directory) || path.basename (directory) !== folder.user + '-' + folder.handle || path.basename (path.dirname (directory)) !== folder.archive) {
                log.write ('Skipped, not a restore folder: ' + directory + '\n');
                handled (folder, 'skipped');
                continue;
            }
            try {
                if (!(await plainBelow (plan.root, directory))) {
                    log.write ('Skipped, not a plain directory below ' + plan.root + ': ' + directory + '\n');
                    handled (folder, 'skipped');
                    continue;
                }
                await fs.rm (directory, { recursive: true });
                log.write ('Removed ' + directory + '\n');
                handled (folder, 'removed');
                // The archive folder was created for restores; other restores may still use it.
                await fs.rmdir (path.dirname (directory)).catch (() => {});
            } catch (error) {
                if (missing (error)) { log.write ('Already gone: ' + directory + '\n'); handled (folder, 'missing'); continue; }
                log.write ('Cannot remove ' + directory + ': ' + (error instanceof Error ? error.message : 'unknown error') + '\n');
                code = 2;
            }
        }
        return code;
    } finally { await log.close (); }
}
