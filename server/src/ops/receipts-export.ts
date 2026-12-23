import type { Pool } from '../db/pool.js';
import { findReceipts, receiptsCsv, receiptsPdf } from '../modules/receipts/service.js';

// Read-only export of every receipt (owner, 2026-12-23, for the Uganda Revenue Authority), the same register and
// PDFs as the staff console Receipts page but for all time, sent through the migrate function so the owner gets the
// files on their own machine (infra/scripts/receipts-export.ps1). A Lambda answer is at most 6 MB, so the PDFs come
// in parts: part 0 returns the register (CSV) and the count, part n (from 1) one PDF of `size` receipts.
// Runs in a READ ONLY transaction: nothing here can change data.
const ALL = { from: new Date('2000-01-01T00:00:00Z'), to: new Date('2100-01-01T00:00:00Z') };

export async function receiptsExport(pool: Pool, part: number, size: number): Promise<Record<string, unknown>> {
  if (!Number.isInteger(part) || part < 0) throw new Error('part must be 0 (the register) or a part number from 1.');
  if (!Number.isInteger(size) || size < 1 || size > 500) throw new Error('size must be between 1 and 500.');
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    let result: Record<string, unknown>;
    if (part === 0) {
      const list = await findReceipts(client, ALL, 1_000_000);
      result = { count: list.length, parts: Math.ceil(list.length / size), size, csvBase64: Buffer.from(receiptsCsv(list), 'utf8').toString('base64') };
    } else {
      const list = await findReceipts(client, ALL, size, (part - 1) * size);
      if (list.length === 0) throw new Error(`Part ${part} has no receipts.`);
      const first = list[0]!.number; const last = list[list.length - 1]!.number;
      const pdf = await receiptsPdf(client, list, `Pexerearn receipts, part ${part} (${first} to ${last})`);
      result = { part, receipts: list.length, first, last, pdfBase64: Buffer.from(pdf).toString('base64') };
    }
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
