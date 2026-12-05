/**
 * Runs a Node script (tree.js) in this process and writes its resource use as JSON to a file when it
 * exits: `node run-metered.js METRICS_FILE SCRIPT [ARGS…]`. The script sees the usual `process.argv`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { processMetrics } from './metrics';

const [metricsFile, script, ...args] = process.argv.slice (2);
if (!metricsFile || !script) {
    console.error ('Usage: run-metered.js METRICS_FILE SCRIPT [ARGS...]');
    process.exit (2);
}
process.argv = [process.argv[0] ?? process.execPath, path.resolve (script), ...args];
process.on ('exit', () => {
    try { fs.writeFileSync (metricsFile, JSON.stringify (processMetrics (0)), { mode: 0o600 }); }
    catch (error) { console.error ('cannot write metrics: ' + String (error)); }
});
import (pathToFileURL (path.resolve (script)).href).catch ((error: unknown) => {
    console.error (error);
    process.exit (1);
});
