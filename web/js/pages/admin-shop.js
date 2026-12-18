import { api } from '../core/api.js';
import { $, h } from '../core/dom.js';
import { act, askForm, emptyRow, money, moneyPost, pager, segmented, when } from '../admin/kit.js';
import { toast } from '../core/toast.js';

// Staff side of the shop (owner, 2026-12-18): approve, reject and remove products; refund or pay out reported orders.
const products = { status: 'pending', page: 1 };
const orders = { status: 'disputed', page: 1 };
let roles = [];
const can = (...names) => roles.includes('admin') || names.some(n => roles.includes(n));

function button(label, onClick, tone = 'secondary') {
  const b = h('button', { type: 'button', class: `zx-btn zx-btn--${tone} zx-btn--sm` }, label);
  b.addEventListener('click', onClick);
  return b;
}

const reason = (title, text, submitLabel, submit, tone = '') =>
  askForm({ title, text, submitLabel, tone, fields: [{ name: 'note', label: 'Reason', type: 'textarea', required: true, minLength: 3, maxLength: 300 }], submit });

function productActions(p) {
  const url = `/api/admin/shop/products/${p.id}`;
  const refuse = async () => {
    if (await reason(`Reject ${p.title}`, 'The seller sees this reason and can fix the product.', 'Reject', v => api.post(`${url}/reject`, { version: p.version, note: v.note }))) {
      toast.success('Rejected.');
      await act(loadProducts);
    }
  };
  const remove = async () => {
    if (await reason(`Remove ${p.title}`, 'This is final. Nobody can buy or download it any more, and orders not yet paid out wait below for your decision.', 'Remove', v => api.post(`${url}/remove`, v), 'danger')) {
      toast.success('Removed.');
      await act(async () => {
        await loadProducts();
        await loadOrders();
      });
    }
  };
  const approve = () => void act(async () => {
    await api.post(`${url}/approve`, { version: p.version });
    await loadProducts();
  }, 'Approved. Members can buy it now.');
  return h('span', { class: 'zx-row-actions' },
    button('Open file', () => void act(async () => location.assign((await api.get(`${url}/file`)).url))),
    p.status === 'pending' && can('support') ? button('Approve', approve, 'success') : null,
    p.status === 'pending' && can('support') ? button('Reject', () => void refuse(), 'ghost') : null,
    p.status !== 'removed' && can() ? button('Remove', () => void remove(), 'ghost') : null);
}

async function loadProducts() {
  const data = await api.get(`/api/admin/shop/products?status=${products.status}&page=${products.page}`);
  $('#products').replaceChildren(...(data.products.length ? data.products.map(p => h('tr', {},
    h('td', { class: 'zx-td-strong' }, p.title, h('div', { class: 'zx-hint zx-prewrap' }, p.description), p.reviewNote ? h('div', { class: 'zx-hint' }, `Reason: ${p.reviewNote}`) : null),
    h('td', {}, `@${p.seller}`),
    h('td', { class: 'zx-amount' }, money(p.priceMinor, p.currency)),
    h('td', {}, p.fileName, h('div', { class: 'zx-hint' }, `${p.category} · ${(p.fileSize / 1024 / 1024).toFixed(2)} MB`)),
    h('td', {}, String(p.sales)),
    h('td', {}, productActions(p)))) : [emptyRow(6, 'Nothing here.')]));
  pager($('#product-pager'), data, page => {
    products.page = page;
    void act(loadProducts);
  });
}

function orderActions(o) {
  if (!['held', 'disputed'].includes(o.status) || !can('finance')) return null;
  const settle = (action, title, text, label, done) => button(label, () => void (async () => {
    if (await reason(title, text, label, v => moneyPost(`/api/admin/shop/orders/${o.id}/${action}`, v))) {
      toast.success(done);
      await act(loadOrders);
    }
  })(), action === 'refund' ? 'secondary' : 'ghost');
  return h('span', { class: 'zx-row-actions' },
    settle('refund', `Refund ${o.reference}`, `${money(o.priceMinor, o.currency)} goes back to @${o.buyer}.`, 'Refund buyer', 'Refunded.'),
    settle('release', `Pay the seller for ${o.reference}`, `@${o.seller} is paid now, less the commission. This cannot be refunded afterwards.`, 'Pay seller', 'Seller paid.'));
}

async function loadOrders() {
  const data = await api.get(`/api/admin/shop/orders?status=${orders.status}&page=${orders.page}`);
  $('#orders').replaceChildren(...(data.orders.length ? data.orders.map(o => h('tr', {},
    h('td', { class: 'zx-td-strong' }, o.title, h('div', { class: 'zx-hint' }, `${o.reference} · ${when(o.createdAt)}`)),
    h('td', {}, `@${o.buyer}`),
    h('td', {}, `@${o.seller}`),
    h('td', { class: 'zx-amount' }, money(o.priceMinor, o.currency)),
    h('td', { class: 'zx-amount' }, money(o.commissionMinor, o.currency)),
    h('td', {}, o.problem ?? (o.status === 'held' ? `Seller paid after ${when(o.releaseAt)}` : ''), o.resolutionNote ? h('div', { class: 'zx-hint' }, `Staff: ${o.resolutionNote}`) : null),
    h('td', {}, orderActions(o)))) : [emptyRow(7, 'Nothing here.')]));
  pager($('#order-pager'), data, page => {
    orders.page = page;
    void act(loadOrders);
  });
}

export async function init({ me }) {
  roles = me.roles;
  const filter = (el, state, options, load) => segmented($(el), options.map(([value, label]) => ({ value, label })), state.status, value => {
    Object.assign(state, { status: value, page: 1 });
    void act(load);
  });
  filter('#product-filter', products, [['pending', 'Waiting'], ['approved', 'On sale'], ['rejected', 'Rejected'], ['hidden', 'Off sale'], ['removed', 'Removed']], loadProducts);
  filter('#order-filter', orders, [['disputed', 'Reported'], ['held', 'On hold'], ['released', 'Paid out'], ['refunded', 'Refunded']], loadOrders);
  await act(loadProducts);
  await act(loadOrders);
}
