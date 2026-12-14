import express from 'express';
import { z } from 'zod';
import { protectMutation } from '../auth/access-control';
import { publicUser } from '../config/management-schema';
import type { AccessControl } from '../auth/access-control';

const signInRequest = z.strictObject ({ user: z.string ().min (1).max (1024), password: z.string ().min (1).max (1024) });

/** Sign-in, the current user and sign-out for the web UI; scripts keep using HTTP Basic. */
export function sessionRoutes ({ access }: { access: AccessControl }): express.Router {
    const router = express.Router ();
    router.post ('/session', protectMutation, async (req, res) => {
        const input = signInRequest.safeParse (req.body);
        if (!input.success) return res.status (400).json ({ error: 'Expected a user name and password' });
        const result = await access.signIn (req, res, input.data.user, input.data.password);
        if ('user' in result) return res.json (publicUser (result.user));
        if (result.retryAfter !== undefined) res.setHeader ('Retry-After', String (result.retryAfter));
        return res.status (result.status).json ({ error: result.error });
    });
    router.get ('/session', access.authenticate, (req, res) => {
        res.setHeader ('Cache-Control', 'no-store');
        res.json (publicUser (access.principal (req)));
    });
    router.delete ('/session', access.authenticate, protectMutation, (req, res) => {
        z.strictObject ({}).parse (req.body);
        access.signOut (req, res);
        res.status (204).end ();
    });
    return router;
}
