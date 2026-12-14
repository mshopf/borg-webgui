import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { RequestHandler } from 'express';
import type { Config } from '../types';

/** Only the shell's exact import map may run inline. Preact sets individual CSS properties via the DOM. */
export function responsePolicy (config: () => Config): RequestHandler {
    const html = readFileSync (path.join (__dirname, '../../public/index.html'), 'utf8');
    const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec (html)?.[1];
    if (!map) throw Error ('Missing import map in public/index.html');
    const hash = createHash ('sha256').update (map.replaceAll ('\r\n', '\n')).digest ('base64');
    return (req, res, next) => {
        res.set ({
            'Content-Security-Policy': "default-src 'none'; script-src 'self' 'sha256-" + hash + "'; script-src-attr 'none'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'no-referrer',
            'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'Cross-Origin-Opener-Policy': 'same-origin'
        });
        const age = config ().hsts_max_age;
        if (req.secure && age) res.set ('Strict-Transport-Security', 'max-age=' + String (age));
        if (/^\/(?:api|log|metrics)(?:\/|$)/i.test (req.path)) {
            res.vary ('Authorization').vary ('Cookie');
            res.set ('Cache-Control', 'private, no-store');
        } else if (req.path === '/' || req.path.endsWith ('.html')) res.set ('Cache-Control', 'private, no-store');
        next ();
    };
}
