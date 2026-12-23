import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { storeRates } from '../../src/modules/fx/service.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { registerMember, type Member } from '../helpers/factories.js';

// Owner, 2026-12-23: the dashboard shows a rank from activated direct invites and can show its figures in USD.
let app: TestApp;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Body = Record<string, any> & { error?: { code: string } };

beforeAll(async () => {
  app = await startTestApp({ TEST_AUTO_APPROVE: 'true' });
});
afterAll(async () => {
  await app.close();
});

async function activate(m: Member): Promise<void> {
  const info = await m.client.get<Body>('/api/payments/channels');
  const res = await m.client.post<Body>('/api/payments/deposits', { channel: info.body.channels[0].code, senderPhone: m.input.phone }, { 'idempotency-key': randomUUID() });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

describe('dashboard', () => {
  it('ranks by activated direct invites only', async () => {
    const inviter = await registerMember(app);
    await activate(inviter);
    expect((await inviter.client.get<Body>('/api/referrals')).body.rank).toEqual({ name: 'Starter', activeInvites: 0, next: { name: 'Active', from: 10 } });
    const invited = await registerMember(app, { referralCode: inviter.input.username });
    await registerMember(app, { referralCode: inviter.input.username }); // not activated: does not count
    await activate(invited);
    expect((await inviter.client.get<Body>('/api/referrals')).body.rank.activeInvites).toBe(1);
  });

  it('shows the figures in USD at the latest rate, display only', async () => {
    await storeRates(app.services.pool, { source: 'test-dash', rateAt: new Date(), unitsPerUsd: { USD: '1', UGX: '4130.587' } });
    const inviter = await registerMember(app);
    await activate(inviter);
    await activate(await registerMember(app, { referralCode: inviter.input.username }));
    const plain = (await inviter.client.get<Body>('/api/wallet/summary')).body;
    expect(plain.shown).toBeUndefined();
    const res = await inviter.client.get<Body>('/api/wallet/summary?show=USD');
    expect(res.status).toBe(200);
    expect(res.body.availableBalanceMinor).toBe(plain.availableBalanceMinor);
    const shown = res.body.shown;
    expect(shown.currency).toBe('USD');
    expect(shown.rate).toBe('4130.58');
    // UGX 10,000 at 4130.587 UGX per USD is USD 2.42 (rounded down).
    expect(plain.availableBalanceMinor).toBe('10000');
    expect(shown.amounts.availableBalanceMinor).toBe('242');
    expect(Object.keys(shown.taskBalancesMinor)).toContain('youtube');
    expect((await inviter.client.get<Body>('/api/wallet/summary?show=EUR')).status).toBe(400);
  });
});
