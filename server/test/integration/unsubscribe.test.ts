import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unsubscribeToken } from '../../src/modules/email/unsubscribe.js';
import { sendEmail } from '../../src/modules/email/send.js';
import type { MailMessage } from '../../src/providers/mail.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { registerMember } from '../helpers/factories.js';

// One-click unsubscribe from announcements (owner, 2026-12-01): mail programs and the link in the email.
let app: TestApp;
/* eslint-disable @typescript-eslint/no-explicit-any */
type Body = Record<string, any>;

beforeAll(async () => {
  app = await startTestApp({});
});
afterAll(async () => {
  await app.close();
});

async function member() {
  const m = await registerMember(app);
  const { rows } = await app.owner.query<{ id: string }>('SELECT id FROM users WHERE username = $1', [m.input.username]);
  const id = Number(rows[0]!.id);
  return { ...m, id, token: unsubscribeToken(app.services.config, id) };
}
const prefs = async (m: Awaited<ReturnType<typeof member>>) => (await m.client.get<Body>('/api/me/email-preferences')).body.preferences as Body;
// What Gmail sends: a form POST with no cookie, no CSRF token and no Origin of ours.
const post = (token: string) => fetch(`${app.baseUrl}/api/email/unsubscribe?t=${encodeURIComponent(token)}`, {
  method: 'POST', body: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' },
});

describe('unsubscribe', () => {
  it('turns announcements off without signing in, keeps the other choices, and can be repeated', async () => {
    const m = await member();
    await m.client.put('/api/me/email-preferences', { referralRewards: false, signInAlerts: true, announcements: true });
    expect((await post(m.token)).status).toBe(200);
    expect((await post(m.token)).status).toBe(200);
    expect(await prefs(m)).toEqual({ referralRewards: false, signInAlerts: true, announcements: false });

    const fresh = await member();
    expect((await post(fresh.token)).status).toBe(200);
    expect(await prefs(fresh)).toEqual({ referralRewards: true, signInAlerts: true, announcements: false });
  });

  it('refuses a token that is missing, changed or another member\'s', async () => {
    const a = await member();
    const b = await member();
    const signature = a.token.split('.')[1]!;
    for (const bad of ['', 'x', `${b.id}.${signature}`, `${a.token}x`, `${a.id}.`]) expect((await post(bad)).status, bad).toBe(400);
    expect((await prefs(a)).announcements).toBe(true);
    expect((await prefs(b)).announcements).toBe(true);
    expect((await post(unsubscribeToken(app.services.config, 999_999_999))).status).toBe(200); // nothing to change
  });

  it('opening the link changes nothing: it goes to the page with the button', async () => {
    const m = await member();
    const res = await fetch(`${app.baseUrl}/api/email/unsubscribe?t=${encodeURIComponent(m.token)}`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`/unsubscribe#t=${encodeURIComponent(m.token)}`);
    expect((await prefs(m)).announcements).toBe(true);
    expect((await fetch(`${app.baseUrl}/unsubscribe`)).status).toBe(200);
  });

  it('puts the link in announcements only', async () => {
    const m = await member();
    const original = app.services.mailer;
    const sent: MailMessage[] = [];
    app.services.mailer = { send: x => { sent.push(x); return Promise.resolve(); } };
    try {
      const base = { to: 'reader@example.org', userId: m.id, subject: 's', heading: 'h', paragraphs: [], plain: true };
      await sendEmail(app.services, { ...base, kind: 'announcement', category: 'announcement', footer: 'Why you get this.' });
      await sendEmail(app.services, { ...base, kind: 'staff_test', category: 'account' });
    } finally {
      app.services.mailer = original;
    }
    const url = `${app.services.config.publicOrigin}/api/email/unsubscribe?t=${encodeURIComponent(m.token)}`;
    expect(sent[0]!.unsubscribeUrl).toBe(url);
    expect(sent[0]!.text).toContain(`Unsubscribe from announcements: ${url}`);
    expect(sent[0]!.html).toContain(`href="${url}"`);
    expect(sent[1]!.unsubscribeUrl).toBeUndefined();
    expect(sent[1]!.text).not.toContain('nsubscribe');
  });
});
