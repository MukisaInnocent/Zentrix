import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTransaction } from '../../src/db/tx.js';
import { periodRange } from '../../src/modules/aviator/dashboard.js';
import { accountId, move, post } from '../../src/modules/ledger/ledger.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import type { TestClient } from '../helpers/client.js';
import { createStaff, loginStaff, registerMember, type Member } from '../helpers/factories.js';

// The staff console's Aviator dashboard (owner, 2026-11-30): profit, money deposited directly, money transferred in,
// money sent out, and members in profit and loss, checked against the ledger.
let app: TestApp;
let admin: TestClient;
let support: TestClient;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Body = Record<string, any> & { error?: { code: string } };
const key = () => ({ 'idempotency-key': randomUUID() });

beforeAll(async () => {
  app = await startTestApp({ TEST_AUTO_APPROVE: 'true' });
  admin = await loginStaff(app, await createStaff(app, ['admin']));
  support = await loginStaff(app, await createStaff(app, ['support']));
  const created = await admin.post('/api/admin/payments/channels', {
    code: 'mtn_dash_test', name: 'MTN Mobile Money', ussdCode: '*165*3#', merchantCode: '123456', accountNumber: '123456', country: 'UG', accountName: 'PEXEREARN TEST',
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
});
afterAll(async () => {
  await app.close();
});

async function grant(kind: 'member_deposit' | 'member_main' | 'platform_revenue', amount: bigint, userId?: number): Promise<void> {
  const channelId = Number((await app.owner.query<{ id: string }>(`SELECT id FROM payment_channels WHERE currency_code = 'UGX' ORDER BY id LIMIT 1`)).rows[0]!.id);
  await withTransaction(app.services.pool, async db => {
    const cash = await accountId(db, { kind: 'payment_clearing', channelId, currency: 'UGX' });
    const capital = await accountId(db, { kind: 'owner_capital', currency: 'UGX' });
    const to = kind === 'platform_revenue' ? await accountId(db, { kind, currency: 'UGX' }) : await accountId(db, { kind, userId: userId!, currency: 'UGX' });
    await post(db, { kind: 'test_capital', memo: 'test capital', legs: move(cash, capital, amount) });
    await post(db, { kind: 'test_grant', memo: 'test grant', legs: move(capital, to, amount) });
  });
}
async function player(): Promise<{ m: Member; id: number }> {
  const m = await registerMember(app, {});
  const { version } = (await m.client.get<Body>('/api/aviator/terms')).body;
  await m.client.post<Body>('/api/aviator/terms/accept', { version });
  return { m, id: Number((await app.owner.query<{ id: string }>('SELECT id FROM users WHERE public_id = $1', [m.user.id])).rows[0]!.id) };
}
const dash = async (query = '') => {
  const r = await support.get<Body>(`/api/admin/aviator/dashboard${query}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};

describe('aviator dashboard', () => {
  it('splits days at midnight in East Africa Time', () => {
    const now = new Date('2026-11-30T22:30:00Z'); // 01:30 on 1 December in Kampala
    expect(periodRange('today', now).from.toISOString()).toBe('2026-11-30T21:00:00.000Z');
    expect(periodRange('yesterday', now)).toEqual({ from: new Date('2026-11-29T21:00:00Z'), to: new Date('2026-11-30T21:00:00Z') });
    expect(periodRange('7', now).from.toISOString()).toBe('2026-11-24T21:00:00.000Z');
  });

  it('is empty before anyone plays, and staff only', async () => {
    const empty = await dash();
    expect(empty).toMatchObject({ currency: 'UGX', enabled: false, profit: { total: 0, margin: null }, members: { players: 0 }, books: { agree: true } });
    const { m } = await player();
    expect((await m.client.get<Body>('/api/admin/aviator/dashboard')).status).toBe(403);
    expect((await support.get<Body>('/api/admin/aviator/dashboard?period=never')).status).toBe(400);
    expect((await support.get<Body>('/api/admin/aviator/dashboard?currency=KES')).status).toBe(404);
  });

  it('shows profit, direct deposits, transfers, money out and members in profit and loss', async () => {
    await admin.put<Body>('/api/admin/aviator/currencies/UGX', { enabled: true, floor: '10000' });
    await grant('platform_revenue', 200_000n);
    await admin.post<Body>('/api/admin/aviator/house', { currency: 'UGX', direction: 'fund', amount: '100000', reason: 'Opening house money' }, key());

    // One member deposits straight into Aviator; the other transfers from the deposit balance, then the main balance.
    const winner = await player();
    const loser = await player();
    const deposited = await winner.m.client.post<Body>('/api/payments/deposits', {
      channel: 'mtn_dash_test', senderPhone: winner.m.input.phone, providerTxnId: `TEST${randomUUID().slice(0, 8)}`, purpose: 'aviator', amount: '40000',
    }, key());
    expect(deposited.status, JSON.stringify(deposited.body)).toBe(201);
    await grant('member_deposit', 30_000n, loser.id);
    await grant('member_main', 5_000n, loser.id);
    expect((await loser.m.client.post<Body>('/api/aviator/wallet/deposit', { amount: '32000' }, key())).status).toBe(201);

    // One round: the first member cashes out 10,000 at 1.10x, the second loses 20,000.
    let clock = new Date();
    app.services.now = () => clock;
    const round = (await winner.m.client.get<Body>('/api/aviator/game/state')).body;
    await app.owner.query('UPDATE aviator_rounds SET crash_point = 2 WHERE id = $1', [round.round_id]);
    const bet = await winner.m.client.post<Body>('/api/aviator/game/bet', { amount: '10000' }, key());
    expect(bet.status, JSON.stringify(bet.body)).toBe(200);
    expect((await loser.m.client.post<Body>('/api/aviator/game/bet', { amount: '20000' }, key())).status).toBe(200);
    const inAir = await dash();
    expect(inAir).toMatchObject({ books: { agree: true, inFlight: 30000 }, profit: { total: 0 }, members: { players: 0 } });
    clock = new Date(Date.parse(round.start_time) + 1000);
    await winner.m.client.get<Body>('/api/aviator/game/state');
    expect((await winner.m.client.post<Body>('/api/aviator/game/cashout', { bet_id: bet.body.bet_id }, key())).body.payout).toBe(11000);
    clock = new Date(Date.parse(round.start_time) + 30_000);
    await winner.m.client.get<Body>('/api/aviator/game/state');
    app.services.now = () => new Date();

    // Money out: a withdrawal straight from Aviator (paid by the test autopilot) and a move to the main balance.
    const out = await winner.m.client.post<Body>('/api/payments/withdrawals', { source: 'aviator', amount: '20000' }, key());
    expect(out.status, JSON.stringify(out.body)).toBe(201);
    const fee = Number(out.body.withdrawal.feeMinor);
    expect((await loser.m.client.post<Body>('/api/aviator/wallet/withdraw', { amount: '5000' }, key())).status).toBe(201);

    for (const period of ['all', 'today', '7', '30', '90']) {
      const d = await dash(`?period=${period}&currency=UGX`);
      expect(d.profit, period).toMatchObject({ period: 19000, today: 19000, total: 19000, staked: 30000, paid: 11000, charges: fee });
      expect(d.profit.margin).toBeCloseTo(19 / 30, 6);
      expect(d.moneyIn).toMatchObject({ total: 72000, members: 2, deposited: { amount: 40000, count: 1, members: 1 }, transferred: { amount: 32000, count: 1, members: 1, fromDeposit: 30000, fromMain: 2000 }, waiting: { count: 0 } });
      expect(d.moneyOut).toMatchObject({ total: 25000, members: 2, withdrawn: { amount: 20000, count: 1, charges: fee }, transferred: { amount: 5000, count: 1 }, waiting: { count: 0 } });
      expect(d.netIn).toBe(47000);
      expect(d.members).toMatchObject({ players: 2, inProfit: 1, inLoss: 1, even: 0, wonTotal: 1000, lostTotal: 20000, cashedOut: 1, putIn: 2, tookOut: 2 });
      expect(d.bets).toMatchObject({ total: 2, won: 1, lost: 1, average: 15000, rounds: 1 });
      expect(d.house).toMatchObject({ balance: 119000, floor: 10000, above: 109000, funded: 100000, returned: 0 });
      expect(d.books).toMatchObject({ agree: true, difference: 0, houseDifference: 0, inFlight: 0 });
      expect(d.memberBalances).toBe(72000 - 25000 - fee - 19000);
      // The buckets add up to the totals.
      const sum = (k: string) => (d.series as Body[]).reduce((s, b) => s + Number(b[k]), 0);
      expect([sum('profit'), sum('moneyIn'), sum('deposited'), sum('moneyOut'), sum('bets')]).toEqual([19000, 72000, 40000, 25000, 2]);
      expect(d.topWinners).toMatchObject([{ username: winner.m.input.username, net: 1000 }]);
      expect(d.topLosers).toMatchObject([{ username: loser.m.input.username, net: -20000 }]);
      expect(d.biggestWins).toMatchObject([{ username: winner.m.input.username, profit: 1000, multiplier: 1.1 }]);
    }
    const none = await dash('?period=yesterday');
    expect(none).toMatchObject({ profit: { period: 0, total: 19000 }, moneyIn: { total: 0 }, moneyOut: { total: 0 }, members: { players: 0 } });
    expect(none.series).toHaveLength(24);

    // Money in and out, and players, one row each, with filters.
    const moves = async (q: string) => (await support.get<Body>(`/api/admin/aviator/movements?${q}`)).body;
    const all = await moves('period=all');
    expect((all.movements as Body[]).map(x => x.kind).sort()).toEqual(['deposit', 'transfer_in', 'transfer_out', 'withdrawal']);
    expect((await moves('kind=withdrawal')).movements).toMatchObject([{ amount: 20000, fee, state: 'done', username: winner.m.input.username }]);
    expect((await moves(`q=${loser.m.input.username}`)).movements).toHaveLength(2);
    expect((await moves('period=yesterday')).movements).toEqual([]);
    const people = async (q: string) => (await support.get<Body>(`/api/admin/aviator/players?${q}`)).body.players as Body[];
    expect(await people('outcome=profit')).toMatchObject([{ username: winner.m.input.username, deposited: 40000, transferred: 0, out: 20000, staked: 10000, paid: 11000, net: 1000, wins: 1 }]);
    expect(await people('outcome=loss')).toMatchObject([{ username: loser.m.input.username, deposited: 0, transferred: 32000, out: 5000, net: -20000 }]);
    for (const outcome of ['all', 'even', 'won', 'in', 'out']) {
      for (const sort of ['recent', 'won', 'lost', 'in', 'out', 'balance']) {
        expect((await support.get<Body>(`/api/admin/aviator/players?outcome=${outcome}&sort=${sort}&period=today`)).status, `${outcome} ${sort}`).toBe(200);
      }
    }
    expect((await people('outcome=out')).length).toBe(2);
    const detail = (await support.get<Body>(`/api/admin/aviator/players/${winner.m.user.id}`)).body;
    expect((detail.transactions as Body[]).map(t => t.kind).sort()).toEqual(['deposit', 'withdrawal']);
    const csv = String((await admin.get<string>('/api/admin/aviator/export/transactions.csv')).body).split('\r\n');
    expect(csv[0]).toBe('type,username,currency,amount,charge,status,reference,date');
    expect(csv.filter(Boolean)).toHaveLength(5);
  });

  it('counts a deposit or withdrawal only once it is confirmed or paid, and a refused one not at all', async () => {
    const before = await dash();
    const { m, id } = await player();
    await grant('member_main', 50_000n, id);
    await m.client.post<Body>('/api/aviator/wallet/deposit', { amount: '50000' }, key());
    const config = app.services.config;
    app.services.config = { ...config, testAutoApprove: false };
    const claim = await m.client.post<Body>('/api/payments/deposits', {
      channel: 'mtn_dash_test', senderPhone: m.input.phone, providerTxnId: `TEST${randomUUID().slice(0, 8)}`, purpose: 'aviator', amount: '7000',
    }, key());
    expect(claim.status, JSON.stringify(claim.body)).toBe(201);
    await app.owner.query('UPDATE users SET phone_verified_at = now() WHERE id = $1', [id]);
    const asked = await m.client.post<Body>('/api/payments/withdrawals', { source: 'aviator', amount: '20000' }, key());
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const waiting = await dash();
    expect(waiting.moneyIn).toMatchObject({ deposited: { amount: before.moneyIn.deposited.amount }, waiting: { count: 1, amount: 7000 } });
    expect(waiting.moneyOut).toMatchObject({ withdrawn: { amount: before.moneyOut.withdrawn.amount }, waiting: { count: 1, amount: 20000 } });
    expect(waiting.books.agree).toBe(true);
    const cancelled = await m.client.post<Body>(`/api/payments/withdrawals/${asked.body.withdrawal.id}/cancel`, {}, key());
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const after = await dash();
    expect(after.moneyOut).toMatchObject({ withdrawn: { amount: before.moneyOut.withdrawn.amount }, waiting: { count: 0 } });
    expect(after.books.agree).toBe(true);
    app.services.config = config;
  });
});
