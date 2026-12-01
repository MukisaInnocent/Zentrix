import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { handler as jobsHandler } from '../../src/lambda/jobs.js';
import { applySesEvents } from '../../src/modules/email/ses-events.js';
import { sendEmail } from '../../src/modules/email/send.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { createStaff, loginStaff } from '../helpers/factories.js';

// Delivery events from Amazon SES (owner, 2026-12-01): SES -> SNS -> SQS -> the jobs function.
let app: TestApp;
/* eslint-disable @typescript-eslint/no-explicit-any */
type Body = Record<string, any>;

beforeAll(async () => {
  app = await startTestApp({});
});
afterEach(() => {
  delete process.env.MAINTENANCE_MODE;
});
afterAll(async () => {
  await app.close();
});

async function newEmail() {
  const to = `s_${randomUUID().slice(0, 8)}@zentrix.test`;
  await sendEmail(app.services, { to, kind: 'staff_test', category: 'account', subject: 's', heading: 'h', paragraphs: [] });
  const { rows } = await app.owner.query<{ id: string }>('SELECT id FROM email_messages WHERE recipient = $1', [to]);
  return { to, id: rows[0]!.id, ses: `0102${randomUUID()}` };
}
type Email = Awaited<ReturnType<typeof newEmail>>;
const event = (e: Email, eventType: string, extra: Body = {}): Body => ({
  eventType, mail: { timestamp: new Date().toISOString(), messageId: e.ses, destination: [e.to], tags: { message_id: [e.id], 'ses:from-domain': ['pexerearn.com'] } }, ...extra,
});
const bounce = (e: Email, bounceType: string, bounceSubType = 'General', address = e.to) => event(e, 'Bounce', {
  bounce: { bounceType, bounceSubType, feedbackId: randomUUID(), timestamp: new Date().toISOString(), bouncedRecipients: [{ emailAddress: address, action: 'failed', status: '5.1.1', diagnosticCode: 'smtp; 550 5.1.1 user unknown' }] },
});
const complaint = (e: Email, extra: Body = {}) => event(e, 'Complaint', {
  complaint: { feedbackId: randomUUID(), timestamp: new Date().toISOString(), complainedRecipients: [{ emailAddress: e.to }], ...extra },
});
const record = (body: unknown) => ({ messageId: randomUUID(), body: typeof body === 'string' ? body : JSON.stringify(body) });
const deliver = (...bodies: unknown[]) => applySesEvents(app.services, bodies.map(record));
const message = async (e: Email) => (await app.owner.query<Body>('SELECT status, detail, provider_id FROM email_messages WHERE id = $1', [e.id])).rows[0]!;
const blocked = async (e: Email) => (await app.owner.query<Body>('SELECT reason FROM email_suppressions WHERE email = $1', [e.to])).rows[0]?.reason as string | undefined;

describe('SES delivery events', () => {
  it('follow an email from sent to delivered, and a late event never moves it back', async () => {
    const e = await newEmail();
    await app.owner.query(`UPDATE email_messages SET status = 'queued' WHERE id = $1`, [e.id]);
    await deliver(event(e, 'Send', { send: {} }));
    expect(await message(e)).toMatchObject({ status: 'sent', provider_id: e.ses });
    await deliver(event(e, 'DeliveryDelay', { deliveryDelay: { delayType: 'MailboxFull', timestamp: 't' } }));
    expect((await message(e)).status).toBe('delayed');
    await deliver(event(e, 'Delivery', { delivery: { timestamp: 't' } }));
    expect((await message(e)).status).toBe('delivered');
    await deliver(event(e, 'DeliveryDelay', { deliveryDelay: { delayType: 'MailboxFull', timestamp: 't2' } }));
    expect((await message(e)).status).toBe('delivered');
    expect(await blocked(e)).toBeUndefined();
  });

  it('block an address that bounces for good, whatever its case or display name', async () => {
    const e = await newEmail();
    expect(await deliver(bounce(e, 'Permanent', 'NoEmail', `"Member" <${e.to.toUpperCase()}>`))).toEqual([]);
    expect(await message(e)).toMatchObject({ status: 'bounced', detail: 'smtp; 550 5.1.1 user unknown' });
    expect(await blocked(e)).toBe('bounced');
    expect(await sendEmail(app.services, { to: e.to, kind: 'staff_test', category: 'security', subject: 's', heading: 'h', paragraphs: [] })).toBe('suppressed');
  });

  it('do not block on a temporary or undetermined bounce, and an auto-reply does not undo delivered', async () => {
    for (const type of ['Transient', 'Undetermined']) {
      const e = await newEmail();
      await deliver(bounce(e, type));
      expect((await message(e)).status).toBe('bounced');
      expect(await blocked(e)).toBeUndefined();
    }
    const e = await newEmail();
    await deliver(event(e, 'Delivery', { delivery: {} }));
    await deliver(bounce(e, 'Transient'));
    expect((await message(e)).status).toBe('delivered');
  });

  it('block an address that reports spam or is on the SES block list, not one marked not-spam', async () => {
    const spam = await newEmail();
    await deliver(complaint(spam, { complaintFeedbackType: 'abuse' }));
    expect([(await message(spam)).status, await blocked(spam)]).toEqual(['complained', 'complained']);
    const listed = await newEmail();
    await deliver(bounce(listed, 'Permanent', 'OnAccountSuppressionList'));
    expect([(await message(listed)).status, await blocked(listed)]).toEqual(['suppressed', 'bounced']);
    const listedComplaint = await newEmail();
    await deliver(complaint(listedComplaint, { complaintSubType: 'OnAccountSuppressionList' }));
    expect([(await message(listedComplaint)).status, await blocked(listedComplaint)]).toEqual(['suppressed', 'complained']);
    const fine = await newEmail();
    await deliver(event(fine, 'Delivery', { delivery: {} }));
    await deliver(complaint(fine, { complaintFeedbackType: 'not-spam' }));
    expect([(await message(fine)).status, await blocked(fine)]).toEqual(['delivered', undefined]);
  });

  it('mark a refused email as failed', async () => {
    const e = await newEmail();
    await deliver(event(e, 'Reject', { reject: { reason: 'Bad content' } }));
    expect(await message(e)).toMatchObject({ status: 'failed', detail: 'Bad content' });
    expect(await blocked(e)).toBeUndefined();
  });

  it('handle a repeated event once, so an unblocked address stays unblocked', async () => {
    const e = await newEmail();
    const b = bounce(e, 'Permanent');
    await deliver(b);
    expect(await blocked(e)).toBe('bounced');
    await app.owner.query('DELETE FROM email_suppressions WHERE email = $1', [e.to]);
    expect(await deliver(b)).toEqual([]);
    expect(await blocked(e)).toBeUndefined();
  });

  it('ignore the SNS validation text and unknown events; only an unreadable record fails, not its batch', async () => {
    const e = await newEmail();
    expect(await deliver('Successfully validated SNS topic for Amazon SES event publishing.', event(e, 'Open', { open: {} }))).toEqual([]);
    const bad = record('not json');
    expect(await applySesEvents(app.services, [bad, record(event(e, 'Delivery', { delivery: {} }))])).toEqual([{ itemIdentifier: bad.messageId }]);
    expect((await message(e)).status).toBe('delivered');
  });

  it('wait in the queue during full maintenance', async () => {
    process.env.MAINTENANCE_MODE = 'full';
    expect(await jobsHandler({ Records: [{ eventSource: 'aws:sqs', messageId: 'm1', body: '{}' }] })).toEqual({ batchItemFailures: [{ itemIdentifier: 'm1' }] });
  });
});

describe('unblocking an address', () => {
  it('also clears the mail provider block list, and stays blocked when that cannot be asked', async () => {
    const admin = await loginStaff(app, await createStaff(app, ['admin']));
    const e = await newEmail();
    await deliver(bounce(e, 'Permanent'));
    const original = app.services.mailer;
    const asked: string[] = [];
    let broken = true;
    app.services.mailer = {
      send: m => original.send(m),
      unblock: address => {
        if (broken) return Promise.reject(new Error('S3 down'));
        asked.push(address);
        return Promise.resolve();
      },
    };
    try {
      const remove = () => admin.post('/api/admin/emails/suppressions/remove', { email: e.to, reason: 'Member fixed it' });
      expect((await remove()).status).toBe(500);
      expect(await blocked(e)).toBe('bounced');
      broken = false;
      expect((await remove()).status).toBe(200);
      expect(asked).toEqual([e.to]);
      expect(await blocked(e)).toBeUndefined();
    } finally {
      app.services.mailer = original;
    }
  });
});
