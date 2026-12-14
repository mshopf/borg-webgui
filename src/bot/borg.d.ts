/** Command construction shared with the standalone JavaScript indexer. */
export class Borg {
    constructor (version: string);
    readonly major: 1 | 2;
    readonly version: string;
    static detect (): Borg;
    command (repo: string, args: string[]): string[];
    archiveArgs (repo: string, name: string, args: string[]): string[];
    selectionArgs (repo: string, backup: string, key: string, args: string[]): string[];
}
export const borg1: Borg;
