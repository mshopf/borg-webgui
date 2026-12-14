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
 * Failures older than the lockout period are forgotten.
 */
export class LoginThrottle {
    private entries = new Map<string, Entry> ();
    constructor (private settings: () => LockoutSettings) {}

    /** Milliseconds until an attempt for `user` from `address` is accepted; 0 means now. */
    wait (user: string, address: string, now: number): number {
        return Math.max (this.waitFor ('user\0' + user, now), this.waitFor ('address\0' + address, now));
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
    private waitFor (key: string, now: number): number {
        const entry = this.current (key, now);
        if (!entry) return 0;
        if (entry.lockedUntil) return entry.lockedUntil - now;
        if (entry.failures < FREE_FAILURES) return 0;
        return Math.max (0, entry.last + Math.min (MAX_DELAY_MS, 1000 * 2 ** (entry.failures - FREE_FAILURES)) - now);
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
