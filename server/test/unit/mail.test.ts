import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SendEmailCommand} from '@aws-sdk/client-sesv2';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { isReservedAddress, ResendMailer, SesMailer } from '../../src/providers/mail.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('outgoing email', () => {
  it('recognises the fake addresses of test accounts', () => {
    for (const to of ['zx_admin@zentrix.test', 'm_1@zentrix.test', 'a@b.example', 'x@y.invalid', 'me@localhost']) expect(isReservedAddress(to)).toBe(true);
    for (const to of ['mukisa@gmail.com', 'info@pexerearn.com', 'a@test.com', 'a@example.co.ug']) expect(isReservedAddress(to)).toBe(false);
  });

  it('never calls Resend for a test address, and does for a real one', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })));
    vi.stubGlobal('fetch', fetch);
    const mailer = new ResendMailer('re_test', 'Pexerearn <info@pexerearn.com>');
    await mailer.send({ to: 'm_1@zentrix.test', subject: 's', text: 't' });
    expect(fetch).not.toHaveBeenCalled();
    await mailer.send({ to: 'someone@gmail.com', subject: 's', text: 't' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('gives mail programs the one-click unsubscribe headers for announcements, with Resend and SES', async () => {
    const url = 'https://pexerearn.com/api/email/unsubscribe?t=1.x';
    const announcement = { to: 'someone@gmail.com', subject: 's', text: 't', unsubscribeUrl: url };
    const expected = { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
    const fetch = vi.fn((_url: string, _init: { body: string }) => Promise.resolve(new Response('{}', { status: 200 })));
    vi.stubGlobal('fetch', fetch);
    const resend = new ResendMailer('re_test', 'Pexerearn <info@pexerearn.com>');
    await resend.send(announcement);
    await resend.send({ to: 'someone@gmail.com', subject: 's', text: 't' });
    const bodies = fetch.mock.calls.map(c => JSON.parse(c[1].body) as { headers?: unknown });
    expect(bodies.map(b => b.headers)).toEqual([expected, undefined]);

    const send = vi.spyOn(SESv2Client.prototype, 'send').mockImplementation(() => Promise.resolve({}));
    await new SesMailer('Pexerearn <info@pexerearn.com>', { region: 'eu-west-1' }).send(announcement);
    const command = send.mock.calls[0]![0] as SendEmailCommand;
    expect(command.input.Content?.Simple?.Headers).toEqual(Object.entries(expected).map(([Name, Value]) => ({ Name, Value })));
    send.mockRestore();
  });
});
