import path from 'node:path';
import fs from 'node:fs';

function alive (pid: number): boolean {
    try { process.kill (pid, 0); return true; } catch (error) { return error instanceof Error && 'code' in error && error.code === 'EPERM'; }
}

/**
 * One server per working directory: a second one would mark the first one's running jobs as interrupted
 * and run every schedule twice. The pid file of a server that died is taken over. Returns the release.
 */
export function lockInstance (file: string): () => void {
    fs.mkdirSync (path.dirname (file), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            fs.writeFileSync (file, String (process.pid) + '\n', { flag: 'wx', mode: 0o600 });
            return () => {
                try { if (fs.readFileSync (file, 'utf8').trim () === String (process.pid)) fs.unlinkSync (file); } catch { /* already gone */ }
            };
        } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
            let pid = NaN;
            try { pid = Number (fs.readFileSync (file, 'utf8').trim ()); } catch { /* removed meanwhile */ }
            if (Number.isInteger (pid) && pid > 0 && pid !== process.pid && alive (pid)) {
                throw Error ('Another borg-webgui server (pid ' + String (pid) + ') uses this directory; stop it first (or remove ' + file + ' if that process is not borg-webgui)', { cause: error });
            }
            fs.rmSync (file, { force: true });
        }
    }
    throw Error ('Cannot create ' + file);
}
