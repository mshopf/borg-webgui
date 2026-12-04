import express from 'express';

/**
 * Addresses of the pages the single-page UI replaced: the restore browser (`/listing.html?backup=ID`)
 * and the sign-in page (its `next` target is kept, so pages outside the UI return after signing in).
 */
export function pageRoutes (): express.Router {
    const router = express.Router ();
    router.get ('/listing.html', (req, res) => {
        const backup = typeof req.query.backup === 'string' ? req.query.backup : '';
        const mode = req.query.view === 'archive' ? '?mode=one' : '';
        res.redirect (302, '/#/restore' + (backup ? '/' + encodeURIComponent (backup) : '') + mode);
    });
    router.get ('/login.html', (req, res) => {
        const next = typeof req.query.next === 'string' ? req.query.next : '';
        res.redirect (302, next ? '/?next=' + encodeURIComponent (next) : '/');
    });
    return router;
}
