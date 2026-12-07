// Differential fuzzing (plan §4.8): random trees and random add/remove sequences, built by `tree.js -i`
// and by every SQLite variant (sq1, sq2, sq2d from change lists); all endpoints of the parity contract
// must agree for every directory, archive and entry after every operation.
const { test } = require ('node:test');
const { FuzzFs, Fleet, archiveName, random, tempDir } = require ('./index-helpers');

async function fuzz (t, seed, operations, options = {}) {
    const r = random (seed * 7919);
    const fsim = new FuzzFs (seed, options);
    const fleet = new Fleet (tempDir (t, 'index-fuzz-'));
    t.after (() => fleet.close ());
    const snapshots = new Map ();
    let next = 0;
    for (let op = 0; op < operations; op++) {
        const remove = fleet.live.length > 1 && r.chance (0.3);
        if (remove) {
            // Mostly older archives (pruning), sometimes the latest one.
            const latest = r.chance (0.3);
            await fleet.remove (latest ? fleet.live[fleet.live.length - 1] : r.pick (fleet.live));
            // A failed latest backup removed: the next one starts again from the state before it, so entries
            // that vanished in the removed archive come back unchanged.
            if (latest && r.chance (0.6)) fsim.restore (snapshots.get (fleet.live[fleet.live.length - 1]));
        } else {
            if (next > 0) fsim.step ();
            const name = archiveName (next++);
            await fleet.add (name, fsim.listing (), r.chance (0.5));
            snapshots.set (name, fsim.snapshot ());
        }
        await fleet.check (`seed ${seed} operation ${op} (${remove ? 'remove' : 'add'})`);
    }
}

for (const seed of [1, 2, 3, 4]) {
    test (`SQLite builders match tree.js -i on random add/remove sequences (seed ${seed})`, async t => {
        await fuzz (t, seed, 12);
    });
}
for (const seed of [11, 12, 13]) {
    test (`SQLite builders keep the root's signs like tree.js -i (flat tree, seed ${seed})`, async t => {
        await fuzz (t, seed, 14, { flat: true });
    });
}
