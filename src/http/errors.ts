import type { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';

/** body-parser's parse errors quote the body, which may hold a password: they get a fixed text. */
function parseFailure (error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'type' in error && error.type === 'entity.parse.failed';
}

/** Client errors (4xx) show their message; server errors only a fixed text, with the message in the server log. */
export function errorHandler (error: unknown, _req: Request, res: Response, next: NextFunction): void {
    if (error instanceof ZodError) { res.status (400).json ({ error: error.issues.map (issue => issue.path.join ('.') + ': ' + issue.message).join ('; ') }); return; }
    if (parseFailure (error)) {
        console.error ('Invalid JSON');
        if (res.headersSent) { next (Error ('Invalid JSON')); return; }
        res.status (400).json ({ error: 'Invalid JSON' });
        return;
    }
    console.error (error instanceof Error ? error.message : 'Request failed');
    if (res.headersSent) { next (error); return; }
    const status = typeof error === 'object' && error !== null && 'status' in error &&
        typeof error.status === 'number' && error.status >= 400 && error.status < 600 ? error.status : 500;
    if (status === 429) res.set ('Retry-After', '60');
    res.status (status).json ({ error: status < 500 && error instanceof Error ? error.message : 'Request failed' });
}
