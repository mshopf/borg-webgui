/** Whitespace as Python's str.isspace () sees it: also the separators U+001C to U+001F and U+0085. */
function pythonSpace (char: string): boolean {
    const code = char.codePointAt (0) ?? 0;
    return /\s/.test (char) || (code >= 0x1c && code <= 0x1f) || code === 0x85;
}
/**
 * Borg strips trailing whitespace from pattern-file lines, and `\n` or `\r` end a line: a path with
 * either becomes an exact regular expression with every other character escaped.
 */
function needsRegex (path: string): boolean { return path.includes ('\n') || path.includes ('\r') || pythonSpace (path.at (-1) ?? ''); }
function regexEscape (path: string): string {
    return [...path].map (char => /[A-Za-z0-9_/]/.test (char) ? char : '\\U' + (char.codePointAt (0) ?? 0).toString (16).padStart (8, '0')).join ('');
}
/** Includes `path` itself (`pf:`), or with everything below it (`pp:`). */
function include (path: string, recursive: boolean): string {
    if (!needsRegex (path)) return (recursive ? '+pp:' : '+pf:') + path + '\n';
    const bare = recursive ? path.replace (/\/+$/, '') : path;
    return '+re:^' + regexEscape (bare) + (recursive ? '(?:/|$)' : '$') + '\n';
}

/**
 * Borg patterns for a selection (paths without a leading slash, `dir/` for a whole directory): every parent
 * directory (`+pf:`), each file (`+pf:`) or directory with its contents (`+pp:`), and nothing else. `log`
 * lists what is selected, for the restore log.
 */
export function restorePatterns (list: readonly string[]): { patterns: string; log: string } {
    let patterns = '', text = '';
    let lastpath = '';
    for (const e of list) {
        // get all paths elements
        let index = 0;
        for (; index >= 0 && index < e.length-1; index = e.indexOf ('/', index+1)) {
            if (lastpath.substring (0, index) !== e.substring (0, index)) {
                break;      // found unwalked directory part
            }
        }
        // walk remaining directory parts
        for (; index >= 0 && index < e.length-1; index = e.indexOf ('/', index+1)) {
            text     += 'dir  '+e.substring (0, index)+'\n';
            patterns += include (e.substring (0, index), false);
        }
        if (index >= 0) {
            text     += 'dir! '+e+'\n';
            patterns += include (e.substring (0, index), false);
            patterns += include (e, true);
        } else {
            text     += 'file '+e+'\n';
            patterns += include (e, false);
        }
        lastpath = e;
    }
    // don't extract ANYTHING we haven't specifically added to the pattern
    // that includes directories (so don't recurse here)
    return { patterns: patterns + '!*\n', log: text };
}
