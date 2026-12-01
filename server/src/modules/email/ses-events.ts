import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Services } from '../../services.js';
import { recordDelivery, type DeliveryReport } from './delivery.js';

// Delivery events from Amazon SES (owner, 2026-12-01). The SES configuration set publishes them to an SNS topic, SNS
// puts them on the mail-events queue as they are (raw delivery) and the jobs function applies them here. Only that
// topic may write to the queue, and only our configuration set to the topic, so there is no signature to check.
// Addresses are never logged.

const Recipient = z.object({ emailAddress: z.string().max(400), diagnosticCode: z.string().optional() }).loose();
const Event = z.object({
  eventType: z.string().max(60),
  mail: z.object({
    messageId: z.string().min(1).max(100),
    tags: z.record(z.string(), z.array(z.string())).optional(),
  }).loose(),
  bounce: z.object({
    bounceType: z.string().max(40), bounceSubType: z.string().max(60).optional(),
    feedbackId: z.string().optional(), bouncedRecipients: z.array(Recipient),
  }).loose().optional(),
  complaint: z.object({
    complaintFeedbackType: z.string().nullish(), complaintSubType: z.string().nullish(),
    feedbackId: z.string().optional(), complainedRecipients: z.array(Recipient),
  }).loose().optional(),
  deliveryDelay: z.object({ delayType: z.string().optional(), timestamp: z.string().optional() }).loose().optional(),
  reject: z.object({ reason: z.string().optional() }).loose().optional(),
}).loose();
type SesEvent = z.infer<typeof Event>;

// SES may give the address as "Name" <address>.
const address = (value: string) => (/<([^<>]+)>\s*$/.exec(value)?.[1] ?? value).trim().toLowerCase();
const addresses = (list: z.infer<typeof Recipient>[]) => list.map(r => address(r.emailAddress)).filter(a => a.length > 0 && a.length <= 254);
const ON_LIST = 'OnAccountSuppressionList';

export function toReport(event: SesEvent): DeliveryReport {
  const { mail, bounce, complaint } = event;
  const once = bounce?.feedbackId ?? complaint?.feedbackId ?? event.deliveryDelay?.timestamp ?? '';
  const report: DeliveryReport = {
    eventId: `ses:${createHash('sha256').update(`${mail.messageId}|${event.eventType}|${once}`).digest('hex')}`,
    messageId: mail.tags?.message_id?.[0] ?? null,
    providerId: mail.messageId,
    detail: null,
    block: [],
    blockReason: 'bounced',
  };
  if (event.eventType === 'Send') return { ...report, status: 'sent' };
  if (event.eventType === 'Delivery') return { ...report, status: 'delivered' };
  if (event.eventType === 'DeliveryDelay') return { ...report, status: 'delayed', detail: event.deliveryDelay?.delayType ?? null };
  if (event.eventType === 'Reject') return { ...report, status: 'failed', detail: event.reject?.reason ?? null };
  if (event.eventType === 'Bounce' && bounce) {
    const permanent = bounce.bounceType === 'Permanent';
    const detail = bounce.bouncedRecipients[0]?.diagnosticCode ?? `${bounce.bounceType} ${bounce.bounceSubType ?? ''}`.trim();
    return {
      ...report, detail, status: permanent && bounce.bounceSubType === ON_LIST ? 'suppressed' : 'bounced',
      block: permanent ? addresses(bounce.bouncedRecipients) : [], onlyBeforeDelivered: !permanent,
    };
  }
  // "not-spam": the reader moved the email out of the spam folder.
  if (event.eventType === 'Complaint' && complaint && complaint.complaintFeedbackType !== 'not-spam') {
    return {
      ...report, detail: complaint.complaintFeedbackType ?? null, status: complaint.complaintSubType === ON_LIST ? 'suppressed' : 'complained',
      block: addresses(complaint.complainedRecipients), blockReason: 'complained',
    };
  }
  return report;
}

// Returns the records to retry; after five failures SQS moves a record to the dead-letter queue, which raises an alarm.
export async function applySesEvents(services: Pick<Services, 'pool' | 'logger'>, records: { messageId: string; body: string }[]): Promise<{ itemIdentifier: string }[]> {
  const failures: { itemIdentifier: string }[] = [];
  for (const record of records) {
    try {
      // SES writes this once, when the topic is connected.
      if (record.body.startsWith('Successfully validated SNS topic')) continue;
      await recordDelivery(services, toReport(Event.parse(JSON.parse(record.body))));
    } catch (err) {
      // The error's text could quote the event (an address), so only its kind is logged.
      services.logger.error({ reason: err instanceof Error ? err.name : 'unknown', messageId: record.messageId }, 'SES event not applied; will retry');
      failures.push({ itemIdentifier: record.messageId });
    }
  }
  return failures;
}
