import { maybeOne } from '../../db/sql.js';
import { withTransaction } from '../../db/tx.js';
import type { Services } from '../../services.js';

// What a mail provider reported about one email (Resend's webhook, Amazon SES's events). Both end here, so each event
// counts once and an email's status never moves back, whichever provider sends.
export interface DeliveryReport {
  // Identifies the provider's event, so a retry or replay changes nothing (at most 100 characters).
  eventId: string;
  // Undefined: an event that changes nothing (kept only so a replay is known).
  status?: 'sent' | 'delayed' | 'delivered' | 'bounced' | 'complained' | 'failed' | 'suppressed' | undefined;
  // Our email_messages id (the message_id tag), if the event carries it.
  messageId: string | null;
  providerId: string | null;
  detail: string | null;
  // Addresses that must get no more email.
  block: string[];
  blockReason: 'bounced' | 'complained';
  // A temporary bounce (for example an auto-reply) does not undo an email already delivered.
  onlyBeforeDelivered?: boolean;
}

// A later event never moves a message back (events can arrive out of order).
const ORDER = `ARRAY['queued', 'sent', 'delayed', 'delivered', 'failed', 'suppressed', 'bounced', 'complained']`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function recordDelivery(services: Pick<Services, 'pool'>, r: DeliveryReport): Promise<void> {
  await withTransaction(services.pool, async db => {
    const fresh = await maybeOne(db, 'INSERT INTO email_webhook_events (id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id', [r.eventId.slice(0, 100)]);
    if (!fresh || !r.status) return;
    const detail = r.detail?.slice(0, 500) ?? null;
    await db.query(
      `UPDATE email_messages SET status = $3, provider_id = coalesce($2, provider_id), detail = coalesce($4, detail), updated_at = now()
       WHERE (id = $1::uuid OR ($1::uuid IS NULL AND provider_id = $2))
         AND array_position(${ORDER}, status) <= array_position(${ORDER}, $3::text)
         AND (NOT $5::boolean OR status IN ('queued', 'sent', 'delayed'))`,
      [r.messageId && UUID.test(r.messageId) ? r.messageId : null, r.providerId, r.status, detail, r.onlyBeforeDelivered ?? false],
    );
    for (const to of r.block) {
      await db.query(
        `INSERT INTO email_suppressions (email, reason, detail) VALUES (lower($1), $2, $3) ON CONFLICT (email) DO NOTHING`,
        [to.trim(), r.blockReason, detail],
      );
    }
  });
}
