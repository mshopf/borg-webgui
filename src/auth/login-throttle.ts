/** Failed attempts before further attempts are delayed. */
const FREE_FAILURES = 5;
const MAX_DELAY_MS = 60000;
/** Bounds memory when many names or addresses are tried. */
const MAX_ENTRIES = 10000;

export interface LockoutSettings {
    /** Failures of one user that lock it ... */
    failures: number;
    /** ... for this many minutes. */
    minutes: number;
}
interface Entry { failures: number; last: number; lockedUntil: number }

/**
 * Failed sign-ins per user name and per client address, in memory. From the fifth failure on, the next
 * attempt has to wait (1 s, 2 s, 4 s, ... at most a minute); the configured number of failures locks the
 * user. Waiting attempts are rejected before a password is checked, so they cost no Argon2 work.
 * Attempts still being checked count as failures until they end, so parallel requests cannot get past
 * the delay or the lockout. Failures older than the lockout period are forgotten.
 */
export class LoginThrottle {
    private entries = new Map<string, Entry> ();
    private pending = new Map<string, number> ();
    constructor (private settings: () => LockoutSettings) {}

    /**
     * Milliseconds until an attempt for `user` from `address` is accepted. 0: accepted now and counted as
     * in flight until `end`.
     */
    begin (user: string, address: string, now: number): number {
        const keys = ['user\0' + user, 'address\0' + address] as const;
        const wait = Math.max (this.waitFor (keys[0], now, this.settings ().failures), this.waitFor (keys[1], now));
        if (wait > 0) return wait;
        for (const key of keys) this.pending.set (key, (this.pending.get (key) ?? 0) + 1);
        return 0;
    }
    /** The attempt accepted by `begin` was decided (after `failure` or `success`). */
    end (user: string, address: string): void {
        for (const key of ['user\0' + user, 'address\0' + address]) {
            const count = (this.pending.get (key) ?? 0) - 1;
            if (count > 0) this.pending.set (key, count); else this.pending.delete (key);
        }
    }
    /** Records a failed attempt; returns the end of the lockout when this failure locked the user. */
    failure (user: string, address: string, now: number): number | undefined {
        this.record ('address\0' + address, now, false);
        return this.record ('user\0' + user, now, true);
    }
    success (user: string, address: string): void {
        this.entries.delete ('user\0' + user);
        this.entries.delete ('address\0' + address);
    }

    private current (key: string, now: number): Entry | undefined {
        const entry = this.entries.get (key);
        if (!entry) return undefined;
        const expired = entry.lockedUntil ? entry.lockedUntil <= now : now - entry.last > this.settings ().minutes * 60000;
        if (expired) this.entries.delete (key);
        return expired ? undefined : entry;
    }
    private waitFor (key: string, now: number, lockAt?: number): number {
        const entry = this.current (key, now);
        if (entry?.lockedUntil) return entry.lockedUntil - now;
        const pending = this.pending.get (key) ?? 0;
        const failures = (entry?.failures ?? 0) + pending;
        if (failures < FREE_FAILURES && (lockAt === undefined || failures < lockAt)) return 0;
        // In-flight attempts happen now: the delay counts from now, not from the last decided failure.
        const last = pending > 0 ? now : entry?.last ?? now;
        return Math.max (0, last + Math.min (MAX_DELAY_MS, 1000 * 2 ** Math.max (0, failures - FREE_FAILURES)) - now);
    }
    private record (key: string, now: number, lockable: boolean): number | undefined {
        const entry = this.current (key, now) ?? { failures: 0, last: now, lockedUntil: 0 };
        entry.failures++;
        entry.last = now;
        const { failures, minutes } = this.settings ();
        if (lockable && entry.failures >= failures) entry.lockedUntil = now + minutes * 60000;
        // Re-inserted entries move to the end, so the oldest one is evicted first.
        this.entries.delete (key);
        this.entries.set (key, entry);
        if (this.entries.size > MAX_ENTRIES) {
            const oldest = this.entries.keys ().next ().value;
            if (oldest !== undefined) this.entries.delete (oldest);
        }
        return entry.lockedUntil || undefined;
    }
}

/** Raised when the Argon2 queue is full. */
export class VerifierBusy extends Error {
    constructor () { super ('Too many sign-ins at once; try again shortly'); this.name = 'VerifierBusy'; }
}
/**
 * Bounds concurrent Argon2 verifications (64 MiB each): at most `concurrency` run, `queue` more wait,
 * further ones are refused at once.
 */
export class VerifierGate {
    private running = 0;
    private waiting: (() => void)[] = [];
    constructor (private concurrency: number, private queue: number) {}

    async run<T> (task: () => Promise<T>): Promise<T> {
        if (this.running >= this.concurrency) {
            if (this.waiting.length >= this.queue) throw new VerifierBusy ();
            await new Promise<void> (resolve => { this.waiting.push (resolve); });
        } else this.running++;
        try { return await task (); }
        finally {
            // The slot passes to the next waiter directly, so a newcomer cannot overtake it.
            const next = this.waiting.shift ();
            if (next) next (); else this.running--;
        }
    }
}
