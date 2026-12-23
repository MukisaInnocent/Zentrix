import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { Db } from '../../db/sql.js';
import { maybeOne, one, rows } from '../../db/sql.js';
import { withTransaction } from '../../db/tx.js';
import { limiter } from '../../http/rate-limit.js';
import { parse } from '../../http/validate.js';
import { badRequest, conflict, notFound, serviceUnavailable } from '../../lib/errors.js';
import { MAX_FILE_BYTES, type ProductFiles } from '../../providers/product-files.js';
import type { Services } from '../../services.js';
import { requireActivated, requireAuth } from '../auth/middleware.js';
import { idempotent } from '../ledger/idempotency.js';
import { AmountInput, amountToMinor } from '../payments/routes.js';
import { getSetting } from '../settings/registry.js';
import { memberInfo, requireActive } from '../wallet/service.js';
import { sendNewReceiptsQuietly } from '../receipts/service.js';
import { buyProduct } from './service.js';

// The shop (owner, 2026-12-18): members sell digital files to other members. Staff approve each product, and every
// edit of it, before anyone sees it (admin.ts). Money is in service.ts, files in providers/product-files.ts.

const CATEGORIES = ['ebook', 'course', 'template', 'design', 'audio', 'video', 'other'] as const;
const MAX_WAITING = 10;
export const PAGE = 24;

// File types a seller may upload, checked by the first bytes as well as the name. No programs, scripts or web pages.
const starts = (...options: string[]) => (head: Buffer) => options.some(o => head.toString('latin1').startsWith(o));
const zip = starts('PK\x03\x04');
const media = (head: Buffer) => head.toString('latin1', 4, 8) === 'ftyp';
const jpeg = starts('\xff\xd8\xff');
const FILE_TYPES: Record<string, (head: Buffer) => boolean> = {
  pdf: starts('%PDF-'), epub: zip, zip, docx: zip, xlsx: zip, pptx: zip, png: starts('\x89PNG'), jpg: jpeg, jpeg,
  mp3: starts('ID3', '\xff\xfb', '\xff\xf3', '\xff\xf2', '\xff\xfa'), m4a: media, mp4: media,
};
const extension = (name: string) => name.split('.').pop()!.toLowerCase();

const FileName = z.string().trim().max(120)
  .regex(/^[^\\/:*?"<>|\p{Cc}]+\.[A-Za-z0-9]{2,5}$/u, { error: 'Rename the file using letters and numbers.' })
  .refine(n => Object.hasOwn(FILE_TYPES, extension(n)), { error: `Use one of these file types: ${Object.keys(FILE_TYPES).join(', ')}.` });
const UploadBody = z.strictObject({ fileName: FileName, fileSize: z.int().min(1).max(MAX_FILE_BYTES, { error: 'The file can be at most 50 MB.' }) });
// Text PostgreSQL can store: no control characters except line breaks and tabs.
export const plainText = /^(?:[^\p{Cc}]|[\n\r\t])*$/u;
const ProductBody = z.strictObject({
  title: z.string().trim().min(3).max(120).regex(plainText),
  description: z.string().trim().min(10, { error: 'Describe the product in a sentence or two.' }).max(2000).regex(plainText),
  category: z.enum(CATEGORIES),
  price: AmountInput,
  uploadId: z.uuid().optional(),
  fileName: FileName.optional(),
});
const ListQuery = z.object({ q: z.string().trim().max(60).regex(plainText).optional(), category: z.enum(CATEGORIES).optional(), page: z.coerce.number().int().min(1).max(1000).default(1) });
const BuyBody = z.strictObject({ productId: z.uuid(), priceMinor: z.string().regex(/^\d{1,18}$/) });
const ProblemBody = z.strictObject({ message: z.string().trim().min(5, { error: 'Say what is wrong.' }).max(500).regex(plainText) });

export function uuid(value: unknown): string {
  const id = z.uuid().safeParse(value);
  if (!id.success) throw notFound();
  return id.data;
}

export interface ProductRow {
  id: string; public_id: string; seller_user_id: string; title: string; description: string; category: string; price_minor: string;
  currency_code: string; file_key: string; file_name: string; file_size: string; status: string; version: number; review_note: string | null; created_at: Date;
}
export const COLUMNS = 'p.id, p.public_id, p.seller_user_id, p.title, p.description, p.category, p.price_minor, p.currency_code, p.file_key, p.file_name, p.file_size, p.status, p.version, p.review_note, p.created_at';
const card = (p: ProductRow) => ({
  id: p.public_id, title: p.title, description: p.description, category: p.category, priceMinor: p.price_minor, currency: p.currency_code,
  fileType: extension(p.file_name).toUpperCase(), fileSize: Number(p.file_size), createdAt: p.created_at,
});
export const own = (p: ProductRow) => ({ ...card(p), fileName: p.file_name, status: p.status, version: p.version, reviewNote: p.review_note });

export async function lockProduct(db: Db, id: string): Promise<ProductRow> {
  const row = await maybeOne<ProductRow>(db, `SELECT ${COLUMNS} FROM digital_products p WHERE p.public_id = $1 FOR UPDATE`, [id]);
  if (!row) throw notFound();
  return row;
}

export function openFiles(services: Services): ProductFiles {
  if (!services.productFiles) throw serviceUnavailable('shop.files_closed', 'Uploads and downloads are not open yet. Please try again later.');
  return services.productFiles;
}

export function shopRouter(services: Services): Router {
  const { pool } = services;
  const router = Router();
  router.use(requireAuth, requireActivated(services));

  const perMember = (name: string, windowMs: number, limit: number) => limiter(pool, { name, windowMs, limit, key: req => String(req.auth!.userId) });
  // Saving copies a file into storage for good, and downloads cost traffic: both are limited per member.
  const saveLimit = perMember('shop-save', 86_400_000, 30);
  const downloadLimit = perMember('shop-download', 3_600_000, 30);

  async function discard(key: string): Promise<void> {
    await services.productFiles?.remove(key).catch((err: unknown) => services.logger.warn({ err, key }, 'shop file not deleted'));
  }

  // Checks an upload and keeps its own copy, which the upload link cannot change any more. The upload is used up, so
  // one upload never becomes many stored files.
  async function takeUpload(publicUserId: string, uploadId: string, fileName: string): Promise<{ key: string; size: number }> {
    const files = openFiles(services);
    const from = `uploads/${publicUserId}/${uploadId}`;
    const key = `files/${randomUUID()}`;
    const check = (found: { size: number; head: Buffer } | null): number => {
      if (!found) throw badRequest('shop.upload_missing', 'The file did not arrive. Please upload it again.');
      if (found.size < 1 || found.size > MAX_FILE_BYTES) throw badRequest('shop.upload_missing', 'The file is empty or too large. Please upload it again.');
      if (!FILE_TYPES[extension(fileName)]!(found.head)) throw badRequest('shop.file_type', 'This file is not what its name says. Save it again in the right format.');
      return found.size;
    };
    check(await files.inspect(from));
    await files.copy(from, key);
    try {
      // The copy is the one that counts: the upload could have changed since the first check.
      const size = check(await files.inspect(key));
      await files.remove(from);
      return { key, size };
    } catch (err) {
      await discard(key);
      throw err;
    }
  }

  router.get('/', async (req, res) => {
    const { q, category, page } = parse(ListQuery, req.query);
    const { currency } = await memberInfo(pool, req.auth!.userId);
    const list = await rows<ProductRow & { seller: string; bought: boolean }>(
      pool,
      `SELECT ${COLUMNS}, u.username AS seller,
              EXISTS (SELECT 1 FROM digital_orders o WHERE o.product_id = p.id AND o.buyer_user_id = $1 AND o.status <> 'refunded') AS bought
       FROM digital_products p JOIN users u ON u.id = p.seller_user_id
       WHERE p.status = 'approved' AND u.status = 'active' AND p.currency_code = $2 AND ($3::text IS NULL OR p.category = $3)
         AND ($4::text IS NULL OR strpos(lower(p.title), lower($4)) > 0 OR u.username = lower($4))
       ORDER BY p.id DESC LIMIT $5 OFFSET $6`,
      [req.auth!.userId, currency, category ?? null, q ? q.replace(/^@/, '') : null, PAGE + 1, (page - 1) * PAGE],
    );
    res.json({
      page, hasMore: list.length > PAGE,
      products: list.slice(0, PAGE).map(p => ({ ...card(p), seller: p.seller, bought: p.bought, mine: Number(p.seller_user_id) === req.auth!.userId })),
    });
  });

  // The seller's side: their products, sales and the terms that apply to new sales.
  router.get('/mine', async (req, res) => {
    const userId = req.auth!.userId;
    const { currency } = await memberInfo(pool, userId);
    const terms = await getSetting(pool, 'shop.terms');
    const products = await rows<ProductRow & { sales: string }>(
      pool,
      `SELECT ${COLUMNS}, (SELECT count(*) FROM digital_orders o WHERE o.product_id = p.id AND o.status <> 'refunded') AS sales
       FROM digital_products p WHERE p.seller_user_id = $1 ORDER BY p.id DESC LIMIT 200`,
      [userId],
    );
    const sales = await rows<{ reference: string; title: string; buyer: string; price_minor: string; commission_minor: string; net: string; currency_code: string; status: string; release_at: Date; created_at: Date }>(
      pool,
      `SELECT o.reference, o.title, u.username AS buyer, o.price_minor, o.commission_minor, (o.price_minor - o.commission_minor)::text AS net,
              o.currency_code, o.status, o.release_at, o.created_at
       FROM digital_orders o JOIN users u ON u.id = o.buyer_user_id WHERE o.seller_user_id = $1 ORDER BY o.id DESC LIMIT 100`,
      [userId],
    );
    const totals = await one<{ waiting: string; paid: string }>(
      pool,
      `SELECT coalesce(sum(price_minor - commission_minor) FILTER (WHERE status IN ('held', 'disputed')), 0)::text AS waiting,
              coalesce(sum(price_minor - commission_minor) FILTER (WHERE status = 'released'), 0)::text AS paid
       FROM digital_orders WHERE seller_user_id = $1 AND currency_code = $2`,
      [userId, currency],
    );
    res.json({
      currency, commissionBp: terms.commissionBp, holdDays: terms.holdDays, open: services.productFiles !== null, fileTypes: Object.keys(FILE_TYPES),
      waitingMinor: totals.waiting, paidMinor: totals.paid,
      products: products.map(p => ({ ...own(p), sales: Number(p.sales) })),
      sales: sales.map(s => ({
        reference: s.reference, title: s.title, buyer: s.buyer, priceMinor: s.price_minor, commissionMinor: s.commission_minor, netMinor: s.net,
        currency: s.currency_code, status: s.status, releaseAt: s.release_at, createdAt: s.created_at,
      })),
    });
  });

  router.get('/purchases', async (req, res) => {
    const list = await rows<{ public_id: string; reference: string; title: string; file_name: string; seller: string; price_minor: string; currency_code: string; status: string; release_at: Date; created_at: Date; product_status: string }>(
      pool,
      `SELECT o.public_id, o.reference, o.title, o.file_name, u.username AS seller, o.price_minor, o.currency_code, o.status, o.release_at, o.created_at, p.status AS product_status
       FROM digital_orders o JOIN users u ON u.id = o.seller_user_id JOIN digital_products p ON p.id = o.product_id
       WHERE o.buyer_user_id = $1 ORDER BY o.id DESC LIMIT 200`,
      [req.auth!.userId],
    );
    res.json({
      orders: list.map(o => ({
        id: o.public_id, reference: o.reference, title: o.title, fileName: o.file_name, seller: o.seller, priceMinor: o.price_minor, currency: o.currency_code,
        status: o.status, releaseAt: o.release_at, createdAt: o.created_at,
        canDownload: o.status !== 'refunded' && o.product_status !== 'removed', canReport: o.status === 'held',
      })),
    });
  });

  router.post('/uploads', perMember('shop-upload', 86_400_000, 40), async (req, res) => {
    const body = parse(UploadBody, req.body);
    const uploadId = randomUUID();
    res.status(201).json({ uploadId, url: await openFiles(services).uploadUrl(`uploads/${req.auth!.publicId}/${uploadId}`, body.fileSize) });
  });

  router.post('/products', saveLimit, async (req, res) => {
    const body = parse(ProductBody, req.body);
    if (!body.uploadId || !body.fileName) throw badRequest('validation_failed', 'Choose the file to sell.', { file: ['Choose the file to sell.'] });
    const userId = req.auth!.userId;
    const seller = await memberInfo(pool, userId);
    requireActive(seller);
    const price = await amountToMinor(pool, seller.currency, body.price, 'price');
    const waiting = await one<{ n: string }>(pool, `SELECT count(*) AS n FROM digital_products WHERE seller_user_id = $1 AND status = 'pending'`, [userId]);
    if (Number(waiting.n) >= MAX_WAITING) throw conflict('shop.too_many_waiting', `You have ${MAX_WAITING} products waiting for approval. Wait for those first.`);
    const file = await takeUpload(req.auth!.publicId, body.uploadId, body.fileName);
    const row = await one<ProductRow>(
      pool,
      `INSERT INTO digital_products AS p (seller_user_id, title, description, category, price_minor, currency_code, file_key, file_name, file_size)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${COLUMNS}`,
      [userId, body.title, body.description, body.category, price.toString(), seller.currency, file.key, body.fileName, file.size],
    ).catch(async (err: unknown) => {
      await discard(file.key);
      throw err;
    });
    res.status(201).json({ product: own(row) });
  });

  // Every edit waits for approval again. Buyers keep the file they bought.
  router.put('/products/:id', saveLimit, async (req, res) => {
    const id = uuid(req.params.id);
    const body = parse(ProductBody, req.body);
    if (Boolean(body.uploadId) !== Boolean(body.fileName)) throw badRequest('validation_failed', 'Choose the file again.', { file: ['Choose the file again.'] });
    const userId = req.auth!.userId;
    requireActive(await memberInfo(pool, userId));
    const current = await maybeOne<{ status: string }>(pool, 'SELECT status FROM digital_products WHERE public_id = $1 AND seller_user_id = $2', [id, userId]);
    if (!current) throw notFound();
    if (current.status === 'removed') throw conflict('shop.removed', 'Staff removed this product, so it cannot be changed.');
    const file = body.uploadId && body.fileName ? await takeUpload(req.auth!.publicId, body.uploadId, body.fileName) : null;
    const { product, oldKey } = await withTransaction(pool, async db => {
      const before = await lockProduct(db, id);
      if (before.status === 'removed') throw conflict('shop.removed', 'Staff removed this product, so it cannot be changed.');
      const price = await amountToMinor(db, before.currency_code, body.price, 'price');
      const row = await one<ProductRow>(
        db,
        `UPDATE digital_products AS p SET title = $2, description = $3, category = $4, price_minor = $5, file_key = $6, file_name = $7, file_size = $8,
           status = 'pending', version = version + 1, review_note = NULL WHERE p.id = $1 RETURNING ${COLUMNS}`,
        [before.id, body.title, body.description, body.category, price.toString(), file?.key ?? before.file_key, file ? body.fileName : before.file_name, file?.size ?? before.file_size],
      );
      return { product: row, oldKey: before.file_key };
    }).catch(async (err: unknown) => {
      if (file) await discard(file.key);
      throw err;
    });
    // The replaced file goes unless someone bought it. No new order can name it: the product points elsewhere now.
    if (file && !(await maybeOne(pool, 'SELECT 1 FROM digital_orders WHERE file_key = $1 LIMIT 1', [oldKey]))) await discard(oldKey);
    res.json({ product: own(product) });
  });

  // Take an approved product off sale and put it back, without a new approval (nothing about it changed).
  for (const [action, from, to] of [['hide', 'approved', 'hidden'], ['show', 'hidden', 'approved']] as const) {
    router.post(`/products/:id/${action}`, async (req, res) => {
      const done = await maybeOne(
        pool, 'UPDATE digital_products SET status = $3 WHERE public_id = $1 AND seller_user_id = $2 AND status = $4 RETURNING id',
        [uuid(req.params.id), req.auth!.userId, to, from],
      );
      if (!done) throw notFound();
      res.json({ ok: true });
    });
  }

  router.post('/orders', async (req, res) => {
    const body = parse(BuyBody, req.body);
    const result = await idempotent(pool, req, 'shop.buy', async db => ({
      status: 201, body: { ok: true, ...await buyProduct(db, req.auth!.userId, body.productId, body.priceMinor) },
    }));
    // The buyer's receipt (owner, 2026-12-21).
    if (!result.replayed) await sendNewReceiptsQuietly(services);
    res.status(result.status).json(result.body);
  });

  router.get('/orders/:id/download', downloadLimit, async (req, res) => {
    const order = await maybeOne<{ file_key: string; file_name: string; allowed: boolean }>(
      pool,
      `SELECT o.file_key, o.file_name, o.status <> 'refunded' AND p.status <> 'removed' AS allowed
       FROM digital_orders o JOIN digital_products p ON p.id = o.product_id WHERE o.public_id = $1 AND o.buyer_user_id = $2`,
      [uuid(req.params.id), req.auth!.userId],
    );
    if (!order) throw notFound();
    if (!order.allowed) throw conflict('shop.no_download', 'This file can no longer be downloaded.');
    res.json({ url: await openFiles(services).downloadUrl(order.file_key, order.file_name) });
  });

  // While the price is held, a report stops the payment until staff decide.
  router.post('/orders/:id/problem', async (req, res) => {
    const { message } = parse(ProblemBody, req.body);
    const done = await maybeOne(
      pool,
      `UPDATE digital_orders SET status = 'disputed', problem = $3, problem_at = now()
       WHERE public_id = $1 AND buyer_user_id = $2 AND status = 'held' RETURNING id`,
      [uuid(req.params.id), req.auth!.userId, message],
    );
    if (!done) throw conflict('shop.cannot_report', 'This order can no longer be reported here. Contact support.');
    res.json({ ok: true });
  });

  return router;
}
