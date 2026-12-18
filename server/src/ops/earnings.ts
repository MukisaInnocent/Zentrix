import type { Pool } from '../db/pool.js';

// Read-only earnings report (owner, 2026-12-18, for the claim against ObPay/SNAP PAY): per East Africa Time day,
// currency, company account kind and ledger transaction kind, the net amount the company's own accounts gained
// (credits less debits; these accounts are credit-normal). Company accounts: platform_revenue (activation fees less
// referral rewards and provider charges), fees (withdrawal charges) and aviator_house (Aviator profit and loss, plus
// the house funding moved in from platform_revenue, which cancels out across the two). Also activations per day.
// Runs in a READ ONLY transaction: nothing here can change data.
const COMPANY_ACCOUNTS = ['platform_revenue', 'fees', 'aviator_house'];

export interface EarningsRow { day: string; currency: string; account: string; kind: string; netMinor: string; entries: number }

export async function earningsReport(pool: Pool): Promise<{ rows: EarningsRow[]; activations: { day: string; country: string; n: number }[] }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    const ledger = await client.query<{ day: string; currency: string; account: string; kind: string; net: string; entries: string }>(
      `SELECT to_char(t.created_at AT TIME ZONE 'Africa/Kampala', 'YYYY-MM-DD') AS day, e.currency_code AS currency,
              a.kind AS account, t.kind,
              sum(CASE WHEN e.side = 'credit' THEN e.amount_minor ELSE -e.amount_minor END)::text AS net, count(*)::text AS entries
         FROM ledger_entries e
         JOIN accounts a ON a.id = e.account_id
         JOIN ledger_transactions t ON t.id = e.transaction_id
        WHERE a.kind = ANY($1)
        GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4`,
      [COMPANY_ACCOUNTS],
    );
    const activated = await client.query<{ day: string; country: string; n: string }>(
      `SELECT to_char(m.activated_at AT TIME ZONE 'Africa/Kampala', 'YYYY-MM-DD') AS day, u.country_code AS country, count(*)::text AS n
         FROM memberships m JOIN users u ON u.id = m.user_id
        GROUP BY 1, 2 ORDER BY 1, 2`,
    );
    await client.query('COMMIT');
    return {
      rows: ledger.rows.map(r => ({ day: r.day, currency: r.currency, account: r.account, kind: r.kind, netMinor: r.net, entries: Number(r.entries) })),
      activations: activated.rows.map(r => ({ day: r.day, country: r.country, n: Number(r.n) })),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
