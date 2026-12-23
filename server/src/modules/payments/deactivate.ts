import type { PoolClient } from '../../db/pool.js';
import { maybeOne, one, rows } from '../../db/sql.js';
import { conflict } from '../../lib/errors.js';
import { InsufficientFundsError, post, type Leg } from '../ledger/ledger.js';
import { takeBack, type MovedReward, type PaidReward } from '../referrals/reassign.js';
import { setActor } from './common.js';

// An admin deactivates a member who was activated by mistake (owner, 2026-12-23: "humans make mistakes").
//   1. The referral rewards the activation paid are taken back from their receivers (a debt where the receiver
//      already used the money, repaid by their next referral earnings), and rewards still waiting are cancelled.
//   2. The activation fee is reversed: the opposite of the activation's own ledger transaction, so the money leaves
//      platform revenue and goes back where it came from (the payment method's recorded cash).
//   3. The membership moves to membership_revocations, the confirming payment shows 'reversed' and the receipt is
//      marked cancelled. The member can activate again later with a new payment.
// Only activations from a payment (a confirmed claim, a provider payment or Activate, paid to admin) are reversed
// here; a voucher or Pay For Client activation moved money between members and is refused.

export interface Deactivation {
  receiptNo: string;
  feeMinor: string;
  currency: string;
  receiptNumber: string | null;
  rewards: MovedReward[];
}

export async function deactivateMember(db: PoolClient, staffId: number, userId: number, reason: string): Promise<Deactivation> {
  // The member's row is the lock: every activation path locks it too, so nothing activates them meanwhile.
  const user = await one<{ username: string }>(db, 'SELECT username FROM users WHERE id = $1 FOR UPDATE', [userId]);
  const m = await maybeOne<{ receipt_no: string; fee_minor: string; currency_code: string; ledger_transaction_id: string; activated_at: Date; kind: string }>(
    db,
    `SELECT m.receipt_no, m.fee_minor::text, m.currency_code, m.ledger_transaction_id, m.activated_at, t.kind
       FROM memberships m JOIN ledger_transactions t ON t.id = m.ledger_transaction_id WHERE m.user_id = $1`,
    [userId],
  );
  if (!m) throw conflict('member.not_activated', 'This member is not activated.');
  if (m.kind !== 'activation_fee') {
    throw conflict('member.deactivate_unsupported', 'This account was activated with a voucher or Pay For Client, so the money came from another member. It cannot be reversed here.');
  }

  try {
    // 1. Referral rewards.
    const paid = await rows<PaidReward>(
      db,
      `SELECT r.id, r.referrer_user_id, r.level, r.status, r.amount_minor, r.currency_code, r.source_amount_minor, r.source_currency_code,
              u.username AS receiver
         FROM referral_rewards r JOIN users u ON u.id = r.referrer_user_id
        WHERE r.referred_user_id = $1 AND r.status IN ('credited', 'pending') ORDER BY r.level FOR UPDATE OF r`,
      [userId],
    );
    const rewards: MovedReward[] = [];
    for (const r of paid) {
      let owed = 0n;
      if (r.status === 'pending') {
        await db.query(`UPDATE referral_rewards SET status = 'cancelled' WHERE id = $1`, [r.id]);
      } else {
        owed = await takeBack(db, r, `Level ${r.level} referral reward from @${user.username} taken back: activation reversed`, `REF-L${r.level}-${userId}`, staffId);
        await db.query(`UPDATE referral_rewards SET status = 'reversed', reversed_at = now() WHERE id = $1`, [r.id]);
      }
      rewards.push({
        member: user.username, level: r.level, from: r.receiver, to: null,
        amountMinor: r.source_amount_minor ?? r.amount_minor ?? '0', currency: r.source_currency_code ?? r.currency_code,
        debtMinor: owed.toString(), debtCurrency: r.currency_code,
        takenBack: r.status === 'credited' ? { rewardId: r.id, userId: Number(r.referrer_user_id), amountMinor: r.amount_minor!, currency: r.currency_code } : null,
      });
    }

    // 2. The fee: every entry of the activation's transaction, the other way round.
    const entries = await rows<{ account_id: string; side: 'debit' | 'credit'; amount_minor: string }>(
      db, 'SELECT account_id, side, amount_minor::text FROM ledger_entries WHERE transaction_id = $1 ORDER BY id', [m.ledger_transaction_id],
    );
    const legs: Leg[] = entries.map(e => ({ account: Number(e.account_id), side: e.side === 'debit' ? 'credit' : 'debit', amountMinor: BigInt(e.amount_minor) }));
    const reversal = await post(db, {
      kind: 'activation_reversal', memo: `Activation of @${user.username} reversed by an admin: ${reason}`, refType: 'membership', refId: m.receipt_no,
      actorUserId: staffId, legs,
    });

    // 3. The records.
    await db.query(
      `INSERT INTO membership_revocations (user_id, receipt_no, fee_minor, currency_code, ledger_transaction_id, activated_at, reversal_transaction_id, revoked_by, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [userId, m.receipt_no, m.fee_minor, m.currency_code, m.ledger_transaction_id, m.activated_at, reversal, staffId, reason],
    );
    await db.query(`SELECT set_config('zentrix.membership_revoke', 'on', true)`);
    await db.query('DELETE FROM memberships WHERE user_id = $1', [userId]);
    await db.query(`SELECT set_config('zentrix.membership_revoke', '', true)`);
    await setActor(db, staffId, `Activation reversed: ${reason}`);
    await db.query(`UPDATE deposits SET status = 'reversed' WHERE ledger_transaction_id = $1 AND status = 'confirmed' AND purpose = 'activation'`, [m.ledger_transaction_id]);
    const receipt = await maybeOne<{ number: string }>(db, `SELECT number FROM receipts WHERE kind = 'activation' AND source_ref = $1`, [m.receipt_no]);
    if (receipt) {
      await db.query('INSERT INTO receipt_cancellations (receipt_number, reason, cancelled_by) VALUES ($1, $2, $3)', [receipt.number, `Activation reversed: ${reason}`.slice(0, 500), staffId]);
    }
    return { receiptNo: m.receipt_no, feeMinor: m.fee_minor, currency: m.currency_code, receiptNumber: receipt?.number ?? null, rewards };
  } catch (err) {
    if (err instanceof InsufficientFundsError) {
      throw conflict(
        'member.reversal_short',
        err.accountKind === 'payment_clearing'
          ? 'The payment method this fee was recorded on now holds less than the fee (money was moved out). Move it back with a Treasury channel transfer first. Nothing was changed.'
          : 'Platform revenue is too low to reverse this activation fee. Nothing was changed.',
      );
    }
    throw err;
  }
}
