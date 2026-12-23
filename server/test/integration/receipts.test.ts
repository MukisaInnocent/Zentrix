import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTransaction } from '../../src/db/tx.js';
import { accountId, move, post } from '../../src/modules/ledger/ledger.js';
import { sendNewReceipts } from '../../src/modules/receipts/service.js';
import { receiptsExport } from '../../src/ops/receipts-export.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { TEST_ORIGIN, type TestClient } from '../helpers/client.js';
import { createStaff, loginStaff, registerMember, type Member } from '../helpers/factories.js';

// Receipts (owner, 2026-12-21): one for every activation fee, digital product purchase and paid withdrawal, made by
// the database when the payment is recorded, emailed once, downloadable as PDF by the member and exported by staff.
let app: TestApp;
let admin: TestClient;
let finance: TestClient;
let support: TestClient;

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call */
type Body = Record<string, any> & { error?: { code: string } };
const key = () => ({ 'idempotency-key': randomUUID() });
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Kampala' }).format(new Date());

beforeAll(async () => {
  app = await startTestApp({ TEST_AUTO_APPROVE: 'true' });
  admin = await loginStaff(app, await createStaff(app, ['admin']));
  finance = await loginStaff(app, await createStaff(app, ['finance']));
  support = await loginStaff(app, await createStaff(app, ['support']));
});
afterAll(async () => {
  await app.close();
});

async function pay(m: Member, extra: Record<string, unknown> = {}): Promise<Body> {
  const info = await m.client.get<Body>('/api/payments/channels');
  const res = await m.client.post<Body>('/api/payments/deposits', { channel: info.body.channels[0].code, senderPhone: m.input.phone, providerTxnId: `TEST${randomUUID().slice(0, 8)}`, ...extra }, key());
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.deposit;
}
async function activeMember(): Promise<Member> {
  const m = await registerMember(app);
  await pay(m);
  return m;
}
const receipts = async (m: Member) => (await m.client.get<Body>('/api/receipts')).body.receipts as Body[];

async function giveMain(m: Member, amount: bigint): Promise<void> {
  const userId = Number((await app.owner.query<{ id: string }>('SELECT id FROM users WHERE public_id = $1', [m.user.id])).rows[0]!.id);
  const channelId = Number((await app.owner.query<{ id: string }>(`SELECT id FROM payment_channels WHERE country_code = 'UG' AND provider IS NULL AND NOT admin_only ORDER BY id LIMIT 1`)).rows[0]!.id);
  await withTransaction(app.services.pool, async db => {
    const cash = await accountId(db, { kind: 'payment_clearing', channelId, currency: 'UGX' });
    const capital = await accountId(db, { kind: 'owner_capital', currency: 'UGX' });
    const main = await accountId(db, { kind: 'member_main', userId, currency: 'UGX' });
    await post(db, { kind: 'test_capital', memo: 'test capital', legs: move(cash, capital, amount) });
    await post(db, { kind: 'test_grant', memo: 'test grant', legs: move(capital, main, amount) });
  });
}

describe('receipts', () => {
  it('issues a numbered receipt when the activation fee is confirmed, emails it once and lets only its owner download it', async () => {
    const m = await registerMember(app);
    expect(await receipts(m)).toEqual([]);
    const deposit = await pay(m);
    const [r] = await receipts(m);
    expect(r).toMatchObject({ kind: 'activation', title: 'Account activation fee', currency: 'UGX', totalMinor: '19000' });
    expect(r!.number).toMatch(/^RC-\d{4}-\d{7}$/);
    expect(r!.details).toMatchObject({ username: m.input.username, phone: m.input.phone, paymentRef: deposit.reference });
    expect(r!.lines).toEqual([{ label: 'Account activation fee', amountMinor: '19000' }]);

    const pdf = await m.client.get<string>(`/api/receipts/${r!.number}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect(pdf.body.startsWith('%PDF')).toBe(true);
    const other = await activeMember();
    expect((await other.client.get(`/api/receipts/${r!.number}/pdf`)).status).toBe(404);

    const mails = async () => (await app.outbox(m.input.email)).filter(x => x.subject === `Pexerearn: your receipt ${r!.number}`);
    expect(await mails()).toHaveLength(1);
    await sendNewReceipts(app.services);
    expect(await mails()).toHaveLength(1);
  });

  it('issues a receipt for a paid withdrawal: the amount sent and the charge, both taken from the balance', async () => {
    const m = await activeMember();
    await app.owner.query('UPDATE users SET phone_verified_at = now() WHERE public_id = $1', [m.user.id]);
    await giveMain(m, 50_000n);
    const res = await m.client.post<Body>('/api/payments/withdrawals', { source: 'main', amount: '20000' }, key());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const w = (await m.client.get<Body>('/api/payments/withdrawals')).body.withdrawals[0];
    expect(w.status).toBe('paid');
    const r = (await receipts(m)).find(x => x.kind === 'withdrawal');
    expect(r).toMatchObject({ reference: w.reference, totalMinor: (20_000n + BigInt(w.feeMinor)).toString() });
    expect(r!.lines).toEqual([
      { label: 'Amount sent to you', amountMinor: '20000' },
      { label: 'Withdrawal charge and tax', amountMinor: w.feeMinor },
    ]);
    expect(r!.details.paidTo).toBe(m.input.phone);
  });

  it('issues the buyer a receipt for a digital product', async () => {
    const seller = await activeMember();
    const up = await seller.client.post<Body>('/api/shop/uploads', { fileName: 'guide.pdf', fileSize: 20 });
    await fetch(app.baseUrl + up.body.url, { method: 'PUT', body: new Uint8Array(Buffer.from('%PDF-1.7\nhello buyer')), headers: { 'content-type': 'application/octet-stream', origin: TEST_ORIGIN } });
    const created = await seller.client.post<Body>('/api/shop/products', { title: 'Poultry guide', description: 'How to start a small poultry farm.', category: 'ebook', price: '10000', fileName: 'guide.pdf', uploadId: up.body.uploadId });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await support.post(`/api/admin/shop/products/${created.body.product.id}/approve`, { version: 1 })).status).toBe(200);
    const buyer = await activeMember();
    await pay(buyer, { purpose: 'wallet', amount: '20000' });
    const bought = await buyer.client.post<Body>('/api/shop/orders', { productId: created.body.product.id, priceMinor: '10000' }, key());
    expect(bought.status, JSON.stringify(bought.body)).toBe(201);
    const r = (await receipts(buyer)).find(x => x.kind === 'shop_purchase');
    expect(r).toMatchObject({ totalMinor: '10000', reference: bought.body.reference, lines: [{ label: 'Digital product: Poultry guide', amountMinor: '10000' }] });
    expect(r!.details.seller).toBe(seller.input.username);
    expect((await app.outbox(buyer.input.email)).some(x => x.subject === `Pexerearn: your receipt ${r!.number}`)).toBe(true);
    // The seller gets no receipt for someone else's purchase.
    expect((await receipts(seller)).some(x => x.kind === 'shop_purchase')).toBe(false);
  });

  it('never changes or deletes a receipt, and never issues two for one payment', async () => {
    const m = await activeMember();
    const [r] = await receipts(m);
    await expect(app.owner.query(`UPDATE receipts SET total_minor = 1 WHERE number = $1`, [r!.number])).rejects.toThrow();
    await expect(app.owner.query(`DELETE FROM receipts WHERE number = $1`, [r!.number])).rejects.toThrow();
    await app.owner.query(`SELECT zx_receipt_for_membership(id, true) FROM users WHERE public_id = $1`, [m.user.id]);
    expect(await receipts(m)).toHaveLength(1);
  });

  it('lets finance and admins list and export a period (register CSV and PDF); support cannot export', async () => {
    const m = await activeMember();
    const [r] = await receipts(m);
    const period = `from=${today()}&to=${today()}`;
    const list = await finance.get<Body>(`/api/admin/receipts?${period}&q=${m.input.username}`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.receipts.map((x: Body) => x.number)).toEqual([r!.number]);
    expect(list.body.count).toBe(1);

    const csv = await admin.get<string>(`/api/admin/receipts/export.csv?${period}`);
    expect(csv.status).toBe(200);
    expect(csv.body).toContain(r!.number);
    expect(csv.body).toContain(m.input.username);
    const pdf = await finance.get<string>(`/api/admin/receipts/export.pdf?${period}&part=1`);
    expect(pdf.status).toBe(200);
    expect(pdf.body.startsWith('%PDF')).toBe(true);
    expect((await finance.get<string>(`/api/admin/receipts/${r!.number}/pdf`)).status).toBe(200);

    expect((await support.get(`/api/admin/receipts/export.csv?${period}`)).status).toBe(403);
    expect((await support.get(`/api/admin/receipts?${period}`)).status).toBe(403);
    expect((await m.client.get(`/api/admin/receipts?${period}`)).status).toBe(403);
    const audited = await app.owner.query(`SELECT count(*)::int AS n FROM audit_log WHERE action IN ('receipts.export_csv', 'receipts.export_pdf')`);
    expect(audited.rows[0]?.n).toBeGreaterThanOrEqual(2);
  });

  it('exports every receipt for the owner: the register, then PDFs in parts, reading only', async () => {
    await activeMember();
    await activeMember();
    const total = Number((await app.owner.query<{ n: string }>('SELECT count(*)::text AS n FROM receipts')).rows[0]!.n);
    const head = await receiptsExport(app.services.pool, 0, 1);
    expect(head.count).toBe(total);
    expect(head.parts).toBe(total);
    const csv = Buffer.from(head.csvBase64 as string, 'base64').toString('utf8');
    expect(csv.trim().split('\r\n')).toHaveLength(total + 1);
    const first = await receiptsExport(app.services.pool, 1, 1);
    expect(first.receipts).toBe(1);
    expect(Buffer.from(first.pdfBase64 as string, 'base64').subarray(0, 4).toString()).toBe('%PDF');
    await expect(receiptsExport(app.services.pool, total + 1, 1)).rejects.toThrow('has no receipts');
  });
});
