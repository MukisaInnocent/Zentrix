import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestApp, type TestApp } from '../helpers/app.js';
import type { TestClient } from '../helpers/client.js';
import { createStaff, loginStaff, registerMember, type Member } from '../helpers/factories.js';

// Owner, 2026-12-23: an admin deactivates a member activated by mistake (the fee and the referral rewards it paid are
// reversed), and manual payments are claimed with the number that paid (and the amount), without a transaction ID.
let app: TestApp;
let admin: TestClient;
let finance: TestClient;

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call */
type Body = Record<string, any> & { error?: { code: string } };
const key = () => ({ 'idempotency-key': randomUUID() });

beforeAll(async () => {
  app = await startTestApp({ TEST_AUTO_APPROVE: 'true' });
  admin = await loginStaff(app, await createStaff(app, ['admin']));
  finance = await loginStaff(app, await createStaff(app, ['finance']));
});
afterAll(async () => {
  await app.close();
});

// Pays the activation fee the manual way: only the method and the number that paid.
async function activate(m: Member): Promise<Body> {
  const info = await m.client.get<Body>('/api/payments/channels');
  const res = await m.client.post<Body>('/api/payments/deposits', { channel: info.body.channels[0].code, senderPhone: m.input.phone }, key());
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.deposit;
}
async function member(overrides: Record<string, unknown> = {}): Promise<Member> {
  const m = await registerMember(app, overrides);
  await activate(m);
  return m;
}
const balance = async (m: Member) => (await m.client.get<Body>('/api/wallet/summary')).body.availableBalanceMinor as string;
const activated = async (m: Member) => (await m.client.get<Body>('/api/me')).body.user.activated as boolean;
const revenue = async () => (await app.owner.query<{ b: string }>(`SELECT coalesce(sum(balance_minor), 0)::text AS b FROM accounts WHERE kind = 'platform_revenue' AND currency_code = 'UGX'`)).rows[0]!.b;
const deactivate = (client: TestClient, m: Member, reason = 'The payment never arrived on the statement') =>
  client.post<Body>(`/api/admin/members/${m.user.id}/deactivate`, { reason }, key());

describe('manual payment claims', () => {
  it('take the number that paid without a transaction ID; staff see no transaction ID', async () => {
    const m = await registerMember(app);
    const d = await activate(m);
    expect(d.providerTxnId).toBeNull();
    expect(d.senderPhone).toBe(m.input.phone);
    const staffView = await admin.get<Body>(`/api/admin/payments/deposits/${d.id}`);
    expect(staffView.status, JSON.stringify(staffView.body)).toBe(200);
    expect(staffView.body.deposit.providerTxnId).toBeNull();
    // The receipt does not repeat the reference as a transaction ID.
    const [receipt] = (await m.client.get<Body>('/api/receipts')).body.receipts as Body[];
    expect(receipt!.details.transactionId).toBeUndefined();
    expect(receipt!.details.paymentRef).toBe(d.reference);
  });
});

describe('deactivating a member activated by mistake', () => {
  it('reverses the fee and the referral rewards, cancels the receipt, and lets the member activate again', async () => {
    const grand = await member();
    const inviter = await member({ referralCode: grand.input.username });
    const before = await revenue();
    const u = await member({ referralCode: inviter.input.username });
    // grand also earned 10,000 when inviter activated.
    expect([await balance(inviter), await balance(grand)]).toEqual(['10000', '15000']);
    expect(await revenue()).not.toBe(before);

    expect((await deactivate(finance, u)).status).toBe(403);
    const res = await deactivate(admin, u);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.rewards.map((r: Body) => [r.level, r.from, r.amountMinor, r.debtMinor])).toEqual([
      [1, inviter.input.username, '10000', '0'], [2, grand.input.username, '5000', '0'],
    ]);

    // The account is not activated, the fee and both rewards are back out, platform revenue is as before u paid.
    expect(await activated(u)).toBe(false);
    expect([await balance(inviter), await balance(grand)]).toEqual(['0', '10000']);
    expect(await revenue()).toBe(before);
    const deposits = (await u.client.get<Body>('/api/payments/deposits')).body.deposits as Body[];
    expect(deposits[0]!.status).toBe('reversed');
    const [receipt] = (await u.client.get<Body>('/api/receipts')).body.receipts as Body[];
    expect(receipt!.cancelledAt).not.toBeNull();
    const list = await admin.get<Body>(`/api/admin/receipts?from=2000-01-01&to=2100-01-01&q=${receipt!.number}`);
    expect(list.body.count).toBe(0); // totals leave cancelled receipts out
    const csv = await admin.get<string>('/api/admin/receipts/export.csv?from=2000-01-01&to=2100-01-01');
    expect(String(csv.body)).toMatch(new RegExp(`${receipt!.number}.*Cancelled`));
    expect((await app.outbox(inviter.input.email)).map(m => m.subject)).toEqual(expect.arrayContaining([expect.stringMatching(/10,000 was taken back/)]));
    const audit = await app.owner.query(`SELECT 1 FROM audit_log WHERE action = 'member.deactivated' AND target_id = $1`, [u.user.id]);
    expect(audit.rowCount).toBe(1);

    // Deactivating again is refused; the member pays again and the inviters earn again.
    expect((await deactivate(admin, u)).body.error?.code).toBe('member.not_activated');
    const again = await activate(u);
    expect((await u.client.get<Body>('/api/payments/deposits')).body.deposits.find((d: Body) => d.id === again.id), 'second payment').toMatchObject({ status: 'confirmed' });
    expect(await activated(u)).toBe(true);
    expect([await balance(inviter), await balance(grand)]).toEqual(['10000', '15000']);
    expect(((await u.client.get<Body>('/api/receipts')).body.receipts as Body[]).filter(r => r.kind === 'activation')).toHaveLength(2);
  });

  it('leaves a debt when the inviter already used the reward', async () => {
    const inviter = await member();
    const u = await member({ referralCode: inviter.input.username });
    // The inviter moved 6,000 of the 10,000 into Aviator.
    await app.owner.query(`INSERT INTO aviator_currencies (currency_code, enabled, floor_minor) VALUES ('UGX', true, 10000) ON CONFLICT (currency_code) DO UPDATE SET enabled = true`).catch(() => undefined);
    const userId = Number((await app.owner.query<{ id: string }>('SELECT id FROM users WHERE public_id = $1', [inviter.user.id])).rows[0]!.id);
    await app.owner.query(`SELECT set_config('zentrix.actor_id', '0', false)`);
    const { withTransaction } = await import('../../src/db/tx.js');
    const { accountId, move, post } = await import('../../src/modules/ledger/ledger.js');
    await withTransaction(app.services.pool, async db => {
      const main = await accountId(db, { kind: 'member_main', userId, currency: 'UGX' });
      const av = await accountId(db, { kind: 'member_aviator', userId, currency: 'UGX' });
      await post(db, { kind: 'test_spend', memo: 'test spend', legs: move(main, av, 6000n) });
    });
    const res = await deactivate(admin, u);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.rewards.map((r: Body) => r.debtMinor)).toEqual(['6000']);
    expect(await balance(inviter)).toBe('-6000');
  });

  it('refuses members who are not activated', async () => {
    const m = await registerMember(app);
    expect((await deactivate(admin, m)).body.error?.code).toBe('member.not_activated');
  });
});
