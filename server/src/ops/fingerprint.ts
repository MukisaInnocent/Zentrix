import { createHash } from 'node:crypto';
import type { Pool } from '../db/pool.js';

// Account move (owner, 2026-11-30, docs/MIGRATION.md): a read-only fingerprint of the whole database, taken on the
// old database after the freeze and on the new one after the restore. The move goes ahead only if the two are
// identical. Every table's rows are hashed in full (order-independent: the md5 of the sorted md5s of each row's
// text), with UTC timestamps so both sides print them the same way. Sequences, the app role's grants and a readable
// money summary are included. rate_limits is left out of the hashes (it can change during the freeze; it holds only
// counters).
export interface Fingerprint {
  takenAt: string;
  database: string;
  migrations: { count: number; latest: string | null };
  tables: Record<string, { rows: number; md5: string }>;
  sequences: Record<string, string | null>;
  appRoleGrants: string;
  money: { currency: string; ledgerEntries: number; debitMinor: string; creditMinor: string; accounts: number; balanceMinor: string }[];
  digest: string;
}

const VOLATILE = new Set(['rate_limits']);

export async function databaseFingerprint(pool: Pool): Promise<Fingerprint> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`SET LOCAL TIME ZONE 'UTC'`);
    await client.query(`SET LOCAL extra_float_digits = 3`);
    const db = (await client.query<{ d: string }>('SELECT current_database() AS d')).rows[0]!.d;
    const names = (await client.query<{ t: string }>(
      `SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)).rows.map(r => r.t);
    const tables: Fingerprint['tables'] = {};
    for (const t of names) {
      if (VOLATILE.has(t)) continue;
      const q = `SELECT count(*)::int AS n, coalesce(md5(string_agg(h, '' ORDER BY h)), '') AS m
                 FROM (SELECT md5(x::text) AS h FROM public.${quoteIdent(t)} x) s`;
      const r = (await client.query<{ n: number; m: string }>(q)).rows[0]!;
      tables[t] = { rows: r.n, md5: r.m };
    }
    const sequences: Fingerprint['sequences'] = {};
    for (const s of (await client.query<{ name: string; v: string | null }>(
      `SELECT sequencename AS name, last_value::text AS v FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename`)).rows) {
      sequences[s.name] = s.v;
    }
    const grants = (await client.query<{ g: string }>(
      `SELECT coalesce(md5(string_agg(table_name || ':' || privilege_type, ',' ORDER BY table_name, privilege_type)), '') AS g
       FROM information_schema.role_table_grants WHERE grantee = 'zentrix_app' AND table_schema = 'public'`)).rows[0]!.g;
    const migrations = names.includes('pgmigrations')
      ? (await client.query<{ n: number; latest: string | null }>(`SELECT count(*)::int AS n, max(name) AS latest FROM pgmigrations`)).rows[0]!
      : { n: 0, latest: null };
    const money = (await client.query<{ currency: string; entries: number; debit: string; credit: string; accounts: number; balance: string }>(
      `SELECT c.code AS currency,
              coalesce(e.entries, 0) AS entries, coalesce(e.debit, '0') AS debit, coalesce(e.credit, '0') AS credit,
              coalesce(a.accounts, 0) AS accounts, coalesce(a.balance, '0') AS balance
       FROM currencies c
       LEFT JOIN (SELECT currency_code, count(*)::int AS entries,
                         coalesce(sum(amount_minor) FILTER (WHERE side = 'debit'), 0)::text AS debit,
                         coalesce(sum(amount_minor) FILTER (WHERE side = 'credit'), 0)::text AS credit
                  FROM ledger_entries GROUP BY currency_code) e ON e.currency_code = c.code
       LEFT JOIN (SELECT currency_code, count(*)::int AS accounts, sum(balance_minor)::text AS balance
                  FROM accounts GROUP BY currency_code) a ON a.currency_code = c.code
       WHERE a.accounts IS NOT NULL OR e.entries IS NOT NULL
       ORDER BY c.code`)).rows.map(r => ({
      currency: r.currency.trim(), ledgerEntries: r.entries, debitMinor: r.debit, creditMinor: r.credit, accounts: r.accounts, balanceMinor: r.balance,
    }));
    await client.query('COMMIT');
    const body = { tables, sequences, appRoleGrants: grants, migrations: { count: migrations.n, latest: migrations.latest }, money };
    const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    return { takenAt: new Date().toISOString(), database: db, ...body, digest };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

// Account move: proves the copied DATA_ENCRYPTION_KEY opens every stored authenticator secret (staff would be
// locked out otherwise). Returns counts only; no secret leaves the function.
export async function checkEncryptionKey(pool: Pool, key: Buffer): Promise<{ secrets: number; opened: number; failed: number }> {
  const { openTotpSecret } = await import('../modules/auth/totp.js');
  const { rows } = await pool.query<{ secret_ciphertext: Buffer }>('SELECT secret_ciphertext FROM totp_credentials');
  let opened = 0;
  for (const r of rows) {
    try {
      openTotpSecret(key, r.secret_ciphertext);
      opened++;
    } catch {
      // counted below
    }
  }
  return { secrets: rows.length, opened, failed: rows.length - opened };
}
