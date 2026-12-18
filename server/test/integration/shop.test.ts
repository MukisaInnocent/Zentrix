import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { releaseShopSales } from '../../src/modules/shop/service.js';
import { runReconciliation } from '../../src/modules/payments/reconciliation.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { TEST_ORIGIN, type TestClient } from '../helpers/client.js';
import { createStaff, loginStaff, registerMember, type Member } from '../helpers/factories.js';

// The shop (owner, 2026-12-18): members sell digital files to each other. Money: the price waits in member_sales_hold,
// then the commission goes to platform revenue and the rest to the seller; a refund returns the exact amounts.
let app: TestApp;
let admin: TestClient;
let support: TestClient;
let seller: Member;

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call */
type Body = Record<string, any> & { error?: { code: string; fields?: Record<string, string[]> } };
const key = () => ({ 'idempotency-key': randomUUID() });
const PDF = Buffer.from('%PDF-1.7\nhello buyer');

beforeAll(async () => {
  app = await startTestApp({ TEST_AUTO_APPROVE: 'true' });
  admin = await loginStaff(app, await createStaff(app, ['admin']));
  support = await loginStaff(app, await createStaff(app, ['support']));
  seller = await member();
});
afterAll(async () => {
  await app.close();
});

async function pay(m: Member, extra: Record<string, unknown> = {}): Promise<void> {
  const info = await m.client.get<Body>('/api/payments/channels');
  const res = await m.client.post<Body>('/api/payments/deposits', { channel: info.body.channels[0].code, senderPhone: m.input.phone, providerTxnId: `TEST${randomUUID().slice(0, 8)}`, ...extra }, key());
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
async function member(deposit = 0, overrides: Record<string, unknown> = {}): Promise<Member> {
  const m = await registerMember(app, overrides);
  await pay(m);
  if (deposit) await pay(m, { purpose: 'wallet', amount: String(deposit) });
  return m;
}
async function upload(m: Member, data: Buffer = PDF, fileName = 'guide.pdf'): Promise<string> {
  const res = await m.client.post<Body>('/api/shop/uploads', { fileName, fileSize: data.length });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const put = await fetch(app.baseUrl + res.body.url, { method: 'PUT', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream', origin: TEST_ORIGIN } });
  expect(put.status).toBe(200);
  return res.body.uploadId as string;
}
const details = (extra: Record<string, unknown> = {}) => ({ title: 'Poultry guide', description: 'How to start a small poultry farm.', category: 'ebook', price: '10000', fileName: 'guide.pdf', ...extra });
async function product(m: Member = seller, extra: Record<string, unknown> = {}, approve = true): Promise<string> {
  const res = await m.client.post<Body>('/api/shop/products', details({ uploadId: await upload(m), ...extra }));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.product.id as string;
  if (approve) expect((await support.post<Body>(`/api/admin/shop/products/${id}/approve`, { version: 1 })).status).toBe(200);
  return id;
}
const buy = (m: Member, productId: string, priceMinor = '10000', headers = key()) => m.client.post<Body>('/api/shop/orders', { productId, priceMinor }, headers);
async function balance(m: Member | null, kind: string): Promise<bigint> {
  const { rows } = await app.owner.query<{ b: string }>(
    `SELECT coalesce(sum(a.balance_minor), 0)::text AS b FROM accounts a LEFT JOIN users u ON u.id = a.user_id
     WHERE a.kind = $1 AND a.currency_code = 'UGX' AND ($2::text IS NULL OR u.username = $2)`, [kind, m?.input.username ?? null]);
  return BigInt(rows[0]!.b);
}
const orders = async (m: Member) => (await m.client.get<Body>('/api/shop/purchases')).body.orders as Body[];
const due = (orderId: string) => app.owner.query(`UPDATE digital_orders SET release_at = now() - interval '1 minute' WHERE public_id = $1`, [orderId]);

describe('products', () => {
  it('shows a product to members only after staff approve the version they saw', async () => {
    const id = await product(seller, { title: 'Waiting guide' }, false);
    const buyer = await member(20_000);
    const titles = async () => ((await buyer.client.get<Body>('/api/shop?q=waiting')).body.products as Body[]).map(p => p.title as string);
    expect(await titles()).toEqual([]);
    expect((await buy(buyer, id)).body.error?.code).toBe('shop.unavailable');

    // The seller edits while staff are looking at version 1.
    expect((await seller.client.put<Body>(`/api/shop/products/${id}`, { ...details({ title: 'Waiting guide', price: '12000' }), fileName: undefined })).status).toBe(200);
    expect((await support.post<Body>(`/api/admin/shop/products/${id}/approve`, { version: 1 })).body.error?.code).toBe('shop.changed');
    expect((await support.post(`/api/admin/shop/products/${id}/approve`, { version: 2 })).status).toBe(200);
    expect(await titles()).toEqual(['Waiting guide']);

    // Any later edit waits for approval again; members cannot edit each other's products.
    expect((await buyer.client.put<Body>(`/api/shop/products/${id}`, details({ fileName: undefined }))).status).toBe(404);
    expect((await seller.client.put(`/api/shop/products/${id}`, details({ title: 'Waiting guide', fileName: undefined }))).status).toBe(200);
    expect(await titles()).toEqual([]);
    expect((await support.post(`/api/admin/shop/products/${id}/reject`, { version: 3, note: 'Not your own work.' })).status).toBe(200);
    expect((await seller.client.get<Body>('/api/shop/mine')).body.products.find((p: Body) => p.id === id)).toMatchObject({ status: 'rejected', reviewNote: 'Not your own work.' });
  });

  it('refuses wrong file types, disguised files, missing uploads and other members\' uploads', async () => {
    expect((await seller.client.post<Body>('/api/shop/uploads', { fileName: 'virus.exe', fileSize: 10 })).status).toBe(400);
    expect((await seller.client.post<Body>('/api/shop/uploads', { fileName: 'big.pdf', fileSize: 60 * 1024 * 1024 })).status).toBe(400);
    const fake = await upload(seller, Buffer.from('MZ this is a program'));
    expect((await seller.client.post<Body>('/api/shop/products', details({ uploadId: fake }))).body.error?.code).toBe('shop.file_type');
    expect((await seller.client.post<Body>('/api/shop/products', details({ uploadId: randomUUID() }))).body.error?.code).toBe('shop.upload_missing');
    const other = await member();
    expect((await other.client.post<Body>('/api/shop/products', details({ uploadId: await upload(seller) }))).body.error?.code).toBe('shop.upload_missing');
  });

  it('uses an upload once, and keeps the file a buyer paid for when the seller replaces it', async () => {
    const other = await member();
    const uploadId = await upload(other);
    const created = await other.client.post<Body>('/api/shop/products', details({ uploadId }));
    expect(created.status).toBe(201);
    expect((await other.client.post<Body>('/api/shop/products', details({ uploadId }))).body.error?.code).toBe('shop.upload_missing');
    const id = created.body.product.id as string;
    const keyOf = async () => (await app.owner.query<{ file_key: string }>('SELECT file_key FROM digital_products WHERE public_id = $1', [id])).rows[0]!.file_key;
    const replace = async (version: number) => {
      expect((await other.client.put(`/api/shop/products/${id}`, details({ uploadId: await upload(other) }))).status).toBe(200);
      expect((await support.post(`/api/admin/shop/products/${id}/approve`, { version })).status).toBe(200);
    };
    const first = await keyOf();
    await replace(2);
    expect(await app.services.productFiles!.inspect(first)).toBeNull();
    const buyer = await member(10_000);
    expect((await buy(buyer, id)).status).toBe(201);
    const bought = await keyOf();
    await replace(3);
    expect(await app.services.productFiles!.inspect(bought)).not.toBeNull();
    expect((await other.client.put<Body>(`/api/shop/products/${id}`, details({ title: 'Bad\u0000title', fileName: undefined }))).status).toBe(400);
  });

  it('needs a valid signature on local file links', async () => {
    const res = await seller.client.post<Body>('/api/shop/uploads', { fileName: 'a.pdf', fileSize: 10 });
    const forged = String(res.body.url).replace(/sig=[^&]+/, 'sig=AAAA');
    expect((await fetch(app.baseUrl + forged, { method: 'PUT', body: 'x', headers: { origin: TEST_ORIGIN } })).status).toBe(403);
  });

  it('is closed to members who have not activated, and review is for staff only', async () => {
    const fresh = await registerMember(app);
    expect((await fresh.client.get<Body>('/api/shop')).body.error?.code).toBe('activation.required');
    expect((await seller.client.get<Body>('/api/admin/shop/products')).status).toBe(403);
  });
});

describe('buying', () => {
  it('holds the price, then pays the seller less 10% commission after the hold', async () => {
    const id = await product();
    const buyer = await member(15_000);
    const [mainBefore, holdBefore, revenueBefore] = [await balance(seller, 'member_main'), await balance(seller, 'member_sales_hold'), await balance(null, 'platform_revenue')];
    const headers = key();
    const res = await buy(buyer, id, '10000', headers);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // A repeated click with the same key charges once; a second purchase is refused.
    expect((await buy(buyer, id, '10000', headers)).body).toEqual(res.body);
    expect((await buy(buyer, id)).body.error?.code).toBe('shop.already_bought');
    expect(await balance(buyer, 'member_deposit')).toBe(5_000n);
    expect(await balance(seller, 'member_sales_hold') - holdBefore).toBe(10_000n);
    expect(await balance(seller, 'member_main')).toBe(mainBefore);

    const [order] = await orders(buyer);
    const days = (new Date(order!.releaseAt as string).getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(7);
    const link = await buyer.client.get<Body>(`/api/shop/orders/${order!.id as string}/download`);
    const file = await fetch(app.baseUrl + link.body.url);
    expect(file.headers.get('content-disposition')).toContain('attachment');
    expect(Buffer.from(await file.arrayBuffer()).equals(PDF)).toBe(true);
    // Someone else cannot download it.
    expect((await seller.client.get(`/api/shop/orders/${order!.id as string}/download`)).status).toBe(404);

    await releaseShopSales(app.services);
    expect(await balance(seller, 'member_main')).toBe(mainBefore);
    await due(order!.id as string);
    // Two runs at once pay once.
    await Promise.all([releaseShopSales(app.services), releaseShopSales(app.services)]);
    expect(await balance(seller, 'member_main') - mainBefore).toBe(9_000n);
    expect(await balance(null, 'platform_revenue') - revenueBefore).toBe(1_000n);
    expect(await balance(seller, 'member_sales_hold')).toBe(holdBefore);
    expect((await orders(buyer))[0]).toMatchObject({ status: 'released', canReport: false });
  });

  it('refuses your own product, a changed price, too little money and another currency', async () => {
    const id = await product();
    expect((await buy(seller, id)).body.error?.code).toBe('shop.own_product');
    const buyer = await member(5_000);
    expect((await buy(buyer, id, '9000')).body.error?.code).toBe('shop.price_changed');
    expect((await buy(buyer, id)).body.error?.code).toBe('insufficient_funds');
    const kenyan = await member(0, { country: 'KE', phone: `+25471${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}` });
    expect((await buy(kenyan, id)).body.error?.code).toBe('shop.unavailable');
    expect((await kenyan.client.get<Body>('/api/shop')).body.products).toEqual([]);
  });

  it('charges once when the same member buys twice at the same moment', async () => {
    const id = await product();
    const buyer = await member(30_000);
    const results = await Promise.all([buy(buyer, id), buy(buyer, id), buy(buyer, id)]);
    expect(results.filter(r => r.status === 201)).toHaveLength(1);
    expect(await balance(buyer, 'member_deposit')).toBe(20_000n);
  });
});

describe('problems and refunds', () => {
  it('pauses the payment on a report and returns the exact amounts on a refund', async () => {
    const id = await product();
    // 4,000 from the deposit balance and 6,000 from the main balance (a referral reward of 10,000).
    const buyer = await member(4_000);
    await member(0, { referralCode: buyer.input.username });
    expect(await balance(buyer, 'member_main')).toBe(10_000n);
    expect((await buy(buyer, id)).status).toBe(201);
    expect([await balance(buyer, 'member_deposit'), await balance(buyer, 'member_main')]).toEqual([0n, 4_000n]);

    const order = (await orders(buyer))[0]!;
    expect((await buyer.client.post(`/api/shop/orders/${order.id as string}/problem`, { message: 'The file is empty.' })).status).toBe(200);
    await due(order.id as string);
    await releaseShopSales(app.services);
    expect((await orders(buyer))[0]!.status).toBe('disputed');

    expect((await support.post(`/api/admin/shop/orders/${order.id as string}/refund`, { note: 'Empty file.' }, key())).status).toBe(403);
    const done = await Promise.all([1, 2].map(() => admin.post<Body>(`/api/admin/shop/orders/${order.id as string}/refund`, { note: 'Empty file.' }, key())));
    expect(done.map(r => r.status).sort()).toEqual([200, 409]);
    expect([await balance(buyer, 'member_deposit'), await balance(buyer, 'member_main')]).toEqual([4_000n, 10_000n]);
    expect((await buyer.client.get<Body>(`/api/shop/orders/${order.id as string}/download`)).body.error?.code).toBe('shop.no_download');
    expect((await admin.post<Body>(`/api/admin/shop/orders/${order.id as string}/release`, { note: 'No.' }, key())).body.error?.code).toBe('shop.order_closed');
    // Refunded buyers may buy again.
    expect((await buy(buyer, id)).status).toBe(201);
  });

  it('puts open orders on hold for staff when a product is removed', async () => {
    const id = await product();
    const buyer = await member(10_000);
    expect((await buy(buyer, id)).status).toBe(201);
    expect((await admin.post(`/api/admin/shop/products/${id}/remove`, { note: 'Copied book.' })).status).toBe(200);
    const order = (await orders(buyer))[0]!;
    expect(order.status).toBe('disputed');
    expect((await buyer.client.get<Body>(`/api/shop/orders/${order.id as string}/download`)).body.error?.code).toBe('shop.no_download');
    expect((await seller.client.put<Body>(`/api/shop/products/${id}`, details({ fileName: undefined }))).body.error?.code).toBe('shop.removed');
  });

  it('does not pay a frozen seller, and staff cannot settle their own sales', async () => {
    const other = await member();
    const id = await product(other);
    const buyer = await member(10_000);
    expect((await buy(buyer, id)).status).toBe(201);
    const order = (await orders(buyer))[0]!;
    await due(order.id as string);
    await app.owner.query(`UPDATE users SET status = 'frozen' WHERE username = $1`, [other.input.username]);
    await releaseShopSales(app.services);
    expect((await orders(buyer))[0]!.status).toBe('held');
    await app.owner.query(`UPDATE users SET status = 'active' WHERE username = $1`, [other.input.username]);

    const staff = await createStaff(app, ['admin']);
    const client = await loginStaff(app, staff);
    await app.owner.query(`INSERT INTO accounts (kind, user_id, currency_code) VALUES ('member_deposit', $1, 'UGX') ON CONFLICT DO NOTHING`, [staff.userId]);
    const own = { client, input: { ...seller.input, username: staff.username, phone: seller.input.phone } } as Member;
    const ownId = await product(own, {}, false);
    expect((await client.post<Body>(`/api/admin/shop/products/${ownId}/approve`, { version: 1 })).body.error?.code).toBe('admin.self_action');
    expect((await client.post<Body>(`/api/admin/shop/products/${ownId}/remove`, { note: 'Mine.' })).body.error?.code).toBe('admin.self_action');
  });
});

describe('solvency', () => {
  it('counts held sales as money owed to members, and the ledger balances', async () => {
    const { report } = await runReconciliation(app.services.pool, null);
    const ugx = report.currencies.find(c => c.currency === 'UGX')!;
    expect(BigInt(ugx.memberSalesHoldMinor)).toBe(await balance(null, 'member_sales_hold'));
    expect(BigInt(ugx.memberSalesHoldMinor)).toBeGreaterThan(0n);
    expect(BigInt(ugx.liabilitiesMinor)).toBe(
      BigInt(ugx.memberMainMinor) + BigInt(ugx.memberDepositMinor) + BigInt(ugx.memberHeldMinor) + BigInt(ugx.memberAviatorMinor) + BigInt(ugx.memberSalesHoldMinor));
    expect([report.drift, report.ledgerUnbalanced]).toEqual([[], []]);
  });

  it('refuses to edit the money of an order or reopen a closed one', async () => {
    await expect(app.owner.query('UPDATE digital_orders SET price_minor = price_minor + 1, from_deposit_minor = from_deposit_minor + 1')).rejects.toMatchObject({ code: 'ZX002' });
    await expect(app.owner.query(`UPDATE digital_orders SET status = 'held', closing_txn = NULL WHERE status = 'released'`)).rejects.toMatchObject({ code: 'ZX012' });
  });
});
