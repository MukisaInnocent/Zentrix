import type { PoolClient } from '../../db/pool.js';
import type { Db } from '../../db/sql.js';
import { maybeOne, one, rows } from '../../db/sql.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import type { Services } from '../../services.js';
import { moneyTx } from '../ledger/idempotency.js';
import { accountId, InsufficientFundsError, move, post, type Leg } from '../ledger/ledger.js';
import { getSetting } from '../settings/registry.js';
import { memberInfo, newReference, requireActive, settleDebt, spendLegs } from '../wallet/service.js';

// Shop money (owner, 2026-12-18). Purchase: the buyer's deposit balance, then main balance -> the seller's
// member_sales_hold, the whole price. Release after the hold: commission -> platform_revenue, the rest -> the seller's
// main balance (withdrawable). Refund while held: the exact amounts back to the balances they came from. Buyers see
// only products in their own currency, so no sale converts money.

export interface OrderRow {
  id: string; public_id: string; reference: string; seller_user_id: string; buyer_user_id: string; title: string;
  price_minor: string; commission_minor: string; from_deposit_minor: string; from_main_minor: string;
  currency_code: string; status: 'held' | 'disputed' | 'released' | 'refunded';
}

export async function buyProduct(db: PoolClient, buyerId: number, productId: string, priceMinor: string): Promise<{ reference: string; orderId: string; title: string }> {
  const buyer = await memberInfo(db, buyerId);
  requireActive(buyer);
  const product = await maybeOne<{ id: string; seller_user_id: string; title: string; price_minor: string; currency_code: string; file_key: string; file_name: string; status: string; seller_status: string }>(
    db,
    `SELECT p.id, p.seller_user_id, p.title, p.price_minor, p.currency_code, p.file_key, p.file_name, p.status, u.status AS seller_status
     FROM digital_products p JOIN users u ON u.id = p.seller_user_id WHERE p.public_id = $1 FOR SHARE OF p`,
    [productId],
  );
  if (!product || product.status !== 'approved' || product.seller_status !== 'active' || product.currency_code !== buyer.currency) {
    throw conflict('shop.unavailable', 'This product is not on sale now.');
  }
  const sellerId = Number(product.seller_user_id);
  if (sellerId === buyerId) throw badRequest('shop.own_product', 'This is your own product.');
  if (await maybeOne(db, `SELECT 1 FROM digital_orders WHERE product_id = $1 AND buyer_user_id = $2 AND status <> 'refunded'`, [product.id, buyerId])) {
    throw conflict('shop.already_bought', 'You already bought this. Find it under My purchases.');
  }
  // The buyer pays the price they saw, never a newer one.
  if (product.price_minor !== priceMinor) throw conflict('shop.price_changed', 'The price has changed. Check the new price and try again.');

  const price = BigInt(product.price_minor);
  const terms = await getSetting(db, 'shop.terms');
  // Rounded down, so the seller always receives something.
  const commission = (price * BigInt(terms.commissionBp)) / 10_000n;
  const hold = await accountId(db, { kind: 'member_sales_hold', userId: sellerId, currency: buyer.currency });
  const legs = await spendLegs(db, buyerId, buyer.currency, price, hold);
  const deposit = await accountId(db, { kind: 'member_deposit', userId: buyerId, currency: buyer.currency });
  const fromDeposit = legs.reduce((sum, l) => (l.account === deposit && l.side === 'debit' ? sum + l.amountMinor : sum), 0n);
  const reference = newReference('SP');
  let txn: number;
  try {
    txn = await post(db, { kind: 'shop_purchase', memo: `Shop: ${product.title}`, refType: 'shop_order', refId: reference, actorUserId: buyerId, legs });
  } catch (err) {
    if (err instanceof InsufficientFundsError) throw badRequest('insufficient_funds', 'Your deposit and balance together are too low. Deposit money first.');
    throw err;
  }
  const order = await one<{ public_id: string }>(
    db,
    `INSERT INTO digital_orders (reference, product_id, seller_user_id, buyer_user_id, title, file_key, file_name, price_minor, commission_minor,
       from_deposit_minor, from_main_minor, currency_code, release_at, purchase_txn)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now() + $13 * interval '1 day', $14) RETURNING public_id`,
    [reference, product.id, sellerId, buyerId, product.title, product.file_key, product.file_name, price.toString(), commission.toString(),
      fromDeposit.toString(), (price - fromDeposit).toString(), buyer.currency, terms.holdDays, txn],
  );
  return { reference, orderId: order.public_id, title: product.title };
}

export async function lockOrder(db: Db, publicId: string): Promise<OrderRow> {
  const order = await maybeOne<OrderRow>(
    db,
    `SELECT id, public_id, reference, seller_user_id, buyer_user_id, title, price_minor, commission_minor,
            from_deposit_minor, from_main_minor, currency_code, status
     FROM digital_orders WHERE public_id = $1 FOR UPDATE`,
    [publicId],
  );
  if (!order) throw notFound();
  return order;
}

// Closes an order whose price is still held: 'released' pays the seller, 'refunded' pays the buyer back.
export async function closeOrder(db: PoolClient, order: OrderRow, outcome: 'released' | 'refunded', staff: { id: number; note: string } | null): Promise<void> {
  if (order.status !== 'held' && order.status !== 'disputed') throw conflict('shop.order_closed', 'This order is already closed.');
  const sellerId = Number(order.seller_user_id);
  const buyerId = Number(order.buyer_user_id);
  if (staff && (staff.id === sellerId || staff.id === buyerId)) throw forbidden('admin.self_action', 'Another staff member must handle your own order.');
  const currency = order.currency_code;
  const price = BigInt(order.price_minor);
  const commission = BigInt(order.commission_minor);
  const hold = await accountId(db, { kind: 'member_sales_hold', userId: sellerId, currency });
  const legs: Leg[] = [];
  if (outcome === 'released') {
    legs.push(...move(hold, await accountId(db, { kind: 'member_main', userId: sellerId, currency }), price - commission));
    if (commission > 0n) legs.push(...move(hold, await accountId(db, { kind: 'platform_revenue', currency }), commission));
  } else {
    const deposit = BigInt(order.from_deposit_minor);
    const main = BigInt(order.from_main_minor);
    if (deposit > 0n) legs.push(...move(hold, await accountId(db, { kind: 'member_deposit', userId: buyerId, currency }), deposit));
    if (main > 0n) legs.push(...move(hold, await accountId(db, { kind: 'member_main', userId: buyerId, currency }), main));
  }
  const txn = await post(db, {
    kind: outcome === 'released' ? 'shop_release' : 'shop_refund', memo: `${outcome === 'released' ? 'Shop sale' : 'Shop refund'}: ${order.title}`,
    refType: 'shop_order', refId: order.reference, actorUserId: staff?.id ?? null, legs,
  });
  await db.query(
    'UPDATE digital_orders SET status = $2, closing_txn = $3, closed_at = now(), resolved_by = $4, resolution_note = $5 WHERE id = $1',
    [order.id, outcome, txn, staff?.id ?? null, staff?.note ?? null],
  );
  // Money that reached a main balance repays any debt first.
  await settleDebt(db, outcome === 'released' ? sellerId : buyerId, currency);
}

// Pays sellers whose hold has ended. Runs with the balance check (hourly on AWS). Reported orders and sellers whose
// account is on hold wait. Each order is its own transaction, so one failure never blocks the others.
export async function releaseShopSales(services: Pick<Services, 'pool' | 'logger'>): Promise<number> {
  const waiting = await rows<{ public_id: string }>(
    services.pool,
    `SELECT o.public_id FROM digital_orders o JOIN users u ON u.id = o.seller_user_id
     WHERE o.status = 'held' AND o.release_at <= now() AND u.status = 'active' ORDER BY o.release_at LIMIT 200`,
  );
  let paid = 0;
  for (const { public_id } of waiting) {
    try {
      const done = await moneyTx(services.pool, async db => {
        const order = await lockOrder(db, public_id);
        // Reported, refunded or paid by another run since the list was read.
        if (order.status !== 'held') return false;
        // The seller's account may have been put on hold since then too.
        if (!(await maybeOne(db, `SELECT 1 FROM users WHERE id = $1 AND status = 'active'`, [order.seller_user_id]))) return false;
        await closeOrder(db, order, 'released', null);
        return true;
      });
      if (done) paid += 1;
    } catch (err) {
      services.logger.error({ err, order: public_id }, 'shop sale not released');
    }
  }
  return paid;
}
