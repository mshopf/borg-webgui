// Access levels as the server applies them (docs/api.md, "Access levels"), for what the UI offers. No DOM.
import type { AccessLevel, Job, User } from './types.js';

export const LEVELS: readonly AccessLevel[] = ['none', 'browse', 'restore', 'operate'];
const rank = (level: AccessLevel | undefined): number => level === undefined ? 0 : LEVELS.indexOf (level);
export function atLeast (level: AccessLevel, wanted: AccessLevel): boolean { return rank (level) >= rank (wanted); }
export function higher (a: AccessLevel, b: AccessLevel): AccessLevel { return rank (a) >= rank (b) ? a : b; }

/** The entry for one key of an access map; source IDs such as "constructor" must not reach Object.prototype. */
export function entry (access: Record<string, AccessLevel>, key: string): AccessLevel {
    return Object.hasOwn (access, key) ? access[key] ?? 'none' : 'none';
}
/** The user's level on a source: the higher of its own entry and `*`; administrators operate everything. */
export function levelOf (user: User, sourceId: string | undefined): AccessLevel {
    if (!user.enabled) return 'none';
    if (user.admin) return 'operate';
    return higher (sourceId === undefined ? 'none' : entry (user.access, sourceId), entry (user.access, '*'));
}
/** The highest level the user has anywhere. */
export function bestLevel (user: User): AccessLevel {
    if (user.admin) return 'operate';
    return Object.values (user.access).reduce<AccessLevel> ((best, level) => higher (best, level), 'none');
}
/** Whether the user may cancel the job and read its log (events carry jobs without `canOperate`). */
export function mayOperate (user: User, job: Job): boolean {
    if (user.admin) return true;
    switch (job.kind) {
    case 'initialize': case 'check': case 'compact': return false;
    case 'restore': case 'download': return job.requestedBy === user.id || atLeast (levelOf (user, job.sourceId), 'restore');
    case 'cleanup': return atLeast (levelOf (user, job.sourceId), 'restore');
    case 'backup': case 'index': return atLeast (levelOf (user, job.sourceId), 'operate');
    }
}
