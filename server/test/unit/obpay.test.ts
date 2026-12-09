import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env.js';
import { ObPayClient, obPaySignature, verifyObPaySignature } from '../../src/providers/obpay.js';
import type { ProviderCommand } from '../../src/providers/livepay.js';

// ObPay (owner, 2026-12-08; docs/OBPAY.md): request shapes follow obpay.online/docs.
const SECRET = 'whsec_test_0123456789abcdef';

interface Call { url: string; init: RequestInit }
// Answers each call in turn with the next [status, body]; records what was sent.
function fakeFetch(answers: [number, unknown][], calls: Call[] = []): typeof fetch {
  return ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = answers.shift();
    if (!next) return Promise.reject(new Error('no more answers'));
    return Promise.resolve(new Response(JSON.stringify(next[1]), { status: next[0], headers: { 'Content-Type': 'application/json' } }));
  }) as unknown as typeof fetch;
}
const body = (c: Call | undefined) => JSON.parse((c?.init.body as string | undefined) ?? '{}') as Record<string, unknown>;

const client = (f: typeof fetch) => new ObPayClient({ secretKey: 'sk_live_test', callbackUrl: 'https://pexerearn.com/api/webhooks/obpay', fetch: f });
const collect: ProviderCommand = { op: 'collect', provider: 'obpay', reference: 'DP-AB12CD34', currency: 'UGX', phone: '+256777123456', amount: '19000', customerName: 'member_one' };
const payout: ProviderCommand = { op: 'payout', provider: 'obpay', reference: 'WD-AB12CD34', currency: 'UGX', phone: '+256777123456', amount: '20000' };
const status: ProviderCommand = { op: 'status', provider: 'obpay', reference: 'DP-AB12CD34', currency: 'UGX' };

describe('ObPay webhook signature', () => {
  const raw = Buffer.from(JSON.stringify({ event: 'collection.success', data: { reference: 'DP-AB12CD34', amount: 19000 } }));

  it('accepts the HMAC-SHA256 hex of the raw body', () => {
    expect(verifyObPaySignature(SECRET, raw, obPaySignature(SECRET, raw))).toBe(true);
    expect(verifyObPaySignature(SECRET, raw, obPaySignature(SECRET, raw).toUpperCase())).toBe(true);
  });

  it('refuses another secret, a changed body and malformed headers', () => {
    expect(verifyObPaySignature(SECRET, raw, obPaySignature('other', raw))).toBe(false);
    expect(verifyObPaySignature(SECRET, Buffer.concat([raw, Buffer.from(' ')]), obPaySignature(SECRET, raw))).toBe(false);
    expect(verifyObPaySignature(SECRET, raw, '')).toBe(false);
    expect(verifyObPaySignature(SECRET, raw, 'sha256=abc')).toBe(false);
  });
});

describe('ObPay client: collections', () => {
  it('sends the prompt with the bearer key, the number without the plus sign and our callback address', async () => {
    const calls: Call[] = [];
    const [o] = await client(fakeFetch([[200, { success: true, data: { reference: 'DP-AB12CD34', status: 'pending', prompt_sent: true } }]], calls)).execute(collect);
    expect(calls[0]?.url).toBe('https://obpay.online/api/public/v1/collect');
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe('Bearer sk_live_test');
    expect(body(calls[0])).toMatchObject({
      reference: 'DP-AB12CD34', currency: 'UGX', amount: 19000, phone_number: '256777123456', customer_name: 'member_one', customer_email: '',
      callback_url: 'https://pexerearn.com/api/webhooks/obpay',
    });
    expect(body(calls[0])).not.toHaveProperty('network');
    expect(o).toMatchObject({ op: 'collect', provider: 'obpay', accepted: 'yes' });
  });

  it('sends the network the member picked (Kenya: M-Pesa or Airtel Money)', async () => {
    const calls: Call[] = [];
    await client(fakeFetch([[200, { success: true, data: { status: 'pending', prompt_sent: true } }]], calls))
      .execute({ ...collect, currency: 'KES', phone: '+254712345678', amount: '650', network: 'airtel_money' });
    expect(body(calls[0])).toMatchObject({ currency: 'KES', amount: 650, phone_number: '254712345678', network: 'airtel_money' });
  });

  it('passes on the payment page ObPay gives instead of a prompt, https only', async () => {
    const answer = (url: unknown, sent = false) => client(fakeFetch([[200, { success: true, data: { status: 'pending', prompt_sent: sent, checkout_url: url } }]])).execute(collect);
    expect((await answer('https://pay.obpay.online/c/abc'))[0]?.payUrl).toBe('https://pay.obpay.online/c/abc');
    expect((await answer('http://pay.example/c/abc'))[0]?.payUrl).toBeUndefined();
    expect((await answer('javascript:alert(1)'))[0]?.payUrl).toBeUndefined();
    expect((await answer('https://user:pw@pay.example/'))[0]?.payUrl).toBeUndefined();
    expect((await answer('https://pay.obpay.online/c/abc', true))[0]?.payUrl).toBeUndefined();
    expect((await answer(null))[0]?.payUrl).toBeUndefined();
  });

  it('treats an unconfirmed submission (202), an existing reference (409), a duplicate and server errors as unsure', async () => {
    const one = async (s: number, b: unknown) => (await client(fakeFetch([[s, b]])).execute(collect))[0]?.accepted;
    expect(await one(202, { success: false, submission_state: 'uncertain', error: 'Check this reference' })).toBe('unsure');
    expect(await one(409, { success: false, error: 'Reference already used' })).toBe('unsure');
    expect(await one(200, { success: true, data: { duplicate: true, status: 'pending' } })).toBe('unsure');
    expect(await one(502, {})).toBe('unsure');
    const broken = (() => Promise.reject(new Error('timeout'))) as unknown as typeof fetch;
    expect((await client(broken).execute(collect))[0]?.accepted).toBe('unsure');
  });

  it('treats a clear refusal as no', async () => {
    const one = async (s: number, b: unknown) => (await client(fakeFetch([[s, b]])).execute(collect))[0];
    expect(await one(400, { success: false, error: 'Invalid phone number' })).toMatchObject({ accepted: 'no', message: 'Invalid phone number' });
    expect((await one(200, { success: false, error: 'Amount below minimum' }))?.accepted).toBe('no');
    expect((await one(429, { success: false, error: 'Too many requests', retry_after: 30 }))?.accepted).toBe('no');
  });
});

describe('ObPay client: payouts', () => {
  const named = [200, { success: true, data: { phone_number: '256777123456', network: 'mtn', name_found: true, customer_name: 'JOHN OKELLO' } }] as [number, unknown];

  it('checks the registered name first, then sends to that name', async () => {
    const calls: Call[] = [];
    const [o] = await client(fakeFetch([named, [200, { success: true, data: { reference: 'WD-AB12CD34', status: 'pending', fee: 790, recipient_gets: 20000, total_debit: 20790, fee_mode: 'account' } }]], calls)).execute(payout);
    expect(calls.map(c => c.url)).toEqual(['https://obpay.online/api/public/v1/verify-name', 'https://obpay.online/api/public/v1/payouts']);
    expect(body(calls[0])).toEqual({ phone_number: '256777123456' });
    expect(body(calls[1])).toMatchObject({ reference: 'WD-AB12CD34', amount: 20000, currency: 'UGX', phone_number: '256777123456', customer_name: 'JOHN OKELLO' });
    expect(o).toMatchObject({ accepted: 'yes', network: 'mtn' });
  });

  it('sends nothing when the network shares no name, and says so', async () => {
    const calls: Call[] = [];
    const [o] = await client(fakeFetch([[200, { success: true, data: { name_found: false, customer_name: null } }]], calls)).execute(payout);
    expect(calls).toHaveLength(1);
    expect(o).toMatchObject({ accepted: 'no', notSent: true });
    expect(o?.message).toMatch(/name/i);
  });

  it('sends nothing when the name check fails', async () => {
    const calls: Call[] = [];
    const [o] = await client(fakeFetch([[422, { success: false, code: 'number_not_confirmed', error: 'The network did not confirm this number.' }]], calls)).execute(payout);
    expect(calls).toHaveLength(1);
    expect(o).toMatchObject({ accepted: 'no', notSent: true });
  });

  it('pays only Uganda numbers (the name check is Uganda only)', async () => {
    const calls: Call[] = [];
    const [o] = await client(fakeFetch([], calls)).execute({ ...payout, currency: 'GHS', phone: '+233241234567' });
    expect(calls).toHaveLength(0);
    expect(o).toMatchObject({ accepted: 'no', notSent: true });
  });

  it('flags a payout whose fee came out of the amount the member receives', async () => {
    const [o] = await client(fakeFetch([named, [200, { success: true, data: { status: 'pending', fee: 790, recipient_gets: 19210, total_debit: 20000, fee_mode: 'amount' } }]])).execute(payout);
    expect(o).toMatchObject({ accepted: 'yes', shortPayout: true });
    expect(o?.message).toMatch(/fee/i);
  });

  it('a payout with no clear answer (200 with success false, or a server error) is unsure, never refused', async () => {
    expect((await client(fakeFetch([named, [200, { success: false, error: 'Could not confirm submission' }]])).execute(payout))[0]?.accepted).toBe('unsure');
    expect((await client(fakeFetch([named, [503, {}]])).execute(payout))[0]?.accepted).toBe('unsure');
  });
});

describe('ObPay client: status reads', () => {
  const read = async (s: number, b: unknown, cmd: ProviderCommand = status) => (await client(fakeFetch([[s, b]])).execute(cmd))[0];

  it('reads a confirmed collection: the gross amount, and the fee as the charge', async () => {
    const calls: Call[] = [];
    const [o] = await client(fakeFetch([[200, { success: true, data: { reference: 'DP-AB12CD34', type: 'collection', status: 'success', amount: 19000, fee_amount: 950, net_amount: 18050, currency: 'UGX', phone_number: '0777123456' } }]], calls)).execute(status);
    expect(calls[0]?.url).toBe('https://obpay.online/api/public/v1/transactions/DP-AB12CD34');
    expect(calls[0]?.init.method).toBe('GET');
    expect(o).toMatchObject({ op: 'status', status: 'succeeded', rawStatus: 'success', amount: '19000', charge: '950', currency: 'UGX', kind: 'collect' });
  });

  it('reads a payout as what the recipient got, so a fee taken out of it shows as a mismatch', async () => {
    const paid = { reference: 'DP-AB12CD34', type: 'payout', status: 'success', currency: 'UGX' };
    expect(await read(200, { success: true, data: { ...paid, amount: 20000, fee_amount: 790, net_amount: 20000 } })).toMatchObject({ status: 'succeeded', amount: '20000', charge: '790', kind: 'payout' });
    expect(await read(200, { success: true, data: { ...paid, amount: 20000, fee_amount: 790, net_amount: 19210 } })).toMatchObject({ amount: '19210' });
    // Without net_amount the payout cannot be confirmed: no amount, so it goes to review.
    expect((await read(200, { success: true, data: { ...paid, amount: 20000, fee: 790 } }))?.amount).toBeUndefined();
  });

  it('maps pending and failed, sends an unknown word to review and a 404 to missing', async () => {
    const c = { type: 'collection' };
    expect((await read(200, { success: true, data: { ...c, status: 'pending' } }))?.status).toBe('pending');
    expect((await read(200, { success: true, data: { ...c, status: 'failed', message: 'Declined' } }))?.status).toBe('failed');
    expect(await read(200, { success: true, data: { ...c, status: 'on_hold' } })).toMatchObject({ status: 'unknown', rawStatus: 'on_hold' });
    // No type: staff check it. Another reference: no answer.
    expect(await read(200, { success: true, data: { status: 'success', amount: 19000 } })).toMatchObject({ status: 'unknown', rawStatus: 'success (no type)' });
    expect((await read(200, { success: true, data: { ...c, reference: 'DP-OTHER0000', status: 'success' } }))?.status).toBe('unknown');
    expect((await read(404, { success: false, error: 'Not found' }))?.status).toBe('missing');
    expect((await read(500, {}))?.status).toBe('unknown');
    expect((await read(200, { success: false, error: 'busy' }))?.status).toBe('unknown');
  });

  it('escapes the reference in the address', async () => {
    const calls: Call[] = [];
    await client(fakeFetch([[404, {}]], calls)).execute({ ...status, reference: 'A/B' });
    expect(calls[0]?.url).toBe('https://obpay.online/api/public/v1/transactions/A%2FB');
  });
});

describe('ObPay client: balance', () => {
  it('reads the available balance of one currency', async () => {
    const calls: Call[] = [];
    const b = await client(fakeFetch([[200, { success: true, data: { currency: 'UGX', available_balance: 110000, pending_balance: 0 } }]], calls)).balance('UGX');
    expect(calls[0]?.url).toBe('https://obpay.online/api/public/v1/balance?currency=UGX');
    expect(b).toEqual({ balance: '110000', status: 'available' });
    expect(await client(fakeFetch([[401, { success: false }]])).balance('UGX')).toBeNull();
    // A wallet answered in another currency is not taken for this one.
    expect(await client(fakeFetch([[200, { success: true, data: { currency: 'GHS', available_balance: 5 } }]])).balance('UGX')).toBeNull();
  });
});

describe('payment providers in the configuration', () => {
  const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/zentrix', CSRF_SECRET: 'c'.repeat(40), DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') };

  it('refuses ObPay keys and ObPay itself in test mode (ObPay has no sandbox)', () => {
    expect(() => loadConfig({ ...base, OBPAY_LIVE_SECRET_KEY: 'sk_live_x' })).toThrow(/live-only secrets/);
    expect(() => loadConfig({ ...base, PAYMENT_PROVIDER: 'obpay' })).toThrow(ConfigError);
    // The LivePay staging trial does not let ObPay keys in.
    expect(() => loadConfig({ ...base, LIVEPAY_TRIAL: 'true', PAYMENT_PROVIDER: 'livepay', LIVEPAY_LIVE_WEBHOOK_SECRET: 's', PAYGATE_S3_BUCKET: 'pexa-outbox', OBPAY_LIVE_SECRET_KEY: 'x' })).toThrow(/live-only secrets/);
  });

  it('reads a list of providers and refuses unknown names', () => {
    const live = { ...base, APP_MODE: 'live', PAYMENT_PROVIDER: 'livepay,obpay' };
    // Live mode itself needs more; only the provider part is checked here.
    expect(() => loadConfig(live)).toThrow(/LIVEPAY_LIVE_WEBHOOK_SECRET.*OBPAY_LIVE_WEBHOOK_SECRET|OBPAY_LIVE_WEBHOOK_SECRET/);
    expect(() => loadConfig({ ...base, PAYMENT_PROVIDER: 'mpesa' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, PAYMENT_PROVIDER: 'simulator,obpay' })).toThrow(ConfigError);
  });

  it('defaults the ObPay callback address to the site', () => {
    expect(loadConfig(base).obpayWebhookUrl).toBe('http://localhost:3000/api/webhooks/obpay');
    expect(loadConfig(base).paymentProviders).toEqual([]);
  });
});
