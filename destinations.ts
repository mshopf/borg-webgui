import path from 'node:path';
import type { BackupSchedule, Credential, Hook, ManagementDocument, Origin, Retention, Source } from './management-schema';
import type { IndexFormat } from './index/types';

/** A credential as a job uses it; `passphrase` is only filled in when the job is queued. */
export interface CredentialPlan { id: string; name: string; sshIdentityFile?: string; passphrase?: string }
export interface RepositoryPlan {
    id: string;
    name: string;
    location: string;
    borgId?: string;
    /** Compact after pruning. */
    compact: boolean;
    credential?: CredentialPlan;
}
/**
 * Everything a job of one destination needs, flattened from its source, repository and credentials.
 * Jobs keep the plan they were queued with, so later edits cannot redirect them.
 */
export interface DestinationPlan {
    id: string;
    name: string;
    enabled: boolean;
    schedule: BackupSchedule;
    timeoutMinutes: number;
    index: boolean;
    indexFile?: string;
    /** Index formats the index stage keeps (absent: bOt only; see {@link indexFormatsOf}). */
    indexFormats?: IndexFormat[];
    /** The format restore views read (absent: bOt; see {@link servedIndexOf}). */
    servedIndex?: IndexFormat;
    sourceId: string;
    sourceName: string;
    origin: Origin;
    paths: string[];
    templates: Source['exclude']['templates'];
    /** The source's patterns followed by the destination's own. */
    exclusions: string[];
    oneFileSystem: boolean;
    excludeCaches: boolean;
    /** Commands before and after `borg create`, on the source host. */
    hooks: { before: Hook | null; after: Hook | null };
    /** Absent for external sources. */
    retention?: Retention;
    compression?: string;
    /** The source's restore directory (exclusion of restore output). */
    restoreDirectory: string;
    /** Requests extract below here: `DIRECTORY/DESTINATION` for backed-up sources, `DIRECTORY` for external ones (as legacy trees did). */
    restoreRoot: string;
    extractArgs: string[];
    repository: RepositoryPlan;
    /** SSH identity for pulling from the source host. */
    originCredential?: CredentialPlan;
}

function credentialPlan (credentials: readonly Credential[], id: string | undefined): CredentialPlan | undefined {
    const credential = credentials.find (item => item.id === id);
    if (!credential) return undefined;
    const plan: CredentialPlan = { id: credential.id, name: credential.name };
    if (credential.sshIdentityFile !== undefined) plan.sshIdentityFile = credential.sshIdentityFile;
    return plan;
}
export function repositoryPlan (document: ManagementDocument, id: string): RepositoryPlan | undefined {
    const repository = document.repositories.find (item => item.id === id);
    if (!repository) return undefined;
    const plan: RepositoryPlan = { id: repository.id, name: repository.name, location: repository.location, compact: repository.maintenance.compact === 'after-prune' };
    if (repository.borgId !== undefined) plan.borgId = repository.borgId;
    const credential = credentialPlan (document.credentials, repository.credential);
    if (credential) plan.credential = credential;
    return plan;
}
export function destinationPlans (document: ManagementDocument): DestinationPlan[] {
    const plans: DestinationPlan[] = [];
    for (const source of document.sources) {
        for (const destination of source.destinations) {
            const repository = repositoryPlan (document, destination.repository);
            if (!repository) continue;
            const plan: DestinationPlan = {
                id: destination.id, name: destination.name, enabled: destination.enabled, schedule: destination.schedule,
                timeoutMinutes: destination.timeoutMinutes, index: destination.index, sourceId: source.id, sourceName: source.name,
                origin: source.origin, paths: source.paths, templates: source.exclude.templates,
                exclusions: [...source.exclude.patterns, ...destination.extraPatterns],
                oneFileSystem: source.options.oneFileSystem, excludeCaches: source.options.excludeCaches, hooks: source.hooks,
                restoreDirectory: source.restore.directory,
                restoreRoot: path.resolve (source.restore.directory, source.origin.type === 'external' ? '' : destination.id),
                extractArgs: source.restore.extractArgs, repository
            };
            if (destination.indexFile !== undefined) plan.indexFile = destination.indexFile;
            if (destination.indexFormats !== undefined) plan.indexFormats = [...destination.indexFormats];
            if (destination.servedIndex !== undefined) plan.servedIndex = destination.servedIndex;
            if (destination.retention !== undefined) plan.retention = destination.retention;
            if (destination.compression !== undefined) plan.compression = destination.compression;
            const originCredential = source.origin.type === 'ssh-pull' ? credentialPlan (document.credentials, source.origin.credential) : undefined;
            if (originCredential) plan.originCredential = originCredential;
            plans.push (plan);
        }
    }
    return plans;
}
/** The index formats a destination keeps: always bOt, plus SQLite in shadow mode. */
export function indexFormatsOf (plan: Pick<DestinationPlan, 'indexFormats'>): IndexFormat[] {
    return plan.indexFormats ?? ['bot'];
}
/** The format restore views of a destination read. */
export function servedIndexOf (plan: Pick<DestinationPlan, 'servedIndex'>): IndexFormat {
    return plan.servedIndex ?? 'bot';
}
/** Runs on its schedule: enabled, and not an external destination without a restore index (which has nothing to run). */
export function scheduled (plan: Pick<DestinationPlan, 'enabled' | 'origin' | 'index'>): boolean {
    return plan.enabled && (plan.origin.type !== 'external' || plan.index);
}
export function destinationPlan (document: ManagementDocument, id: string): DestinationPlan | undefined {
    return destinationPlans (document).find (plan => plan.id === id);
}
/** A copy of the plan with the passphrase of its repository credential; the SSH credential of a source only needs its key file. */
export function withSecrets<T extends { credential?: CredentialPlan; repository?: RepositoryPlan }> (plan: T, passphrase: (id: string) => string | undefined): T {
    const fill = (credential: CredentialPlan | undefined): CredentialPlan | undefined => {
        if (!credential) return undefined;
        const secret = passphrase (credential.id);
        return secret === undefined ? { ...credential } : { ...credential, passphrase: secret };
    };
    const copy = structuredClone (plan);
    if (copy.credential) copy.credential = fill (copy.credential);
    if (copy.repository?.credential) copy.repository.credential = fill (copy.repository.credential);
    return copy;
}

const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** "daily 03:00", "Mon, Thu 03:00, 15:00", "monthly on 1, 15 at 03:00" — with the timezone. */
export function scheduleSummary (schedule: BackupSchedule): string {
    const times = [...new Set (schedule.times)].sort ().join (', ');
    const zone = ' (' + schedule.timezone + ')';
    if (schedule.frequency === 'weekly') {
        const days = [...new Set (schedule.weekdays)].sort ((a, b) => a - b);
        return (days.length === 7 ? 'daily' : days.map (day => weekdays[day - 1]).join (', ')) + ' ' + times + zone;
    }
    if (schedule.frequency === 'monthly') return 'monthly on ' + [...new Set (schedule.monthdays)].sort ((a, b) => a - b).join (', ') + ' at ' + times + zone;
    return 'daily ' + times + zone;
}
