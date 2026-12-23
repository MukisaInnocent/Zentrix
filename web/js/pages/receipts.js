import { api } from '../core/api.js';
import { $, h, icon } from '../core/dom.js';
import { formatDate, formatMoney } from '../core/format.js';

// Receipts (owner, 2026-12-21): one for the activation fee, each digital product bought and each withdrawal paid.
// The server draws the PDF; the page only lists them.
const row = r => h('tr', {},
  h('td', { class: 'zx-td-muted' }, formatDate(r.issuedAt, { withTime: true })),
  h('td', { class: 'zx-td-mono' }, r.number),
  h('td', {}, r.lines[0]?.label ?? r.title, r.cancelledAt ? h('div', { class: 'zx-hint' }, 'Cancelled: the payment was reversed') : null),
  h('td', { class: 'zx-amount' }, formatMoney(r.totalMinor, r.currency)),
  h('td', {}, h('a', { class: 'zx-btn zx-btn--secondary zx-btn--sm', href: `/api/receipts/${encodeURIComponent(r.number)}/pdf`, download: `${r.number}.pdf` }, icon('file'), 'PDF')));

export async function init() {
  const body = $('#rows');
  try {
    const { receipts } = await api.get('/api/receipts');
    body.replaceChildren(...(receipts.length
      ? receipts.map(row)
      : [h('tr', {}, h('td', { colspan: '5', class: 'zx-td-empty' }, 'No receipts yet. You get one when your activation fee is confirmed, when you buy a product and when a withdrawal is paid.'))]));
  } catch {
    body.replaceChildren(h('tr', {}, h('td', { colspan: '5', class: 'zx-td-empty' }, 'Receipts could not be loaded. Please try again.')));
  }
}
