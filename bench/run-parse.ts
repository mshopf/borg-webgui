/**
 * "Parse only" pass of the benchmark (plan §8): reads one listing (`NAME.json[.gz|.zst]`) through the
 * index's listing adapter and does nothing else, so the report can separate parsing from index work.
 * Prints `{ entries, skipped, ms }`.
 */
import { readListingFile, type ReadCounters } from '../index/listing';

async function main (file: string | undefined): Promise<void> {
    if (file === undefined) throw Error ('Usage: node dist/bench/run-parse.js LISTING');
    const start = performance.now ();
    const counters: ReadCounters = { read: 0, skipped: 0 };
    let entries = 0;
    for await (const entry of readListingFile (file, counters)) if (entry.path !== '') entries++;
    process.stdout.write (JSON.stringify ({ entries, read: counters.read, skipped: counters.skipped, ms: Math.round (performance.now () - start) }) + '\n');
}

main (process.argv[2]).catch ((error: unknown) => {
    console.error ('* ' + (error instanceof Error ? error.message : String (error)));
    process.exitCode = 2;
});
