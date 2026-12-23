import path from 'node:path';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { pendingMigrations } from './db/migrate.js';
import { noStore, requestId, requestLog, sameOriginJson, securityHeaders } from './http/basics.js';
import { errorHandler } from './http/errors.js';
import { limiter } from './http/rate-limit.js';
import { notFound } from './lib/errors.js';
import { MAINTENANCE_MESSAGE, maintenanceMode } from './lib/maintenance.js';
import { WEB_DIR } from './lib/paths.js';
import { adminRouter } from './modules/admin/routes.js';
import { csrfProtection, loadSession } from './modules/auth/middleware.js';
import { authRouter } from './modules/auth/routes.js';
import { chatRouter } from './modules/chat/routes.js';
import { unsubscribeRouter } from './modules/email/unsubscribe.js';
import { resendWebhook } from './modules/email/webhook.js';
import { livePayWebhook, obPayWebhook } from './modules/payments/provider.js';
import { metaRouter, referenceRouter } from './modules/countries/routes.js';
import { paymentsRouter } from './modules/payments/routes.js';
import { referralsRouter } from './modules/referrals/routes.js';
import { tasksRouter } from './modules/tasks/routes.js';
import { meRouter } from './modules/users/routes.js';
import { clientPaymentsRouter, vouchersRouter } from './modules/vouchers/routes.js';
import { supportRouter } from './modules/support/routes.js';
import { ebooksRouter } from './modules/ebooks/routes.js';
import { videosRouter } from './modules/videos/routes.js';
import { aviatorRouter } from './modules/aviator/routes.js';
import { tipsRouter } from './modules/tips/routes.js';
import { shopRouter } from './modules/shop/routes.js';
import { walletRouter } from './modules/wallet/routes.js';
import { LocalProductFiles } from './providers/product-files.js';
import { receiptsRouter } from './modules/receipts/routes.js';
import type { Services } from './services.js';

// Paths relative to the /api router.
const AVIATOR_POLLS = new Set(['/aviator/game/state', '/aviator/game/history']);
const isAviatorPoll = (req: Request) => req.method === 'GET' && AVIATOR_POLLS.has(req.path);

export function createApp(services: Services): express.Express {
  const { config, logger, pool } = services;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(requestId());
  app.use(requestLog(logger));
  app.use(securityHeaders(config));

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/readyz', async (_req, res) => {
    try {
      const pending = await pendingMigrations(pool);
      if (pending.length > 0) return void res.status(503).json({ status: 'pending_migrations' });
      res.json({ status: 'ready', mode: config.appMode });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  // Planned maintenance (lib/maintenance.ts): the API answers 503; in "api" the webhooks still work so payments
  // already at LivePay finish; in "full" nothing gets through. Health checks always answer.
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    const mode = maintenanceMode();
    if (mode === 'off') return next();
    if (mode === 'api' && req.method === 'POST' && req.path.startsWith('/webhooks/')) return next();
    res.set('Retry-After', '600');
    res.status(503).json({ error: { code: 'maintenance', message: MAINTENANCE_MESSAGE } });
  });

  // Server to server: Resend reports email delivery. Outside the session, CSRF and Origin checks; the signature on
  // the raw body is checked instead (modules/email/webhook.ts).
  app.post('/api/webhooks/resend', express.raw({ type: () => true, limit: '256kb' }), resendWebhook(services));
  // Server to server: LivePay reports payment results (modules/payments/provider.ts). Signature only; it moves no money
  // by itself, it reads the status back from LivePay.
  app.post('/api/webhooks/livepay', express.raw({ type: () => true, limit: '64kb' }), livePayWebhook(services));
  // ObPay (owner, 2026-12-08) the same way: the HMAC of the raw body, then a status read.
  app.post('/api/webhooks/obpay', express.raw({ type: () => true, limit: '64kb' }), obPayWebhook(services));

  // Mail programs unsubscribe members with a signed link, outside the session, CSRF and Origin checks
  // (modules/email/unsubscribe.ts).
  app.use('/api/email/unsubscribe', unsubscribeRouter(services));

  // Local development and tests only: signed links to shop files on disk (on AWS the links point at S3).
  if (services.productFiles instanceof LocalProductFiles) app.use('/api/product-files', services.productFiles.router());

  const api = Router();
  api.use(noStore);
  api.use(sameOriginJson(config));
  api.use(express.json({ limit: '32kb', type: 'application/json' }));
  // The Aviator screen reads the game state about 2.5 times a second. Mobile networks put many members behind one
  // address, so those reads are left out of the per-address count (owner, 2026-11-30: about 400 new members a day)
  // and limited per member in the Aviator router instead, without a database write per read.
  api.use(limiter(pool, { name: 'api-ip', windowMs: 60_000, limit: 300, skip: isAviatorPoll }));
  api.use(loadSession(services));
  api.use(csrfProtection());
  api.use('/auth', authRouter(services));
  api.use('/me', meRouter(services));
  api.use('/reference', referenceRouter(services));
  api.use('/meta', metaRouter(services));
  api.use('/admin', adminRouter(services));
  api.use('/wallet', walletRouter(services));
  api.use('/payments', paymentsRouter(services));
  api.use('/referrals', referralsRouter(services));
  api.use('/team', referralsRouter(services));
  api.use('/tasks', tasksRouter(services));
  api.use('/vouchers', vouchersRouter(services));
  api.use('/client-payments', clientPaymentsRouter(services));
  api.use('/chat', chatRouter(services));
  api.use('/support', supportRouter(services));
  api.use('/ebooks', ebooksRouter(services));
  api.use('/videos', videosRouter(services));
  api.use('/tips', tipsRouter(services));
  api.use('/aviator', aviatorRouter(services));
  api.use('/shop', shopRouter(services));
  api.use('/receipts', receiptsRouter(services));
  api.use((_req: Request, _res: Response, next: NextFunction) => next(notFound('api.not_found', 'API endpoint not found.')));
  app.use('/api', api);

  // Clean page addresses (owner, 2026-11-08): /register serves register.html, and an old /register.html link moves to
  // /register with its query (?ref=...) kept. On AWS, CloudFront does the same for the public pages (cdn.tf).
  app.use((req: Request, res: Response, next: NextFunction) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !req.path.endsWith('.html')) return next();
    // One leading slash only, so a path like //other.site/x.html can never become a link to another site.
    const clean = req.path.replace(/^\/+/, '/').replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '');
    const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    res.redirect(301, `${clean || '/'}${query}`);
  });

  // Staff pages are static, but only staff sessions may load them (defence in depth; the API checks too).
  app.use('/admin', loadSession(services), (req: Request, res: Response, next: NextFunction) => {
    if (req.auth?.isStaff) return next();
    res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
  });
  app.use(
    express.static(WEB_DIR, {
      extensions: ['html'],
      index: 'index.html',
      dotfiles: 'ignore',
      setHeaders: res => res.setHeader('Cache-Control', 'no-cache'),
    }),
  );
  app.use((req: Request, res: Response) => {
    if (req.method === 'GET' && req.accepts('html')) return void res.status(404).sendFile(path.join(WEB_DIR, '404.html'));
    res.status(404).json({ error: { code: 'not_found', message: 'Not found.' } });
  });
  app.use(errorHandler(logger));
  return app;
}
