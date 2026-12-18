import { Router } from 'express';
import { z } from 'zod';
import { maybeOne, rows } from '../../db/sql.js';
import { withTransaction } from '../../db/tx.js';
import { parse } from '../../http/validate.js';
import { conflict, forbidden, notFound } from '../../lib/errors.js';
import type { Services } from '../../services.js';
import { audit } from '../audit/audit.js';
import { requireStaff } from '../auth/middleware.js';
import { idempotent } from '../ledger/idempotency.js';
import { COLUMNS, lockProduct, openFiles, own, PAGE, plainText, uuid, type ProductRow } from './routes.js';
import { closeOrder, lockOrder } from './service.js';

// Staff side of the shop (owner, 2026-12-18): support and admins approve or reject products, admins remove them, and
// finance and admins settle orders whose price is still held. Nobody handles their own product or order.

const Page = z.coerce.number().int().min(1).max(1000).default(1);
const ProductsQuery = z.object({ status: z.enum(['pending', 'approved', 'rejected', 'hidden', 'removed']).default('pending'), page: Page });
const OrdersQuery = z.object({ status: z.enum(['held', 'disputed', 'released', 'refunded']).default('disputed'), page: Page });
const Note = z.string().trim().min(3, { error: 'Give a reason.' }).max(300).regex(plainText);
const ApproveBody = z.strictObject({ version: z.int().min(1) });
const RejectBody = z.strictObject({ version: z.int().min(1), note: Note });
const NoteBody = z.strictObject({ note: Note });

export function shopAdminRouter(services: Services): Router {
  const { pool } = services;
  const router = Router();

  router.get('/products', requireStaff('support', 'finance'), async (req, res) => {
    const { status, page } = parse(ProductsQuery, req.query);
    const list = await rows<ProductRow & { seller: string; sales: string }>(
      pool,
      `SELECT ${COLUMNS}, u.username AS seller, (SELECT count(*) FROM digital_orders o WHERE o.product_id = p.id AND o.status <> 'refunded') AS sales
       FROM digital_products p JOIN users u ON u.id = p.seller_user_id WHERE p.status = $1
       ORDER BY CASE WHEN $1 = 'pending' THEN p.id ELSE -p.id END LIMIT $2 OFFSET $3`,
      [status, PAGE + 1, (page - 1) * PAGE],
    );
    res.json({ page, hasMore: list.length > PAGE, products: list.slice(0, PAGE).map(p => ({ ...own(p), seller: p.seller, sales: Number(p.sales) })) });
  });

  // Staff open the file to check it.
  router.get('/products/:id/file', requireStaff('support', 'finance'), async (req, res) => {
    const p = await maybeOne<ProductRow>(pool, `SELECT ${COLUMNS} FROM digital_products p WHERE p.public_id = $1`, [uuid(req.params.id)]);
    if (!p) throw notFound();
    const url = await openFiles(services).downloadUrl(p.file_key, p.file_name);
    await audit(pool, req, { action: 'shop.file_opened', targetType: 'digital_product', targetId: p.public_id });
    res.json({ url });
  });

  for (const action of ['approve', 'reject'] as const) {
    router.post(`/products/:id/${action}`, requireStaff('support'), async (req, res) => {
      const id = uuid(req.params.id);
      const body: { version: number; note?: string } = action === 'approve' ? parse(ApproveBody, req.body) : parse(RejectBody, req.body);
      await withTransaction(pool, async db => {
        const before = await lockProduct(db, id);
        if (Number(before.seller_user_id) === req.auth!.userId) throw forbidden('admin.self_action', 'Another staff member must review your own product.');
        if (before.status !== 'pending' || before.version !== body.version) throw conflict('shop.changed', 'This product changed since you opened it. Refresh and check it again.');
        const status = action === 'approve' ? 'approved' : 'rejected';
        await db.query('UPDATE digital_products SET status = $2, review_note = $3, reviewed_by = $4, reviewed_at = now() WHERE id = $1', [before.id, status, body.note ?? null, req.auth!.userId]);
        await audit(db, req, { action: `shop.product_${status}`, targetType: 'digital_product', targetId: id, before: own(before), after: { status, version: before.version }, reason: body.note });
      });
      res.json({ ok: true });
    });
  }

  // Removing is final: no more sales or downloads, and every order still held waits for a staff decision.
  router.post('/products/:id/remove', requireStaff('admin'), async (req, res) => {
    const id = uuid(req.params.id);
    const { note } = parse(NoteBody, req.body);
    await withTransaction(pool, async db => {
      const before = await lockProduct(db, id);
      const staffId = req.auth!.userId;
      if (Number(before.seller_user_id) === staffId || await maybeOne(db, `SELECT 1 FROM digital_orders WHERE product_id = $1 AND buyer_user_id = $2 AND status IN ('held', 'disputed')`, [before.id, staffId])) {
        throw forbidden('admin.self_action', 'Another admin must remove a product you sell or bought.');
      }
      if (before.status === 'removed') throw conflict('shop.removed', 'This product is already removed.');
      await db.query(`UPDATE digital_products SET status = 'removed', review_note = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1`, [before.id, note, req.auth!.userId]);
      const held = await rows(
        db, `UPDATE digital_orders SET status = 'disputed', problem = $2, problem_at = now() WHERE product_id = $1 AND status = 'held' RETURNING reference`,
        [before.id, `Product removed by staff: ${note}`],
      );
      await audit(db, req, { action: 'shop.product_removed', targetType: 'digital_product', targetId: id, before: own(before), after: { status: 'removed', ordersToDecide: held.length }, reason: note });
    });
    res.json({ ok: true });
  });

  router.get('/orders', requireStaff('support', 'finance'), async (req, res) => {
    const { status, page } = parse(OrdersQuery, req.query);
    const list = await rows<{ public_id: string; reference: string; title: string; seller: string; buyer: string; price_minor: string; commission_minor: string; currency_code: string; status: string; problem: string | null; resolution_note: string | null; release_at: Date; created_at: Date }>(
      pool,
      `SELECT o.public_id, o.reference, o.title, s.username AS seller, b.username AS buyer, o.price_minor, o.commission_minor, o.currency_code,
              o.status, o.problem, o.resolution_note, o.release_at, o.created_at
       FROM digital_orders o JOIN users s ON s.id = o.seller_user_id JOIN users b ON b.id = o.buyer_user_id
       WHERE o.status = $1 ORDER BY o.id DESC LIMIT $2 OFFSET $3`,
      [status, PAGE + 1, (page - 1) * PAGE],
    );
    res.json({
      page, hasMore: list.length > PAGE,
      orders: list.slice(0, PAGE).map(o => ({
        id: o.public_id, reference: o.reference, title: o.title, seller: o.seller, buyer: o.buyer, priceMinor: o.price_minor, commissionMinor: o.commission_minor,
        currency: o.currency_code, status: o.status, problem: o.problem, resolutionNote: o.resolution_note, releaseAt: o.release_at, createdAt: o.created_at,
      })),
    });
  });

  for (const [action, outcome] of [['refund', 'refunded'], ['release', 'released']] as const) {
    router.post(`/orders/:id/${action}`, requireStaff('finance'), async (req, res) => {
      const id = uuid(req.params.id);
      const { note } = parse(NoteBody, req.body);
      const result = await idempotent(pool, req, `shop.${action}:${id}`, async db => {
        const order = await lockOrder(db, id);
        await closeOrder(db, order, outcome, { id: req.auth!.userId, note });
        await audit(db, req, {
          action: `shop.order_${outcome}`, targetType: 'digital_order', targetId: order.reference, before: { status: order.status },
          after: { status: outcome, priceMinor: order.price_minor, currency: order.currency_code }, reason: note,
        });
        return { status: 200, body: { ok: true } };
      });
      res.status(result.status).json(result.body);
    });
  }

  return router;
}
