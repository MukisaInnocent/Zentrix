import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyOutcome, checkRequest, obPayWebhook } from '../../src/modules/payments/provider.js';
import { setSetting } from '../../src/modules/settings/registry.js';
import type { PaymentGateway, ProviderCommand, ProviderName, ProviderOutcome } from '../../src/providers/livepay.js';
import { obPaySignature } from '../../src/providers/obpay.js';
import { PaymentGateways } from '../../src/providers/gateways.js';
import type { Services } from '../../src/services.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { registerMember, type Member, setAutoPayout } from '../helpers/factories.js';

// Two mobile-money providers side by side (owner, 2026-12-08: LivePay is off, ObPay replaces it, and an admin switches
// back when LivePay returns). The setting payments.active_provider decides which provider's methods members see and
// which one sends payouts; a request already started finishes with the provider that started it.
let app: TestApp;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Body = Record<string, any>;
const key = () => ({ 'idempotency-key': randomUUID() });

// Answers collections and payouts with "accepted"; status reads return whatever the test sets.
class HandGateway implements PaymentGateway {
  sent: ProviderCommand[] = [];
  status: Partial<ProviderOutcome> = { status: 'pending', rawStatus: 'pending' };
  accept: Partial<ProviderOutcome> = {};
  constructor(readonly provider: ProviderName) {}
  dispatch(command: ProviderCommand): Promise<ProviderOutcome[]> {
    this.sent.push(command);
    const base = { op: command.op, provider: this.provider, reference: command.reference, at: new Date().toISOString() };
    return Promise.resolve([command.op === 'status' ? { ...base, ...this.status } : { ...base, accepted: 'yes', ...this.accept }]);
  }
}

let livepay: HandGateway;
let obpay: HandGateway;
let saved: Services['payments'];

const setProvider = (p: 'livepay' | 'obpay' | 'manual') => setSetting(app.owner, 'payments.active_provider', p, null, 'test');

beforeAll(async () => {
  app = await startTestApp();
  await setAutoPayout(app, 'UG', true);
  await app.owner.query(
    `INSERT INTO payment_channels (code, name, country_code, currency_code, account_name, account_number, provider) VALUES
       ('livepay_ug', 'Mobile money (LivePay)', 'UG', 'UGX', 'PEXERECORP', 'LP0000000001', 'livepay'),
       ('obpay_ug', 'Mobile money (ObPay)', 'UG', 'UGX', 'PEXERECORP', 'OB-MERCHANT-1', 'obpay'),
       ('obpay_ke', 'Mobile money (ObPay)', 'KE', 'KES', 'PEXERECORP', 'OB-MERCHANT-1', 'obpay')`,
  );
  saved = app.services.payments;
});
beforeEach(async () => {
  livepay = new HandGateway('livepay');
  obpay = new HandGateway('obpay');
  app.services.payments = new PaymentGateways({ livepay, obpay });
  await app.owner.query('DELETE FROM provider_calls');
  await setProvider('obpay');
});
afterAll(async () => {
  app.services.payments = saved;
  await app.close();
});

async function drift(): Promise<number> {
  const r = await app.owner.query(
    `SELECT 1 FROM accounts a WHERE a.balance_minor <> coalesce((SELECT sum(CASE WHEN e.side = a.normal_side THEN e.amount_minor ELSE -e.amount_minor END) FROM ledger_entries e WHERE e.account_id = a.id), 0)`,
  );
  return r.rowCount ?? 0;
}

const channelsOf = async (m: Member) => ((await m.client.get<Body>('/api/payments/channels')).body.channels as Body[]).map(c => c.code as string);
const collect = (m: Member, channel: string) => m.client.post<Body>('/api/payments/collections', { channel, phone: m.input.phone }, key());

// Pays the member's activation through ObPay: prompt, then ObPay reports it paid (gross fee, its fee as the charge).
async function activateWithObPay(m: Member, charge = '950'): Promise<Body> {
  const res = await collect(m, 'obpay_ug');
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const reference = res.body.deposit.reference as string;
  obpay.status = { status: 'succeeded', rawStatus: 'success', amount: '19000', charge, currency: 'UGX', kind: 'collect' };
  expect(await checkRequest(app.services, reference)).toBe(true);
  obpay.status = { status: 'pending', rawStatus: 'pending' };
  return res.body.deposit as Body;
}

describe('the admin switch between LivePay and ObPay', () => {
  it('members see only the chosen provider\'s method; the other one is refused', async () => {
    const m = await registerMember(app);
    expect(await channelsOf(m)).toContain('obpay_ug');
    expect(await channelsOf(m)).not.toContain('livepay_ug');
    const refused = await collect(m, 'livepay_ug');
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe('payments.channel_unavailable');
    expect(livepay.sent).toHaveLength(0);

    await setProvider('livepay');
    expect(await channelsOf(m)).toContain('livepay_ug');
    expect(await channelsOf(m)).not.toContain('obpay_ug');
  });

  it('a payment started with LivePay still settles through LivePay after the switch to ObPay', async () => {
    await setProvider('livepay');
    const m = await registerMember(app);
    const res = await collect(m, 'livepay_ug');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(livepay.sent.map(c => [c.op, c.provider])).toEqual([['collect', 'livepay']]);

    await setProvider('obpay');
    livepay.status = { status: 'succeeded', rawStatus: 'Success', amount: '19000', currency: 'UGX', providerTxnId: 'MP12345678' };
    expect(await checkRequest(app.services, res.body.deposit.reference as string)).toBe(true);
    expect(livepay.sent.filter(c => c.op === 'status')).toHaveLength(1);
    expect(obpay.sent).toHaveLength(0);
    expect((await m.client.get<Body>('/api/payments/deposits')).body.deposits[0].status).toBe('confirmed');
    expect(await drift()).toBe(0);
  });

  it('with the chosen provider not connected, its method is hidden and the other provider is not used instead', async () => {
    app.services.payments = new PaymentGateways({ livepay });
    const m = await registerMember(app);
    const codes = await channelsOf(m);
    expect(codes).not.toContain('obpay_ug');
    expect(codes).not.toContain('livepay_ug');
  });
});

describe('ObPay in other countries (owner, 2026-12-08)', () => {
  const kenyan = () => registerMember(app, { country: 'KE', phone: `+25471${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}` });

  it('a Kenyan member picks M-Pesa or Airtel Money and activates through ObPay in KES', async () => {
    const m = await kenyan();
    const info = (await m.client.get<Body>('/api/payments/channels')).body;
    expect((info.channels as Body[]).map(c => c.code)).toContain('obpay_ke');
    expect((info.providerNetworks as Body[]).map(n => n.code)).toEqual(['mpesa', 'airtel_money']);
    const missing = await collect(m, 'obpay_ke');
    expect(missing.status).toBe(400);
    expect(missing.body.error.fields.network).toBeDefined();
    const res = await m.client.post<Body>('/api/payments/collections', { channel: 'obpay_ke', phone: m.input.phone, network: 'airtel_money' }, key());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(obpay.sent.find(c => c.reference === res.body.deposit.reference)).toMatchObject({ currency: 'KES', amount: '650.00', network: 'airtel_money' });
    obpay.status = { status: 'succeeded', rawStatus: 'success', amount: '650', charge: '20', currency: 'KES', kind: 'collect' };
    expect(await checkRequest(app.services, res.body.deposit.reference as string)).toBe(true);
    obpay.status = { status: 'pending', rawStatus: 'pending' };
    expect(((await m.client.get<Body>('/api/me')).body.user as Body).activated).toBe(true);
    expect(await drift()).toBe(0);
  });

  it('shows the member the payment page ObPay gives instead of a prompt, only while the payment waits', async () => {
    const m = await kenyan();
    obpay.accept = { payUrl: 'https://pay.obpay.online/c/abc123' };
    const res = await m.client.post<Body>('/api/payments/collections', { channel: 'obpay_ke', phone: m.input.phone, network: 'mpesa' }, key());
    obpay.accept = {};
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const waiting = ((await m.client.get<Body>('/api/payments/deposits')).body.deposits as Body[])[0]!;
    expect(waiting.payUrl).toBe('https://pay.obpay.online/c/abc123');
    obpay.status = { status: 'failed', rawStatus: 'failed', currency: 'KES', kind: 'collect' };
    await checkRequest(app.services, res.body.deposit.reference as string);
    obpay.status = { status: 'pending', rawStatus: 'pending' };
    const after = ((await m.client.get<Body>('/api/payments/deposits')).body.deposits as Body[])[0]!;
    expect(after.payUrl).toBeUndefined();
  });

  it('refusals by the provider itself (HTTP 403) do not count toward the member\'s daily limit of failed prompts', async () => {
    const m = await registerMember(app);
    obpay.accept = { accepted: 'no', httpStatus: 403 };
    try {
      for (let i = 0; i < 6; i++) {
        const res = await collect(m, 'obpay_ug');
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(res.body.deposit.status).toBe('rejected');
      }
    } finally {
      obpay.accept = {};
    }
    expect((await collect(m, 'obpay_ug')).status).toBe(201);
  });

  it('refuses a payment page that is not https', async () => {
    const m = await kenyan();
    obpay.accept = { payUrl: 'javascript:alert(1)' };
    const res = await m.client.post<Body>('/api/payments/collections', { channel: 'obpay_ke', phone: m.input.phone, network: 'mpesa' }, key());
    obpay.accept = {};
    expect(res.status).toBe(201);
    const waiting = ((await m.client.get<Body>('/api/payments/deposits')).body.deposits as Body[])[0]!;
    expect(waiting.payUrl).toBeUndefined();
  });
});

describe('ObPay collections', () => {
  it('activates on the gross fee and records ObPay\'s fee from platform revenue', async () => {
    const referrer = await registerMember(app);
    const m = await registerMember(app, { referralCode: referrer.input.username });
    const deposit = await activateWithObPay(m, '950');
    const sent = obpay.sent.find(c => c.op === 'collect')!;
    expect(sent).toMatchObject({ provider: 'obpay', amount: '19000', currency: 'UGX', phone: m.input.phone, customerName: m.input.username });
    expect(((await m.client.get<Body>('/api/me')).body.user as Body).activated).toBe(true);
    expect((await referrer.client.get<Body>('/api/wallet/summary')).body.availableBalanceMinor).toBe('10000');
    const r = (await app.owner.query(`SELECT provider, status, charge_minor FROM provider_requests WHERE reference = $1`, [deposit.reference])).rows[0];
    expect(r).toEqual({ provider: 'obpay', status: 'succeeded', charge_minor: '950' });
    const charge = await app.owner.query(`SELECT count(*)::int AS n FROM ledger_transactions WHERE kind = 'provider_charge' AND ref_id = $1`, [deposit.reference]);
    expect(charge.rows[0]?.n).toBe(1);
    expect(await drift()).toBe(0);
  });

  it('credits nothing when ObPay reports another amount or a payout for a collection', async () => {
    const m = await registerMember(app);
    const res = await collect(m, 'obpay_ug');
    const reference = res.body.deposit.reference as string;
    obpay.status = { status: 'succeeded', rawStatus: 'success', amount: '19000', currency: 'UGX', kind: 'payout' };
    await checkRequest(app.services, reference);
    const row = (await app.owner.query(`SELECT r.status AS request, d.status AS deposit FROM provider_requests r JOIN deposits d ON d.id = r.deposit_id WHERE r.reference = $1`, [reference])).rows[0];
    expect(row).toEqual({ request: 'review', deposit: 'pending' });
    expect(await drift()).toBe(0);
  });

  it('a signed webhook triggers a status read; a bad signature is refused', async () => {
    const m = await registerMember(app);
    const secret = 'whsec_for_tests_only';
    const services: Services = { ...app.services, config: { ...app.services.config, obpayWebhookSecret: secret } };
    const hook = express();
    hook.post('/hook', express.raw({ type: () => true }), obPayWebhook(services));
    const server = hook.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
    try {
      const deposit = (await collect(m, 'obpay_ug')).body.deposit as Body;
      const raw = JSON.stringify({ event: 'collection.success', created_at: new Date().toISOString(), data: { reference: deposit.reference, type: 'collection', status: 'success', amount: 19000, currency: 'UGX' } });
      const send = (signature: string) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ObPay-Signature': signature }, body: raw });

      expect((await send('0'.repeat(64))).status).toBe(401);
      expect(obpay.sent.filter(c => c.op === 'status')).toHaveLength(0);
      // ObPay still says pending on the read: nothing moves, whatever the webhook said.
      expect((await send(obPaySignature(secret, Buffer.from(raw)))).status).toBe(200);
      expect((await m.client.get<Body>('/api/payments/deposits')).body.deposits[0].status).toBe('pending');
      expect(obpay.sent.filter(c => c.op === 'status')).toHaveLength(1);
      // A test event from the dashboard is answered and ignored.
      const ping = JSON.stringify({ event: 'test.ping' });
      expect((await fetch(url, { method: 'POST', headers: { 'X-ObPay-Signature': obPaySignature(secret, Buffer.from(ping)) }, body: ping })).status).toBe(200);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe('ObPay payouts', () => {
  // A referrer with two activated invitees (UGX 20,000 in referral rewards) and a verified phone.
  async function fundedReferrer(): Promise<Member> {
    const referrer = await registerMember(app);
    for (let i = 0; i < 2; i++) await activateWithObPay(await registerMember(app, { referralCode: referrer.input.username }));
    await activateWithObPay(referrer);
    await app.owner.query('UPDATE users SET phone_verified_at = now() WHERE username = $1', [referrer.input.username]);
    return referrer;
  }
  const withdraw = async (m: Member) => {
    const w = await m.client.post<Body>('/api/payments/withdrawals', { source: 'main', amount: '15000' }, key());
    expect(w.status, JSON.stringify(w.body)).toBe(201);
    return w.body.withdrawal as Body;
  };

  it('with automatic payouts off (owner, 2026-12-10: all withdrawals manual), a withdrawal waits for staff and nothing is sent', async () => {
    await setAutoPayout(app, 'UG', false);
    try {
      const referrer = await fundedReferrer();
      const w = await withdraw(referrer);
      expect(w.status).toBe('requested');
      expect(obpay.sent.filter(c => c.op === 'payout')).toHaveLength(0);
      expect(livepay.sent.filter(c => c.op === 'payout')).toHaveLength(0);
    } finally {
      await setAutoPayout(app, 'UG', true);
    }
  });

  it('pays an automatic Uganda withdrawal through the chosen provider\'s method, and records ObPay\'s fee', async () => {
    const referrer = await fundedReferrer();
    const w = await withdraw(referrer);
    expect(w).toMatchObject({ status: 'processing', payoutMethod: 'api', channel: { code: 'obpay_ug' } });
    expect(obpay.sent.filter(c => c.op === 'payout').map(c => [c.provider, c.reference, c.amount])).toEqual([['obpay', w.reference, '15000']]);
    expect(livepay.sent).toHaveLength(0);

    obpay.status = { status: 'succeeded', rawStatus: 'success', amount: '15000', charge: '750', currency: 'UGX', kind: 'payout', providerTxnId: 'OB12345678' };
    await checkRequest(app.services, w.reference as string);
    expect((await referrer.client.get<Body>('/api/payments/withdrawals')).body.withdrawals[0]).toMatchObject({ status: 'paid' });
    const charge = await app.owner.query(`SELECT count(*)::int AS n FROM ledger_transactions WHERE kind = 'provider_charge' AND ref_id = $1`, [w.reference]);
    expect(charge.rows[0]?.n).toBe(1);
    expect(await drift()).toBe(0);
  });

  it('a payout whose recipient got less (ObPay took its fee out) goes to review with a critical alert', async () => {
    const referrer = await fundedReferrer();
    const w = await withdraw(referrer);
    obpay.status = { status: 'succeeded', rawStatus: 'success', amount: '14250', charge: '750', currency: 'UGX', kind: 'payout' };
    await checkRequest(app.services, w.reference as string);
    const row = (await app.owner.query(`SELECT r.status AS request, w.status AS withdrawal FROM provider_requests r JOIN withdrawals w ON w.id = r.withdrawal_id WHERE w.reference = $1`, [w.reference])).rows[0];
    expect(row).toEqual({ request: 'review', withdrawal: 'processing' });
    const alert = await app.owner.query(`SELECT severity FROM alerts WHERE kind = 'payments.provider_amount_mismatch' AND status <> 'resolved' AND details->>'reference' = $1`, [w.reference]);
    expect(alert.rows[0]?.severity).toBe('critical');
    expect(await drift()).toBe(0);
  });

  it('a payout ObPay never received (no registered name) goes straight to staff review, money held', async () => {
    const referrer = await fundedReferrer();
    const w = await withdraw(referrer);
    await applyOutcome(app.services, {
      op: 'payout', provider: 'obpay', reference: w.reference as string, at: new Date().toISOString(), accepted: 'no', notSent: true,
      message: 'Not sent: the network shares no registered name for this number.',
    });
    const row = (await app.owner.query(`SELECT r.status AS request, r.message, w.status AS withdrawal FROM provider_requests r JOIN withdrawals w ON w.id = r.withdrawal_id WHERE w.reference = $1`, [w.reference])).rows[0];
    expect(row).toMatchObject({ request: 'review', withdrawal: 'processing' });
    expect(row.message).toMatch(/registered name/);
    const s = (await referrer.client.get<Body>('/api/wallet/summary')).body;
    expect(s.reservedBalanceMinor).not.toBe('0');
    expect(await drift()).toBe(0);
  });

  it('with LivePay chosen, the same withdrawal goes to LivePay\'s method', async () => {
    const referrer = await fundedReferrer();
    await setProvider('livepay');
    const w = await withdraw(referrer);
    expect(w.channel.code).toBe('livepay_ug');
    // Sent through LivePay when the ledger shows enough held on LivePay's method, otherwise left for staff; never ObPay.
    expect(obpay.sent.filter(c => c.op === 'payout')).toHaveLength(0);
    if (w.status === 'processing') expect(livepay.sent.filter(c => c.op === 'payout').map(c => c.reference)).toEqual([w.reference]);
    else expect(w.status).toBe('requested');
  });
  it('manual only (owner, 2026-12-21): no prompts, no automatic payout, members see only manual methods', async () => {
    const referrer = await fundedReferrer();
    await app.owner.query(
      `INSERT INTO payment_channels (code, name, country_code, currency_code, account_name, account_number, ussd_code)
       VALUES ('manual_ug_t', 'MTN Mobile Money', 'UG', 'UGX', 'PEXERECORP', '+256700000009', '*165#') ON CONFLICT (code) DO NOTHING`,
    );
    await setProvider('manual');
    const sentBefore = obpay.sent.length + livepay.sent.length;
    try {
      const codes = await channelsOf(referrer);
      expect(codes).toContain('manual_ug_t');
      expect(codes).not.toContain('obpay_ug');
      expect(codes).not.toContain('livepay_ug');
      const prompt = await collect(await registerMember(app), 'obpay_ug');
      expect(prompt.body.error?.code).toBe('payments.channel_unavailable');
      const w = await withdraw(referrer);
      expect(w.status).toBe('requested');
      expect(w.channel.code).toBe('manual_ug_t');
      expect(obpay.sent.length + livepay.sent.length).toBe(sentBefore);
    } finally {
      await app.owner.query(`UPDATE payment_channels SET removed_at = now(), deposits_enabled = false, payouts_enabled = false WHERE code = 'manual_ug_t'`);
    }
  });
});
