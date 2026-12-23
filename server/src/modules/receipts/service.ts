import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';
import type { Db } from '../../db/sql.js';
import { maybeOne, rows } from '../../db/sql.js';
import { toDecimalString } from '../../lib/money.js';
import type { Services } from '../../services.js';
import { sendTemplated } from '../email/templates.js';
import { getSetting } from '../settings/registry.js';

// Receipts (owner, 2026-12-21): one for every activation fee, digital product purchase and paid withdrawal, written
// by database triggers (migration 0049) and never changed. Members download theirs as PDF; staff export them for the
// Uganda Revenue Authority. The PDF is drawn from the stored snapshot each time, with the issuer details from the
// setting receipts.issuer.

export type ReceiptKind = 'activation' | 'shop_purchase' | 'withdrawal';

export const KIND_TITLE: Record<ReceiptKind, string> = {
  activation: 'Account activation fee',
  shop_purchase: 'Digital product purchase',
  withdrawal: 'Withdrawal',
};

interface ReceiptRow {
  number: string; kind: ReceiptKind; source_ref: string; user_id: string; currency_code: string; total_minor: string;
  lines: { label: string; amountMinor: string }[]; details: Record<string, string | undefined>; issued_at: Date; backfilled: boolean;
  exponent: number; cancelled_at: Date | null; cancel_reason: string | null;
}

export interface ReceiptView {
  number: string; kind: ReceiptKind; title: string; reference: string; currency: string; totalMinor: string;
  lines: { label: string; amountMinor: string }[]; details: Record<string, string | undefined>; issuedAt: Date;
  // A receipt whose payment was reversed (an activation made by mistake) stays, marked cancelled.
  cancelledAt: Date | null; cancelReason: string | null;
}

export const RECEIPT_SELECT = `SELECT r.number, r.kind, r.source_ref, r.user_id, r.currency_code, r.total_minor::text, r.lines, r.details,
  r.issued_at, r.backfilled, c.exponent, rc.cancelled_at, rc.reason AS cancel_reason
  FROM receipts r JOIN currencies c ON c.code = r.currency_code LEFT JOIN receipt_cancellations rc ON rc.receipt_number = r.number`;

export const receiptView = (r: ReceiptRow): ReceiptView => ({
  number: r.number, kind: r.kind, title: KIND_TITLE[r.kind], reference: r.source_ref, currency: r.currency_code, totalMinor: r.total_minor,
  lines: r.lines, details: r.details, issuedAt: r.issued_at, cancelledAt: r.cancelled_at, cancelReason: r.cancel_reason,
});

export async function listMemberReceipts(db: Db, userId: number): Promise<ReceiptView[]> {
  return (await rows<ReceiptRow>(db, `${RECEIPT_SELECT} WHERE r.user_id = $1 ORDER BY r.issued_at DESC, r.id DESC LIMIT 500`, [userId])).map(receiptView);
}

export async function receiptByNumber(db: Db, number: string): Promise<ReceiptRow | null> {
  return maybeOne<ReceiptRow>(db, `${RECEIPT_SELECT} WHERE r.number = $1`, [number]);
}

export interface ReceiptFilter { from: Date; to: Date; kind?: ReceiptKind | undefined; q?: string | undefined }

// Staff: receipts issued in [from, to), oldest first (the order URA reads a register in).
export async function findReceipts(db: Db, f: ReceiptFilter, limit: number, offset = 0): Promise<(ReceiptRow & { username: string })[]> {
  return rows<ReceiptRow & { username: string }>(
    db,
    `SELECT x.*, u.username FROM (${RECEIPT_SELECT}
       WHERE r.issued_at >= $1 AND r.issued_at < $2 AND ($3::text IS NULL OR r.kind = $3)
         AND ($4::text IS NULL OR r.number ILIKE $4 OR r.source_ref ILIKE $4 OR r.details->>'username' ILIKE $4 OR r.details->>'phone' LIKE $4)) x
     JOIN users u ON u.id = x.user_id::bigint
     ORDER BY x.issued_at, x.number LIMIT $5 OFFSET $6`,
    [f.from, f.to, f.kind ?? null, f.q ? `%${f.q}%` : null, limit, offset],
  );
}

export async function countReceipts(db: Db, f: ReceiptFilter): Promise<{ n: number; totals: { currency: string; kind: string; totalMinor: string; n: number }[] }> {
  const totals = await rows<{ currency: string; kind: string; total: string; n: string }>(
    db,
    `SELECT r.currency_code AS currency, r.kind, sum(r.total_minor)::text AS total, count(*)::text AS n FROM receipts r
     WHERE NOT EXISTS (SELECT 1 FROM receipt_cancellations rc WHERE rc.receipt_number = r.number) AND r.issued_at >= $1 AND r.issued_at < $2 AND ($3::text IS NULL OR r.kind = $3)
       AND ($4::text IS NULL OR r.number ILIKE $4 OR r.source_ref ILIKE $4 OR r.details->>'username' ILIKE $4 OR r.details->>'phone' LIKE $4)
     GROUP BY 1, 2 ORDER BY 1, 2`,
    [f.from, f.to, f.kind ?? null, f.q ? `%${f.q}%` : null],
  );
  return {
    n: totals.reduce((s, t) => s + Number(t.n), 0),
    totals: totals.map(t => ({ currency: t.currency, kind: t.kind, totalMinor: t.total, n: Number(t.n) })),
  };
}

// "UGX 19,000" / "USD 10.00".
// A spreadsheet cell; a leading =, +, - or @ would run as a formula in Excel.
function cell(value: string | null | undefined): string {
  let v = value ?? '';
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

const eatShort = (d: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Kampala', dateStyle: 'short', timeStyle: 'short' }).format(d);

// The register (CSV), one row per receipt, with a byte-order mark so Excel reads names with accents correctly.
export function receiptsCsv(list: ReceiptRow[]): string {
  const header = ['Receipt number', 'Date (EAT)', 'Type', 'Description', 'Member', 'Phone', 'Email', 'Country', 'Currency', 'Total',
    'Paid with', 'Payment reference', 'Transaction ID', 'Paid to', 'Status'];
  const lines = list.map(r => [
    r.number, eatShort(r.issued_at), KIND_TITLE[r.kind], r.lines.map(l => l.label).join('; '), r.details.username, r.details.phone, r.details.email,
    r.details.country, r.currency_code, toDecimalString(BigInt(r.total_minor), r.exponent), r.details.method, r.details.paymentRef,
    r.details.transactionId, r.details.paidTo, r.cancelled_at ? `Cancelled ${eatShort(r.cancelled_at)}` : 'Issued',
  ].map(cell).join(','));
  return `\uFEFF${[header.join(','), ...lines].join('\r\n')}\r\n`;
}

export function formatMoney(minor: string | bigint, currency: string, exponent: number): string {
  const [whole = '0', fraction] = toDecimalString(BigInt(minor), exponent).split('.');
  return `${currency} ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${fraction ? `.${fraction}` : ''}`;
}

const dateTime = (d: Date) => new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Kampala', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
}).format(d) + ' EAT';
const dateOnly = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Kampala', day: 'numeric', month: 'short', year: 'numeric' }).format(d);

// The PDF's standard fonts only know Latin-1: anything else (emoji, other scripts in a product title) prints as '?'.
const printable = (s: string) => s.replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

const DETAIL_LABEL: [key: string, label: string][] = [
  ['method', 'Paid with'], ['paymentRef', 'Payment reference'], ['transactionId', 'Transaction ID'], ['membershipNo', 'Membership number'],
  ['paidTo', 'Paid to'], ['seller', 'Seller'],
];

const INK = rgb(0.1, 0.12, 0.16);
const MUTED = rgb(0.42, 0.45, 0.5);
const RULE = rgb(0.85, 0.87, 0.9);
const BRAND = rgb(0.31, 0.27, 0.9);

function drawReceipt(page: PDFPage, r: ReceiptRow, issuer: Issuer, regular: PDFFont, bold: PDFFont): void {
  const { width, height } = page.getSize();
  const left = 56;
  const right = width - 56;
  let y = height - 64;
  const text = (s: string, x: number, size: number, font = regular, color = INK) => page.drawText(printable(s), { x, y, size, font, color });
  const textRight = (s: string, size: number, font = regular, color = INK) => {
    const t = printable(s);
    page.drawText(t, { x: right - font.widthOfTextAtSize(t, size), y, size, font, color });
  };
  const rule = () => page.drawLine({ start: { x: left, y }, end: { x: right, y }, thickness: 0.8, color: RULE });

  text(issuer.name, left, 18, bold, BRAND);
  textRight('RECEIPT', 18, bold);
  y -= 18;
  for (const line of [issuer.address, issuer.tin ? `TIN: ${issuer.tin}` : '', [issuer.phone, issuer.email].filter(Boolean).join('  |  ')].filter(Boolean)) {
    text(line, left, 9.5, regular, MUTED);
    y -= 13;
  }
  y -= 10;
  rule();
  y -= 24;

  const pair = (label: string, value: string) => {
    text(label, left, 10, regular, MUTED);
    text(value, left + 150, 10, bold);
    y -= 16;
  };
  pair('Receipt number', r.number);
  pair('Date', dateTime(r.issued_at));
  pair('For', KIND_TITLE[r.kind]);
  y -= 8;

  text('Received from / issued to', left, 10, bold);
  y -= 16;
  const d = r.details;
  pair('Member', d.username ?? '');
  if (d.phone) pair('Phone', d.phone);
  if (d.email) pair('Email', d.email);
  if (d.country) pair('Country', d.country);
  y -= 8;
  rule();
  y -= 20;

  text('Description', left, 10, bold, MUTED);
  textRight('Amount', 10, bold, MUTED);
  y -= 18;
  for (const line of r.lines) {
    text(line.label.slice(0, 80), left, 11);
    textRight(formatMoney(line.amountMinor, r.currency_code, r.exponent), 11);
    y -= 18;
  }
  y += 4;
  rule();
  y -= 20;
  text(r.kind === 'withdrawal' ? 'Total taken from your balance' : 'Total paid', left, 12, bold);
  textRight(formatMoney(r.total_minor, r.currency_code, r.exponent), 12, bold);
  y -= 30;

  for (const [key, label] of DETAIL_LABEL) {
    const value = d[key];
    if (value) pair(label, value);
  }
  if (r.cancelled_at) {
    y -= 6;
    text(`CANCELLED on ${eatShort(r.cancelled_at)} (East Africa Time). ${r.cancel_reason ?? ''}`.slice(0, 120), left, 10, bold, rgb(0.7, 0.1, 0.1));
    y -= 16;
  }
  if (r.backfilled) {
    y -= 6;
    text('Issued from our payment records for a payment made before receipts were sent by email.', left, 9, regular, MUTED);
    y -= 14;
  }

  y = 64;
  page.drawLine({ start: { x: left, y: y + 16 }, end: { x: right, y: y + 16 }, thickness: 0.8, color: RULE });
  text(`${issuer.name} - receipt ${r.number}. Keep it for your records.`, left, 8.5, regular, MUTED);
}

export type Issuer = { name: string; tin: string; address: string; phone: string; email: string };

// One page per receipt.
export async function receiptsPdf(db: Db, list: ReceiptRow[], title: string): Promise<Uint8Array> {
  const issuer = await getSetting(db, 'receipts.issuer');
  const doc = await PDFDocument.create();
  doc.setTitle(printable(title));
  doc.setAuthor(printable(issuer.name));
  doc.setCreator('Pexerearn');
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const r of list) drawReceipt(doc.addPage([595.28, 841.89]), r, issuer, regular, bold);
  return doc.save();
}

// Emails each new receipt once (email_messages kind + ref): after a payment is confirmed or paid, after a shop
// purchase, and from the hourly job as a backstop. Receipts made by the migration for older payments are not emailed.
export async function sendNewReceipts(services: Services): Promise<number> {
  const due = await rows<ReceiptRow & { email: string; username: string }>(
    services.pool,
    `SELECT x.*, u.email, u.username FROM (${RECEIPT_SELECT}
       WHERE NOT r.backfilled AND r.created_at > now() - interval '14 days'
         AND NOT EXISTS (SELECT 1 FROM email_messages e WHERE e.kind = 'payment_receipt' AND e.ref = 'receipt:' || r.number)) x
     JOIN users u ON u.id = x.user_id::bigint WHERE u.email IS NOT NULL
     ORDER BY x.issued_at LIMIT 200`,
    [],
  );
  let sent = 0;
  for (const r of due) {
    const outcome = await sendTemplated(services, {
      kind: 'payment_receipt', to: r.email, userId: Number(r.user_id), ref: `receipt:${r.number}`,
      values: {
        username: r.username, receipt: r.number, what: r.lines[0]?.label ?? KIND_TITLE[r.kind],
        amount: formatMoney(r.total_minor, r.currency_code, r.exponent), date: dateOnly(r.issued_at),
      },
      buttonUrl: `${services.config.publicOrigin}/receipts`,
    });
    if (outcome === 'queued' || outcome === 'sent') sent++;
  }
  return sent;
}

// Never lets a receipt email stop the reply that triggered it.
export async function sendNewReceiptsQuietly(services: Services): Promise<void> {
  try {
    await sendNewReceipts(services);
  } catch (err) {
    services.logger.error({ err }, 'receipt emails not sent now; the hourly job retries');
  }
}
