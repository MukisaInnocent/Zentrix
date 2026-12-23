import { api } from '../core/api.js';
import { $, h, icon } from '../core/dom.js';
import { act, emptyRow, money, pager, when } from '../admin/kit.js';

// Staff console Receipts (owner, 2026-12-21): find receipts and export a period for URA. The register is one CSV;
// the PDFs come in parts so each download stays small enough for the server to send.
const KIND = { activation: 'Activation fee', shop_purchase: 'Digital product', withdrawal: 'Withdrawal' };
const state = { page: 1 };
const eatDay = (d = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Kampala' }).format(d);

function query() {
  const p = new URLSearchParams({ from: $('#from').value, to: $('#to').value });
  if ($('#kind').value) p.set('kind', $('#kind').value);
  if ($('#search').value.trim()) p.set('q', $('#search').value.trim());
  return p;
}

const link = (href, label) => h('a', { class: 'zx-btn zx-btn--secondary zx-btn--sm', href, download: '' }, icon('file'), label);

function downloads(data) {
  const p = query();
  const box = $('#downloads');
  if (!data.count) return void box.replaceChildren();
  const parts = Array.from({ length: data.pdfParts }, (_, i) => {
    const from = i * data.partSize + 1;
    const to = Math.min((i + 1) * data.partSize, data.count);
    const q = new URLSearchParams(p);
    q.set('part', String(i + 1));
    return link(`/api/admin/receipts/export.pdf?${q}`, data.pdfParts > 1 ? `PDF ${from}-${to}` : 'All receipts (PDF)');
  });
  box.replaceChildren(link(`/api/admin/receipts/export.csv?${p}`, 'Register (CSV)'), ...parts);
}

async function load() {
  const body = $('#rows');
  if (!$('#from').value || !$('#to').value) return;
  const p = query();
  p.set('page', String(state.page));
  const data = await api.get(`/api/admin/receipts?${p}`);
  const totals = data.totals.reduce((acc, t) => {
    acc[t.currency] = (acc[t.currency] ?? 0n) + BigInt(t.totalMinor);
    return acc;
  }, {});
  $('#summary').textContent = data.count
    ? `${data.count.toLocaleString()} receipt(s). Totals: ${Object.entries(totals).map(([c, v]) => money(v.toString(), c)).join(' · ')}`
    : 'No receipts in this period.';
  downloads(data);
  body.replaceChildren(...(data.receipts.length ? data.receipts.map(r => h('tr', {},
    h('td', { class: 'zx-td-muted' }, when(r.issuedAt)),
    h('td', { class: 'zx-td-mono' }, r.number),
    h('td', {}, KIND[r.kind] ?? r.title, h('div', { class: 'zx-hint' }, r.cancelledAt ? `Cancelled · ${r.reference}` : r.reference)),
    h('td', {}, r.details.username ?? r.member),
    h('td', { class: 'zx-td-mono' }, r.details.phone ?? ''),
    h('td', { class: 'zx-amount' }, money(r.totalMinor, r.currency)),
    h('td', {}, r.details.method ?? ''),
    h('td', {}, link(`/api/admin/receipts/${encodeURIComponent(r.number)}/pdf`, 'PDF')))) : [emptyRow(8, 'No receipts match.')]));
  pager($('#pager'), data, page => {
    state.page = page;
    void act(load);
  });
}

export async function init() {
  const today = eatDay();
  $('#from').value = `${today.slice(0, 8)}01`;
  $('#to').value = today;
  let timer;
  const reload = () => {
    state.page = 1;
    void act(load);
  };
  for (const id of ['#from', '#to', '#kind']) $(id).addEventListener('change', reload);
  $('#search').addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(reload, 300);
  });
  await act(load);
}
