import { Router } from 'express';
import type { Config } from '../../config/env.js';
import { noStore } from '../../http/basics.js';
import { limiter } from '../../http/rate-limit.js';
import { safeEqual } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import type { Services } from '../../services.js';
import { codeHash } from '../auth/totp.js';

// One-click unsubscribe from announcements (owner, 2026-12-01; RFC 8058, which Gmail and Yahoo expect). The link
// carries the member's id and an HMAC, so it works without signing in and can do one thing only: turn announcements
// off. It never expires. Mail programs POST to it (no cookie, no CSRF token, a form body that is ignored). Opening it
// changes nothing, because mail scanners open links: it goes to the page with the button.

type Keys = Pick<Config, 'dataEncryptionKey'>;
const signature = (config: Keys, userId: string) => codeHash(config.dataEncryptionKey, 'unsubscribe-announcements', userId);

export const unsubscribeToken = (config: Keys, userId: number): string => `${userId}.${signature(config, String(userId)).toString('base64url')}`;

export const unsubscribeUrl = (config: Pick<Config, 'dataEncryptionKey' | 'publicOrigin'>, userId: number): string =>
  `${config.publicOrigin}/api/email/unsubscribe?t=${encodeURIComponent(unsubscribeToken(config, userId))}`;

function readToken(config: Keys, token: unknown): number | null {
  const match = typeof token === 'string' ? /^([1-9]\d{0,14})\.([A-Za-z0-9_-]{43})$/.exec(token) : null;
  if (!match) return null;
  return safeEqual(Buffer.from(match[2]!, 'base64url'), signature(config, match[1]!)) ? Number(match[1]) : null;
}

export function unsubscribeRouter(services: Services): Router {
  const { config, pool } = services;
  const router = Router();
  router.use(noStore);
  router.use(limiter(pool, { name: 'unsubscribe-ip', windowMs: 60_000, limit: 300 }));

  router.get('/', (req, res) => {
    res.redirect(302, `/unsubscribe#t=${encodeURIComponent(typeof req.query.t === 'string' ? req.query.t : '')}`);
  });

  router.post('/', async (req, res) => {
    const userId = readToken(config, req.query.t);
    if (userId === null) throw new AppError(400, 'email.unsubscribe_link', 'This unsubscribe link is not complete. Open it again from the email.');
    await pool.query(
      `INSERT INTO email_preferences (user_id, announcements) SELECT id, false FROM users WHERE id = $1
       ON CONFLICT (user_id) DO UPDATE SET announcements = false, updated_at = now()`,
      [userId],
    );
    res.json({ ok: true });
  });

  return router;
}
