import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Services } from '../../services.js';
import { recordDelivery, type DeliveryReport } from './delivery.js';

// Delivery results from Resend (owner, 2026-10-28). Resend signs each webhook with the Svix scheme: an HMAC-SHA256
// of "<svix-id>.<svix-timestamp>.<raw body>" with the endpoint's signing secret. The route sits outside the session,
// CSRF and Origin checks (it is server to server), so the signature is the only way in; a delivery older than five
// minutes is refused, and a delivery already handled changes nothing.

const TOLERANCE_SECONDS = 300;

export function verifySignature(secret: string, id: string, timestamp: string, signatures: string, body: Buffer, now: Date): boolean {
  if (!id || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(body).digest();
  return signatures.split(' ').some(part => {
    const [version, value] = part.split(',');
    if (version !== 'v1' || !value) return false;
    const given = Buffer.from(value, 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

const Event = z.object({
  type: z.string().max(60),
  data: z.object({
    email_id: z.string().max(100).optional(),
    to: z.array(z.string().max(254)).optional(),
    tags: z.record(z.string(), z.string()).optional(),
    bounce: z.object({ type: z.string().max(40).optional(), subType: z.string().max(40).optional(), message: z.string().optional() }).optional(),
  }).loose(),
}).loose();

const STATUS: Record<string, DeliveryReport['status']> = {
  'email.sent': 'sent',
  'email.delivery_delayed': 'delayed',
  'email.delivered': 'delivered',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
  'email.failed': 'failed',
  'email.suppressed': 'suppressed',
};

export function resendWebhook(services: Services) {
  return async (req: Request, res: Response): Promise<void> => {
    const secret = services.config.resendWebhookSecret;
    if (!secret) return void res.status(404).json({ error: { code: 'not_found', message: 'Not found.' } });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const id = req.get('svix-id') ?? '';
    if (!verifySignature(secret, id, req.get('svix-timestamp') ?? '', req.get('svix-signature') ?? '', body, services.now())) {
      return void res.status(401).json({ error: { code: 'webhook.signature', message: 'Bad signature.' } });
    }
    let event: z.infer<typeof Event>;
    try {
      event = Event.parse(JSON.parse(body.toString('utf8')));
    } catch {
      return void res.status(400).json({ error: { code: 'webhook.body', message: 'Unreadable event.' } });
    }
    const status = STATUS[event.type];
    const permanent = status === 'complained' || status === 'suppressed' || (status === 'bounced' && event.data.bounce?.type !== 'Transient');
    await recordDelivery(services, {
      eventId: id,
      status,
      messageId: event.data.tags?.message_id ?? null,
      providerId: event.data.email_id ?? null,
      detail: event.data.bounce?.message ?? null,
      block: permanent ? event.data.to ?? [] : [],
      blockReason: status === 'complained' ? 'complained' : 'bounced',
    });
    res.json({ ok: true });
  };
}
