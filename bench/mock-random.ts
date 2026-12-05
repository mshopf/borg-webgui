// Deterministic random numbers for the mock generator. Everything is derived from integer seeds, so a
// generator run can be repeated or resumed from a checkpoint without storing generator state.

/** Mixes a 32-bit value (the finalizer of MurmurHash3). */
export function mix32 (x: number): number {
    x ^= x >>> 16;
    x = Math.imul (x, 0x85ebca6b);
    x ^= x >>> 13;
    x = Math.imul (x, 0xc2b2ae35);
    x ^= x >>> 16;
    return x >>> 0;
}

/** Hashes a seed and up to three further integers to 32 bits. */
export function hash32 (seed: number, a: number, b = 0, c = 0): number {
    let h = mix32 ((seed ^ 0x9e3779b9) >>> 0);
    h = mix32 ((h ^ Math.imul (a | 0, 0x27d4eb2d)) >>> 0);
    h = mix32 ((h ^ Math.imul (b | 0, 0x165667b1)) >>> 0);
    h = mix32 ((h ^ Math.imul (c | 0, 0x61c88647)) >>> 0);
    return h;
}

/** Hashes a string (for space names and purposes) to 32 bits. */
export function hashString (text: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) h = Math.imul (h ^ text.charCodeAt (i), 0x01000193);
    return mix32 (h >>> 0);
}

/** A small, fast PRNG (sfc32) with helpers for the distributions the generator needs. */
export class Rng {
    private a: number; private b: number; private c: number; private d: number;
    private spare: number | undefined;

    constructor (seed: number, stream = 0) {
        this.a = hash32 (seed, stream, 1); this.b = hash32 (seed, stream, 2);
        this.c = hash32 (seed, stream, 3); this.d = 1;
        for (let i = 0; i < 12; i++) this.u32 ();
    }

    /** Uniform 32-bit unsigned integer. */
    u32 (): number {
        const t = (((this.a + this.b) | 0) + this.d) | 0;
        this.d = (this.d + 1) | 0;
        this.a = this.b ^ (this.b >>> 9);
        this.b = (this.c + (this.c << 3)) | 0;
        this.c = (this.c << 21) | (this.c >>> 11);
        this.c = (this.c + t) | 0;
        return t >>> 0;
    }
    /** Uniform in [0, 1). */
    next (): number { return this.u32 () / 4294967296; }
    /** Uniform integer in [lo, hi] (inclusive). */
    int (lo: number, hi: number): number { return lo + Math.floor (this.next () * (hi - lo + 1)); }
    /** True with probability p. */
    chance (p: number): boolean { return this.next () < p; }
    /** Log-uniform in [lo, hi]. */
    logUniform (lo: number, hi: number): number { return Math.exp (Math.log (lo) + this.next () * (Math.log (hi) - Math.log (lo))); }
    /** Standard normal (Box-Muller, the second value is kept). */
    normal (): number {
        if (this.spare !== undefined) {
            const value = this.spare;
            this.spare = undefined;
            return value;
        }
        let u = this.next ();
        while (u <= 1e-12) u = this.next ();
        const v = this.next ();
        const r = Math.sqrt (-2 * Math.log (u));
        this.spare = r * Math.sin (2 * Math.PI * v);
        return r * Math.cos (2 * Math.PI * v);
    }
    /** Log-normal with median 1 and shape sigma. */
    logNormal (sigma: number): number { return Math.exp (sigma * this.normal ()); }
    /** Pareto weight >= 1 with tail index alpha. */
    pareto (alpha: number): number { return Math.pow (1 - this.next (), -1 / alpha); }
    /** Rounds x up or down at random so that the expectation is x. */
    round (x: number): number { const f = Math.floor (x); return f + (this.next () < x - f ? 1 : 0); }
    /** Picks an element. */
    pick<T> (items: readonly T[]): T {
        const item = items[Math.floor (this.next () * items.length)];
        if (item === undefined) throw new Error ('pick from an empty list');
        return item;
    }
}

/**
 * Tiny per-name generator: names, link targets and modes are recomputed from a 32-bit seed every time a
 * listing is written, so they need no storage. Not for statistics; only for picking characters and words.
 */
export class NameRng {
    private s = 0;
    reset (seed: number): void { this.s = seed >>> 0; }
    /** Uniform 32-bit unsigned integer (mulberry32). */
    u32 (): number {
        this.s = (this.s + 0x6d2b79f5) >>> 0;
        let t = this.s;
        t = Math.imul (t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul (t ^ (t >>> 7), t | 61);
        return (t ^ (t >>> 14)) >>> 0;
    }
    /** Uniform integer in [0, n). */
    below (n: number): number { return this.u32 () % n; }
}
