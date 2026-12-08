// Histories of tree entries: `a` lists the archives that contain an entry, ascending; a negative number
// marks an archive where a new version starts (directories mark every archive, their content is not compared).

/** Consecutive archives with the same version of an entry; `from` and `to` are archive indexes, inclusive. */
export interface Segment { from: number; to: number; version: number }

/**
 * Presence runs of an entry. A gap starts a new segment of the same version: only a negative entry marks a
 * change. Files also start a new segment with every version; directories only after a gap.
 */
export function segments (history: readonly number[] | undefined, directory: boolean): Segment[] {
    const result: Segment[] = [];
    let version = -1;
    for (const value of history ?? []) {
        const index = Math.abs (value);
        const last = result.at (-1);
        const changed = value < 0 || !last;
        if (changed) version++;
        if (last && last.to === index - 1 && (directory || !changed)) last.to = index;
        else result.push ({ from: index, to: index, version });
    }
    return result;
}
export function present (history: readonly number[] | undefined, index: number): boolean {
    return history?.some (value => Math.abs (value) === index) ?? false;
}
/** Number of different versions of a file. */
export function versions (history: readonly number[] | undefined): number {
    return segments (history, false).reduce ((last, segment) => Math.max (last, segment.version + 1), 0);
}
export function lastArchive (history: readonly number[] | undefined): number | undefined {
    const last = history?.at (-1);
    return last === undefined ? undefined : Math.abs (last);
}
/** Whether `index` holds the newest version, the one the size and modification time describe. */
export function inLatestVersion (history: readonly number[] | undefined, index: number): boolean {
    const all = segments (history, false);
    const latest = all.at (-1);
    return latest !== undefined && all.some (segment => segment.version === latest.version && segment.from <= index && index <= segment.to);
}
