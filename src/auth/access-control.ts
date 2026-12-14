import argon2 from 'argon2';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { ManagementStore } from '../config/management-store';
import type { StateStore } from '../state/state-store';
import type { AccessLevel, ManagedUser } from '../config/management-schema';
import { permits } from '../config/management-schema';
import { mayAccessRestore } from '../restore/restore';
import { REPOSITORY_KINDS } from '../state/state-store';
import type { Job } from '../state/state-store';
import { LoginThrottle, VerifierBusy, VerifierGate } from './login-throttle';
import type { EventBus } from '../state/events';
import type { Session } from '../state/state-store';

const VERIFIED_TTL_MS = 5 * 60 * 1000;
const VERIFIED_MAX = 1000;
const DAY_MS = 24 * 3600000;
/** `last_seen` is written at most this often per session (and at least twice per idle time). */
const TOUCH_INTERVAL_MS = 60000;
/** Argon2 verifications that run at once, and how many more may wait. */
const VERIFY_CONCURRENCY = 4;
const VERIFY_QUEUE = 32;
const PRUNE_INTERVAL_MS = 3600000;
export const SESSION_COOKIE = 'borg_session';

export interface SessionSettings {
    idleMinutes: number;
    maxDays: number;
    lockoutFailures: number;
    lockoutMinutes: number;
}
export interface AccessOptions {
    settings?: () => SessionSettings;
    /** Current time for sessions and sign-in throttling; tests inject one. */
    clock?: () => Date;
    /** Hears of ended sessions, so open event streams close. */
    events?: EventBus;
    /** Bound of concurrent Argon2 verifications; tests make it small. */
    verifier?: { concurrency: number; queue: number };
}
const DEFAULT_SETTINGS: SessionSettings = { idleMinutes: 480, maxDays: 7, lockoutFailures: 10, lockoutMinutes: 15 };

/**
 * How a request was authenticated: by a session cookie (with that session's hash) or by HTTP Basic;
 * `credential` fingerprints the password hash it was authenticated with.
 */
export interface Principal { user: ManagedUser; session?: string; credential: string }
export type SignInResult = { user: ManagedUser } | { status: 401 | 429; error: string; retryAfter?: number };

/** Session-authenticated requests: the browser attaches the cookie on its own, so their writes need the UI header. */
const cookieRequests = new WeakSet<Request> ();

function sessionHash (token: string): string { return createHash ('sha256').update (token).digest ('hex'); }
/** Binds sessions to the password they were started with: a new password hash ends them, even if deleting them failed. */
export function credentialTag (passwordHash: string): string { return createHash ('sha256').update (passwordHash).digest ('hex').slice (0, 16); }
function cookie (req: Request, name: string): string | undefined {
    for (const part of (req.headers.cookie ?? '').split (';')) {
        const index = part.indexOf ('=');
        if (index >= 0 && part.slice (0, index).trim () === name) return part.slice (index + 1).trim ();
    }
    return undefined;
}
function basicCredentials (req: Request): { user: string; password: string } | undefined {
    const match = /^Basic ([A-Za-z0-9+/=]+)$/i.exec (req.headers.authorization ?? '');
    const decoded = match?.[1] ? Buffer.from (match[1], 'base64').toString ('utf8') : '';
    const colon = decoded.indexOf (':');
    return colon < 0 ? undefined : { user: decoded.slice (0, colon), password: decoded.slice (colon + 1) };
}
/** Requests of the web UI (and event streams) get a plain 401, never the browser's Basic-auth dialog. */
export function uiRequest (req: Request): boolean {
    return req.headers['x-requested-with'] === 'borg-webgui' || (req.headers.accept ?? '').includes ('text/event-stream');
}
function address (req: Request): string { return req.ip ?? req.socket.remoteAddress ?? ''; }

export class AccessControl {
    private principals = new WeakMap<Request, Principal> ();
    // HMAC(user, password) -> hash it was verified against. Holds no passwords; the key never leaves the process.
    private verified = new Map<string, { passwordHash: string; expires: number }> ();
    private verifiedKey = randomBytes (32);
    private throttle = new LoginThrottle (() => ({ failures: this.settings ().lockoutFailures, minutes: this.settings ().lockoutMinutes }));
    private gate: VerifierGate;
    /** Verified instead of a real hash for unknown or disabled users, so they take as long as wrong passwords. */
    private decoy?: Promise<string>;
    private prunedAt = 0;
    constructor (private store: ManagementStore, private state: StateStore, private options: AccessOptions = {}) {
        this.gate = new VerifierGate (options.verifier?.concurrency ?? VERIFY_CONCURRENCY, options.verifier?.queue ?? VERIFY_QUEUE);
    }

    private settings (): SessionSettings { return this.options.settings?.() ?? DEFAULT_SETTINGS; }
    /** A short idle time needs more frequent `last_seen` writes, or active sessions would expire. */
    private touchInterval (): number { return Math.min (TOUCH_INTERVAL_MS, this.settings ().idleMinutes * 30000); }
    private now (): Date { return this.options.clock?.() ?? new Date (); }
    /**
     * Basic authentication sends the password with every request. Re-running Argon2 (64 MiB, tens of
     * milliseconds) for every request is wasteful, so a successful verification is remembered for a few
     * minutes. A changed password hash or a disabled account invalidates it immediately.
     */
    private async verify (user: ManagedUser, password: string): Promise<boolean> {
        const digest = createHmac ('sha256', this.verifiedKey).update (user.id).update ('\0').update (password).digest ('base64');
        const cached = this.verified.get (digest);
        if (cached && cached.passwordHash === user.passwordHash && cached.expires > Date.now ()) return true;
        let verified = false;
        try { verified = await this.gate.run (() => argon2.verify (user.passwordHash, password)); }
        catch (error) { if (error instanceof VerifierBusy) throw error; /* Invalid hashes fail closed. */ }
        this.verified.delete (digest);
        if (verified) {
            const oldest = this.verified.size >= VERIFIED_MAX ? this.verified.keys ().next ().value : undefined;
            if (oldest !== undefined) this.verified.delete (oldest);
            this.verified.set (digest, { passwordHash: user.passwordHash, expires: Date.now () + VERIFIED_TTL_MS });
        }
        return verified;
    }
    /**
     * Checks a sign-in (form or Basic). Throttled attempts, and attempts beyond the Argon2 queue, are
     * rejected before Argon2 runs; failures and lockouts are audited under the attempted name, never with
     * the password.
     */
    private async checkPassword (name: string, password: string, from: string, method: 'password' | 'basic'): Promise<SignInResult> {
        // User IDs have at most 64 characters; longer names cannot match and must not fill memory or the audit log.
        const attempted = name.slice (0, 65);
        const now = this.now ().getTime ();
        const wait = this.throttle.begin (attempted, from, now);
        if (wait > 0) return { status: 429, error: 'Too many failed sign-ins; try again later', retryAfter: Math.ceil (wait / 1000) };
        try {
            const user = this.store.user (name);
            let verified = false;
            try {
                if (user?.enabled === true) verified = await this.verify (user, password);
                else {
                    const decoy = this.decoy ??= argon2.hash (randomBytes (16));
                    await this.gate.run (async () => argon2.verify (await decoy, password).catch (() => false));
                }
            } catch (error) {
                if (error instanceof VerifierBusy) return { status: 429, error: error.message, retryAfter: 1 };
                throw error;
            }
            // The account may have changed while Argon2 ran: a new password or a disabled account wins.
            const current = verified ? this.store.user (name) : undefined;
            if (current?.enabled === true && current.passwordHash === user?.passwordHash) {
                this.throttle.success (attempted, from);
                return { user: current };
            }
            const lockedUntil = this.throttle.failure (attempted, from, now);
            this.state.audit (attempted, 'session.failed', attempted, { address: from, method });
            if (lockedUntil !== undefined) this.state.audit (attempted, 'session.lockout', attempted, { address: from, until: new Date (lockedUntil).toISOString () });
            return { status: 401, error: 'Invalid user name or password' };
        } finally { this.throttle.end (attempted, from); }
    }
    /** The principal of a valid session cookie; an ended or invalid session is removed and its cookie cleared. */
    private sessionPrincipal (req: Request, res: Response): Principal | undefined {
        const token = cookie (req, SESSION_COOKIE);
        if (!token) return undefined;
        const idHash = sessionHash (token);
        const session = this.state.session (idHash);
        const now = this.now ().getTime ();
        const user = session && this.current (session, now) ? this.store.user (session.user) : undefined;
        if (!session || !user?.enabled || session.credential !== credentialTag (user.passwordHash)) {
            if (session) this.state.deleteSession (idHash);
            this.clearCookie (req, res);
            return undefined;
        }
        if (now - Date.parse (session.lastSeen) >= this.touchInterval ()) this.state.touchSession (idHash, new Date (now));
        return { user, session: idHash, credential: session.credential };
    }
    private current (session: Session, now: number): boolean {
        const { idleMinutes, maxDays } = this.settings ();
        return now < Date.parse (session.expires) && now < Date.parse (session.created) + maxDays * DAY_MS && now < Date.parse (session.lastSeen) + idleMinutes * 60000;
    }
    private clearCookie (req: Request, res: Response): void {
        res.clearCookie (SESSION_COOKIE, { httpOnly: true, sameSite: 'strict', path: '/', secure: req.secure });
    }

    /** Session cookie first, then HTTP Basic (for scripts). */
    authenticate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        const session = this.sessionPrincipal (req, res);
        if (session) {
            this.principals.set (req, session); cookieRequests.add (req); next (); return;
        }
        const credentials = basicCredentials (req);
        if (credentials) {
            const result = await this.checkPassword (credentials.user, credentials.password, address (req), 'basic');
            if ('user' in result) { this.principals.set (req, { user: result.user, credential: credentialTag (result.user.passwordHash) }); next (); return; }
            if (result.status === 429) {
                res.setHeader ('Retry-After', String (result.retryAfter));
                res.status (429).json ({ error: result.error }); return;
            }
        }
        if (!uiRequest (req)) res.setHeader ('WWW-Authenticate', 'Basic realm="borg-backup", charset="UTF-8"');
        res.status (401).json ({ error: 'Authentication required' });
    };
    /** Verifies the password and starts a session: a random cookie value, of which only a hash is stored. */
    async signIn (req: Request, res: Response, name: string, password: string): Promise<SignInResult> {
        const from = address (req);
        const result = await this.checkPassword (name, password, from, 'password');
        if (!('user' in result)) return result;
        const token = randomBytes (32).toString ('base64url');
        const now = this.now ();
        this.state.createSession ({ idHash: sessionHash (token), user: result.user.id, created: now.toISOString (), lastSeen: now.toISOString (),
            expires: new Date (now.getTime () + this.settings ().maxDays * DAY_MS).toISOString (), address: from,
            userAgent: (req.headers['user-agent'] ?? '').slice (0, 512), credential: credentialTag (result.user.passwordHash) });
        res.cookie (SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', path: '/', secure: req.secure });
        this.state.audit (result.user.id, 'session.login', result.user.id, { address: from });
        if (now.getTime () - this.prunedAt >= PRUNE_INTERVAL_MS) {
            this.prunedAt = now.getTime ();
            this.state.pruneSessions (now, new Date (now.getTime () - this.settings ().idleMinutes * 60000));
        }
        return result;
    }
    /** Ends the request's session, if it has one, and clears the cookie. */
    signOut (req: Request, res: Response): void {
        const principal = this.principals.get (req);
        if (principal?.session) {
            this.state.deleteSession (principal.session);
            this.state.audit (principal.user.id, 'session.logout', principal.user.id);
            this.options.events?.emit ({ type: 'revoked', session: principal.session });
        }
        this.clearCookie (req, res);
    }
    /**
     * Ends the sessions of `user`; when that user made the request `keep`, its own session continues,
     * bound to the password the user has now.
     */
    endSessions (user: string, keep?: Request): void {
        const current = keep ? this.principals.get (keep) : undefined;
        const kept = current?.user.id === user ? current.session : undefined;
        this.state.deleteUserSessions (user, kept);
        const account = this.store.user (user);
        if (kept !== undefined && account) this.state.bindSession (kept, credentialTag (account.passwordHash));
        this.options.events?.emit ({ type: 'revoked', user, keep: kept });
    }
    /** The session hash of a cookie-authenticated request. */
    session (req: Request): string | undefined { return this.principals.get (req)?.session; }
    /**
     * Whether an authenticated request still holds: its user is enabled with the same password and its
     * session (if any) current. Long-lived streams check it before sending.
     */
    stillValid (req: Request): boolean {
        const principal = this.principals.get (req);
        const user = principal && this.store.user (principal.user.id);
        if (!principal || user?.enabled !== true || credentialTag (user.passwordHash) !== principal.credential) return false;
        if (principal.session === undefined) return true;
        const session = this.state.session (principal.session);
        return session !== undefined && this.current (session, this.now ().getTime ());
    }
    principal (req: Request): ManagedUser {
        const principal = this.principals.get (req);
        if (!principal) throw Object.assign (Error ('Authentication required'), { status: 401 });
        return principal.user;
    }
    requireAdmin (req: Request): ManagedUser {
        const user = this.principal (req);
        if (!user.admin) throw Object.assign (Error ('Administrator access required'), { status: 403 });
        return user;
    }
    /** The source a destination belongs to now; unknown destinations only match `*` access. */
    sourceOf (destinationId: string): string | undefined { return this.store.sourceOf (destinationId)?.id; }
    /** Requires `level` on the source of a destination. */
    require (req: Request, destinationId: string, level: Exclude<AccessLevel, 'none'>): ManagedUser {
        const user = this.principal (req);
        if (!permits (user, this.sourceOf (destinationId), level)) throw Object.assign (Error ('Access denied'), { status: 403 });
        return user;
    }
    /** Sources the user has `level` on; null: all of them (administrators, `*`). */
    sourcesFor (user: ManagedUser, level: Exclude<AccessLevel, 'none'>): string[] | null {
        if (!user.enabled) return [];
        if (permits (user, undefined, level)) return null;
        return this.store.snapshot ().sources.filter (source => permits (user, source.id, level)).map (source => source.id);
    }
    /** Destinations whose jobs the user may see at `level`; null: all of them (administrators, `*`). */
    destinationsFor (user: ManagedUser, level: Exclude<AccessLevel, 'none'>): string[] | null {
        if (!user.enabled) return [];
        if (permits (user, undefined, level)) return null;
        return this.store.snapshot ().sources.filter (source => permits (user, source.id, level)).flatMap (source => source.destinations.map (destination => destination.id));
    }
    /** The source of a job: recorded with it, or that of its destination. */
    jobSource (job: Job): string | undefined { return job.sourceId ?? this.sourceOf (job.target); }
    /** Backups and index refreshes: browse; restores and downloads: the requester or restore; cleanups: restore; repository jobs: administrators. */
    mayView (user: ManagedUser, job: Job): boolean {
        if (job.kind === 'restore' || job.kind === 'download') return mayAccessRestore (user, job, this.jobSource (job));
        if (job.kind === 'cleanup') return permits (user, this.jobSource (job), 'restore');
        if (REPOSITORY_KINDS.includes (job.kind)) return user.enabled && user.admin;
        return permits (user, this.jobSource (job), 'browse');
    }
    /** Cancelling and reading the log: operate for backups and index refreshes, as `mayView` otherwise. */
    mayOperate (user: ManagedUser, job: Job): boolean {
        if (job.kind === 'backup' || job.kind === 'index') return permits (user, this.jobSource (job), 'operate');
        return this.mayView (user, job);
    }
}
/**
 * Writes must be JSON from this origin; that alone stops cross-site forms. Cookie-authenticated writes
 * and administration writes also need the UI header `X-Requested-With: borg-webgui`, which other sites
 * cannot send. The older `X-Borg-Admin: 1` is still accepted.
 */
export function protectMutation (req: Request, _res: Response, next: NextFunction): void {
    if (['GET', 'HEAD', 'OPTIONS'].includes (req.method)) { next (); return; }
    if (!req.is ('application/json')) { next (Object.assign (Error ('JSON content type required'), { status: 415 })); return; }
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') {
        next (Object.assign (Error ('Cross-origin writes are not allowed'), { status: 403 })); return;
    }
    const origin = req.headers.origin;
    if (origin && origin !== req.protocol + '://' + req.get ('host')) { next (Object.assign (Error ('Cross-origin writes are not allowed'), { status: 403 })); return; }
    const marked = req.headers['x-requested-with'] === 'borg-webgui' || req.headers['x-borg-admin'] === '1';
    const restore = /^\/restore\//i.test (req.path);
    const legacy = restore && req.headers['x-borg-webgui'] === '1';
    if (!marked && !legacy && (cookieRequests.has (req) || /^\/admin\//i.test (req.path) || (restore && site))) {
        next (Object.assign (Error ('Request header X-Requested-With: borg-webgui required'), { status: 403 })); return;
    }
    next ();
}
