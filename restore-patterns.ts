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
            patterns += '+pf:'+e.substring (0, index)+'\n';
        }
        if (index >= 0) {
            text     += 'dir! '+e+'\n';
            patterns += '+pf:'+e.substring (0, index)+'\n';
            patterns += '+pp:'+e+'\n';
        } else {
            text     += 'file '+e+'\n';
            patterns += '+pf:'+e+'\n';
        }
        lastpath = e;
    }
    // don't extract ANYTHING we haven't specifically added to the pattern
    // that includes directories (so don't recurse here)
    return { patterns: patterns + '!*\n', log: text };
}
