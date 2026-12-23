import { Router, type Response } from 'express';
import { z } from 'zod';
import { limiter } from '../../http/rate-limit.js';
import { parse } from '../../http/validate.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { toDecimalString } from '../../lib/money.js';
import type { Services } from '../../services.js';
import { audit } from '../audit/audit.js';
import { requireAuth, requireStaff } from '../auth/middleware.js';
import { countReceipts, findReceipts, KIND_TITLE, listMemberReceipts, receiptByNumber, receiptsPdf, receiptView, type ReceiptFilter } from './service.js';

// Receipts (owner, 2026-12-21). Members list and download their own; finance staff and admins find any receipt and
// export a period for the Uganda Revenue Authority: a register (CSV) and the receipts themselves (PDF, in parts so
// each file stays within the API's response size).

const ReceiptNumber = z.string().regex(/^RC-[0-9]{4}-[0-9]{7}$/);
const HOUR = 60 * 60 * 1000;
export const PDF_PART_SIZE = 250;

function sendPdf(res: Response, bytes: Uint8Array, fileName: string): void {
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${fileName}"`, 'Cache-Control': 'no-store' });
  res.send(Buffer.from(bytes));
}

export function receiptsRouter(services: Services): Router {
  const { pool } = services;
  const router = Router();
  router.use(requireAuth);

  router.get('/', async (req, res) => {
    res.json({ receipts: await listMemberReceipts(pool, req.auth!.userId) });
  });

  router.get('/:number/pdf', limiter(pool, { name: 'receipt-pdf', windowMs: HOUR, limit: 120, key: req => `u${req.auth!.userId}` }), async (req, res) => {
    const number = ReceiptNumber.safeParse(req.params.number);
    const r = number.success ? await receiptByNumber(pool, number.data) : null;
    // Someone else's receipt answers exactly like a missing one.
    if (!r || Number(r.user_id) !== req.auth!.userId) throw notFound();
    sendPdf(res, await receiptsPdf(pool, [r], `Receipt ${r.number}`), `${r.number}.pdf`);
  });
  return router;
}

// The period in East Africa Time: from the start of `from` to the end of `to`.
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { error: 'Use YYYY-MM-DD.' });
const FilterQuery = z.object({
  from: Day, to: Day,
  kind: z.enum(['activation', 'shop_purchase', 'withdrawal']).optional(),
  q: z.string().trim().max(60).optional(),
});
const ListQuery = FilterQuery.extend({ page: z.coerce.number().int().min(1).max(10_000).default(1) });
const PdfQuery = FilterQuery.extend({ part: z.coerce.number().int().min(1).max(10_000).default(1) });

function toFilter(q: z.infer<typeof FilterQuery>): ReceiptFilter {
  const from = new Date(`${q.from}T00:00:00+03:00`);
  const to = new Date(new Date(`${q.to}T00:00:00+03:00`).getTime() + 24 * HOUR);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw badRequest('validation_failed', 'Choose a valid period.');
  return { from, to, kind: q.kind, q: q.q || undefined };
}

// A spreadsheet cell; a leading =, +, - or @ would run as a formula in Excel.
function cell(value: string | null | undefined): string {
  let v = value ?? '';
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

const eat = (d: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Kampala', dateStyle: 'short', timeStyle: 'short' }).format(d);

export function receiptsAdminRouter(services: Services): Router {
  const { pool } = services;
  const router = Router();
  const PAGE = 50;

  router.get('/', requireStaff('finance'), async (req, res) => {
    const q = parse(ListQuery, req.query);
    const filter = toFilter(q);
    const [list, summary] = await Promise.all([findReceipts(pool, filter, PAGE + 1, (q.page - 1) * PAGE), countReceipts(pool, filter)]);
    res.json({
      page: q.page, hasMore: list.length > PAGE, count: summary.n, totals: summary.totals,
      pdfParts: Math.ceil(summary.n / PDF_PART_SIZE), partSize: PDF_PART_SIZE,
      receipts: list.slice(0, PAGE).map(r => ({ ...receiptView(r), member: r.username })),
    });
  });

  router.get('/export.csv', requireStaff('finance'), async (req, res) => {
    const q = parse(FilterQuery, req.query);
    const filter = toFilter(q);
    const list = await findReceipts(pool, filter, 100_000);
    await audit(pool, req, { action: 'receipts.export_csv', targetType: 'receipts', targetId: `${q.from}..${q.to}`, after: { rows: list.length, kind: q.kind ?? 'all' } });
    const header = ['Receipt number', 'Date (EAT)', 'Type', 'Description', 'Member', 'Phone', 'Email', 'Country', 'Currency', 'Total',
      'Paid with', 'Payment reference', 'Transaction ID', 'Paid to'];
    const lines = list.map(r => [
      r.number, eat(r.issued_at), KIND_TITLE[r.kind], r.lines.map(l => l.label).join('; '), r.details.username, r.details.phone, r.details.email,
      r.details.country, r.currency_code, toDecimalString(BigInt(r.total_minor), r.exponent), r.details.method, r.details.paymentRef,
      r.details.transactionId, r.details.paidTo,
    ].map(cell).join(','));
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="receipts-${q.from}-to-${q.to}.csv"`, 'Cache-Control': 'no-store' });
    // A byte-order mark so Excel reads names with accents correctly.
    res.send(`\uFEFF${[header.join(','), ...lines].join('\r\n')}\r\n`);
  });

  router.get('/export.pdf', requireStaff('finance'), async (req, res) => {
    const q = parse(PdfQuery, req.query);
    const filter = toFilter(q);
    const list = await findReceipts(pool, filter, PDF_PART_SIZE, (q.part - 1) * PDF_PART_SIZE);
    if (list.length === 0) throw notFound('receipts.none', 'No receipts in this part of the period.');
    await audit(pool, req, { action: 'receipts.export_pdf', targetType: 'receipts', targetId: `${q.from}..${q.to}`, after: { part: q.part, rows: list.length, kind: q.kind ?? 'all' } });
    sendPdf(res, await receiptsPdf(pool, list, `Receipts ${q.from} to ${q.to} (part ${q.part})`), `receipts-${q.from}-to-${q.to}-part-${q.part}.pdf`);
  });

  router.get('/:number/pdf', requireStaff('finance', 'support'), async (req, res) => {
    const number = ReceiptNumber.safeParse(req.params.number);
    const r = number.success ? await receiptByNumber(pool, number.data) : null;
    if (!r) throw notFound();
    sendPdf(res, await receiptsPdf(pool, [r], `Receipt ${r.number}`), `${r.number}.pdf`);
  });
  return router;
}
