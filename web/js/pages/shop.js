import { ApiError, api, newIdempotencyKey } from '../core/api.js';
import { askForm } from '../core/dialogs.js';
import { $, h, icon, setBusy } from '../core/dom.js';
import { formatDate, formatMoney, formatPercentFromBasisPoints, minorToDecimal, loadCurrencies } from '../core/format.js';
import { clearErrors, serialize, showErrors } from '../core/forms.js';
import { toast } from '../core/toast.js';
import { errorState } from '../core/ui.js';

// The shop (owner, 2026-12-18): members buy digital files from other members, or sell their own. The server sets
// every price, commission and status; the file goes straight from the browser to private storage with a signed link.
const CATEGORIES = { ebook: 'E-book', course: 'Course', template: 'Template', design: 'Design', audio: 'Audio', video: 'Video', other: 'Other' };
const MAX_BYTES = 50 * 1024 * 1024;
const VIEWS = {
  browse: { label: 'Buy', title: 'Digital products', intro: 'E-books, courses, templates and more, sold by other members. Pay from your deposit first, then your balance.', show: showBrowse },
  purchases: { label: 'My purchases', title: 'My purchases', intro: 'Download what you bought. If a file is wrong or broken, report it before the seller is paid.', show: showPurchases },
  sell: { label: 'Sell', title: 'Sell your products', intro: 'Post digital files you made or have the right to sell. Staff check each product before members see it.', show: showSell },
};
const PRODUCT_STATUS = { pending: ['warning', 'Waiting for approval'], approved: ['success', 'On sale'], rejected: ['danger', 'Not approved'], hidden: ['', 'Off sale'], removed: ['danger', 'Removed by staff'] };

const badge = ([tone, label]) => h('span', { class: `zx-badge${tone ? ` zx-badge--${tone}` : ''}` }, label);
const fileSize = bytes => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const box = () => $('#shop-view');

function button(label, onClick, tone = 'secondary') {
  const b = h('button', { type: 'button', class: `zx-btn${tone ? ` zx-btn--${tone}` : ''} zx-btn--sm` }, label);
  b.addEventListener('click', async () => {
    setBusy(b, true);
    try {
      await onClick();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');
      if (!(err instanceof ApiError)) console.error(err);
    } finally {
      setBusy(b, false);
    }
  });
  return b;
}

const table = (heads, body) => h('div', { class: 'zx-table-wrap' }, h('table', { class: 'zx-table' },
  h('thead', {}, h('tr', {}, heads.map(x => h('th', { scope: 'col' }, x)))), h('tbody', {}, body)));

// ---- Buy ----
const search = { q: '', category: '', page: 1 };

async function buy(p) {
  // One key per dialog: pressing Buy again after a lost connection cannot charge twice.
  const idempotencyKey = newIdempotencyKey();
  const done = await askForm({
    title: `Buy ${p.title}`, submitLabel: `Pay ${formatMoney(p.priceMinor, p.currency)}`,
    text: `Sold by @${p.seller}. ${formatMoney(p.priceMinor, p.currency)} is taken from your deposit first, then your balance. You can download the file right away.`,
    submit: () => api.post('/api/shop/orders', { productId: p.id, priceMinor: p.priceMinor }, { idempotencyKey }),
  });
  if (!done) return;
  toast.success('Paid. Your file is ready to download.');
  location.assign('/shop?view=purchases');
}

function productCard(p) {
  const action = p.mine ? h('span', { class: 'zx-badge' }, 'Your product')
    : p.bought ? h('a', { class: 'zx-btn zx-btn--secondary zx-btn--sm', href: '/shop?view=purchases' }, 'Bought, open')
      : button('Buy', () => buy(p), '');
  return h('article', { class: 'zx-card zx-card--lift zx-tile zx-tile--column' },
    h('div', {},
      h('div', { class: 'zx-tile__tag' }, icon('file'), h('span', {}, `${CATEGORIES[p.category] ?? p.category} · ${p.fileType} · ${fileSize(p.fileSize)}`)),
      h('h3', {}, p.title),
      h('p', { class: 'zx-hint zx-prewrap' }, p.description),
      h('p', { class: 'zx-hint' }, `Sold by @${p.seller}`)),
    h('div', { class: 'zx-tile__foot' }, h('strong', {}, formatMoney(p.priceMinor, p.currency)), action));
}

async function showBrowse() {
  const results = h('div', { class: 'zx-stack-4', 'aria-live': 'polite' });
  const load = async () => {
    const query = new URLSearchParams({ page: String(search.page), ...(search.q ? { q: search.q } : {}), ...(search.category ? { category: search.category } : {}) });
    const { products, hasMore } = await api.get(`/api/shop?${query}`);
    if (!products.length) {
      return void results.replaceChildren(h('p', { class: 'zx-empty' }, search.q || search.category || search.page > 1 ? 'Nothing found. Try another search.' : 'No products yet. Be the first to sell one.'));
    }
    const go = step => async () => {
      search.page += step;
      await load();
      scrollTo({ top: 0 });
    };
    results.replaceChildren(
      h('div', { class: 'zx-auto-grid zx-auto-grid--lg' }, products.map(productCard)),
      h('div', { class: 'zx-row-actions' }, search.page > 1 ? button('Previous', go(-1)) : null, hasMore ? button('Next', go(1)) : null));
  };
  const q = h('input', { class: 'zx-input', type: 'search', 'aria-label': 'Search products', placeholder: 'Search by name or seller', maxlength: 60, value: search.q });
  const category = h('select', { class: 'zx-select', 'aria-label': 'Category' }, h('option', { value: '' }, 'All categories'), Object.entries(CATEGORIES).map(([value, label]) => h('option', { value }, label)));
  category.value = search.category;
  const form = h('form', { class: 'zx-filters' }, q, category, h('button', { type: 'submit', class: 'zx-btn zx-btn--secondary' }, 'Search'));
  const run = () => {
    Object.assign(search, { q: q.value.trim(), category: category.value, page: 1 });
    load().catch(err => results.replaceChildren(errorState(err, run)));
  };
  form.addEventListener('submit', e => {
    e.preventDefault();
    run();
  });
  category.addEventListener('change', run);
  await load();
  box().replaceChildren(form, results);
}

// ---- My purchases ----
const orderStatus = o => ({
  held: ['', `Report a problem before ${formatDate(o.releaseAt)}`],
  disputed: ['warning', 'Problem reported, staff are checking'],
  released: ['success', 'Completed'],
  refunded: ['brand', 'Refunded to you'],
})[o.status];

async function showPurchases() {
  const { orders } = await api.get('/api/shop/purchases');
  if (!orders.length) return void box().replaceChildren(h('p', { class: 'zx-empty' }, 'You have not bought anything yet.'));
  box().replaceChildren(h('div', { class: 'zx-card' }, table(['Product', 'Seller', 'Price', 'Date', 'Status', 'Actions'], orders.map(o => h('tr', {},
    h('td', { class: 'zx-td-strong' }, o.title, h('div', { class: 'zx-hint' }, `${o.fileName} · ${o.reference}`)),
    h('td', {}, `@${o.seller}`),
    h('td', { class: 'zx-amount' }, formatMoney(o.priceMinor, o.currency)),
    h('td', { class: 'zx-td-muted' }, formatDate(o.createdAt)),
    h('td', {}, badge(orderStatus(o))),
    h('td', {}, h('span', { class: 'zx-row-actions' },
      o.canDownload ? button('Download', async () => location.assign((await api.get(`/api/shop/orders/${o.id}/download`)).url), '') : null,
      o.canReport ? button('Report a problem', async () => {
        const sent = await askForm({
          title: 'Report a problem', submitLabel: 'Send report', text: 'The seller is not paid while staff check your report. If you are right, your money comes back.',
          fields: [{ name: 'message', label: 'What is wrong?', type: 'textarea', required: true, minLength: 5 }],
          submit: v => api.post(`/api/shop/orders/${o.id}/problem`, v),
        });
        if (!sent) return;
        toast.success('Report sent.');
        await showPurchases();
      }, 'ghost') : null)))))));
}

// ---- Sell ----
async function sendFile(file) {
  if (file.size > MAX_BYTES) throw new ApiError(400, 'validation_failed', 'The file can be at most 50 MB.', { file: ['The file can be at most 50 MB.'] });
  if (file.size === 0) throw new ApiError(400, 'validation_failed', 'This file is empty.', { file: ['This file is empty.'] });
  const { uploadId, url } = await api.post('/api/shop/uploads', { fileName: file.name, fileSize: file.size });
  const res = await fetch(url, { method: 'PUT', body: file, headers: { 'Content-Type': 'application/octet-stream' }, credentials: 'omit' }).catch(() => null);
  if (!res?.ok) throw new ApiError(0, 'shop.upload_failed', 'The file could not be sent. Check your connection and try again.');
  return { uploadId, fileName: file.name };
}

// The form to add a product, or to edit `p`.
async function editProduct(info, p = null) {
  const exponents = await loadCurrencies();
  const field = (name, label, input, hint) => {
    input.id = `shop-${name}`;
    input.name = name;
    return h('div', { class: 'zx-field' }, h('label', { for: input.id }, label), input, hint ? h('span', { class: 'zx-hint' }, hint) : null, h('span', { class: 'zx-error', id: `${input.id}-error`, hidden: true }));
  };
  const category = h('select', { class: 'zx-select', required: true }, Object.entries(CATEGORIES).map(([value, label]) => h('option', { value }, label)));
  const description = h('textarea', { class: 'zx-textarea', required: true, minlength: 10, maxlength: 2000 });
  if (p) {
    category.value = p.category;
    description.value = p.description;
  }
  const file = h('input', { class: 'zx-input', type: 'file', required: !p, accept: info.fileTypes.map(x => `.${x}`).join(',') });
  const submit = h('button', { type: 'submit', class: 'zx-btn' }, 'Send for approval');
  const cancel = h('button', { type: 'button', class: 'zx-btn zx-btn--secondary' }, 'Cancel');
  const form = h('form', { class: 'zx-form', novalidate: true },
    h('div', { class: 'zx-error', 'data-form-error': '', hidden: true, role: 'alert' }),
    field('title', 'Product name', h('input', { class: 'zx-input', required: true, minlength: 3, maxlength: 120, autocomplete: 'off', value: p?.title })),
    field('description', 'Description', description, 'Say what the buyer gets.'),
    field('category', 'Category', category),
    field('price', `Price (${info.currency})`, h('input', { class: 'zx-input', required: true, inputmode: 'decimal', autocomplete: 'off', value: p ? minorToDecimal(p.priceMinor, exponents[info.currency] ?? 0) : undefined }),
      `Pexerearn keeps ${formatPercentFromBasisPoints(info.commissionBp)} of each sale.`),
    field('file', p ? 'New file (optional)' : 'File', file, `Up to 50 MB: ${info.fileTypes.join(', ')}.${p ? ' Leave empty to keep the current file.' : ''}`),
    p ? h('p', { class: 'zx-hint' }, 'After a change the product goes off sale until staff approve it again.') : null,
    h('p', { class: 'zx-hint' }, 'Sell only work you made or have the right to sell. Copied or harmful files are removed and buyers are refunded.'),
    h('div', { class: 'zx-dialog__actions' }, cancel, submit));
  const dialog = h('dialog', { class: 'zx-dialog', 'aria-label': p ? 'Edit product' : 'Add a product' }, h('div', { class: 'zx-dialog__body' }, h('h2', {}, p ? 'Edit product' : 'Add a product'), form));
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  form.addEventListener('submit', async e => {
    e.preventDefault();
    clearErrors(form);
    if (!form.checkValidity()) return void form.reportValidity();
    setBusy(submit, true);
    submit.textContent = file.files[0] ? 'Sending file...' : 'Saving...';
    try {
      const { title, description: about, category: kind, price } = serialize(form);
      const body = { title, description: about, category: kind, price, ...(file.files[0] ? await sendFile(file.files[0]) : {}) };
      await (p ? api.put(`/api/shop/products/${p.id}`, body) : api.post('/api/shop/products', body));
      dialog.close();
      toast.success('Sent. Staff will check it before members see it.');
      await showSell();
    } catch (err) {
      const { fileName, ...fields } = err.fields ?? {};
      if (fileName) fields.file = fileName;
      if (err instanceof ApiError) showErrors(form, fields);
      else console.error(err);
      const slot = $('[data-form-error]', form);
      slot.textContent = err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';
      slot.hidden = false;
    } finally {
      setBusy(submit, false);
      submit.textContent = 'Send for approval';
    }
  });
  document.body.append(dialog);
  dialog.showModal();
}

const SALE_STATUS = s => ({
  held: ['', `Paid to you after ${formatDate(s.releaseAt)}`],
  disputed: ['warning', 'Buyer reported a problem'],
  released: ['success', 'Paid to your balance'],
  refunded: ['danger', 'Refunded to the buyer'],
})[s.status];

const stat = (value, label, note, glyph) => h('div', { class: 'zx-stat' },
  h('div', { class: 'zx-stat__badge' }, icon(glyph)), h('div', { class: 'zx-stat__value' }, value), h('div', { class: 'zx-stat__label' }, label), h('div', { class: 'zx-stat__note' }, note));

async function showSell() {
  const info = await api.get('/api/shop/mine');
  const add = h('button', { type: 'button', class: 'zx-btn', disabled: !info.open }, 'Add a product');
  add.addEventListener('click', () => void editProduct(info));
  $('#shop-actions').replaceChildren(add);
  const change = (p, action, text) => button(text, async () => {
    await api.post(`/api/shop/products/${p.id}/${action}`);
    await showSell();
  }, 'ghost');
  box().replaceChildren(...[
    info.open ? null : h('p', { class: 'zx-empty' }, 'Selling is not open yet. Please check back soon.'),
    h('div', { class: 'zx-stat-grid zx-stat-grid--2' },
      stat(formatMoney(info.waitingMinor, info.currency), 'Waiting', `Paid to your balance ${info.holdDays} days after each sale`, 'hourglass'),
      stat(formatMoney(info.paidMinor, info.currency), 'Paid to you', `After the ${formatPercentFromBasisPoints(info.commissionBp)} commission`, 'coins')),
    h('div', { class: 'zx-card' }, h('div', { class: 'zx-card__title' }, h('h2', {}, 'My products')),
      info.products.length ? table(['Product', 'Price', 'Sales', 'Status', 'Actions'], info.products.map(p => h('tr', {},
        h('td', { class: 'zx-td-strong' }, p.title, h('div', { class: 'zx-hint' }, `${p.fileName} · ${fileSize(p.fileSize)}`)),
        h('td', { class: 'zx-amount' }, formatMoney(p.priceMinor, p.currency)),
        h('td', {}, String(p.sales)),
        h('td', {}, badge(PRODUCT_STATUS[p.status]), p.reviewNote ? h('div', { class: 'zx-hint' }, p.reviewNote) : null),
        h('td', {}, h('span', { class: 'zx-row-actions' },
          p.status !== 'removed' ? button('Edit', () => editProduct(info, p)) : null,
          p.status === 'approved' ? change(p, 'hide', 'Take off sale') : null,
          p.status === 'hidden' ? change(p, 'show', 'Put on sale') : null)))))
        : h('p', { class: 'zx-empty' }, 'You have no products yet.')),
    h('div', { class: 'zx-card' }, h('div', { class: 'zx-card__title' }, h('h2', {}, 'My sales')),
      info.sales.length ? table(['Date', 'Product', 'Buyer', 'Price', 'You get', 'Status'], info.sales.map(s => h('tr', {},
        h('td', { class: 'zx-td-muted' }, formatDate(s.createdAt)),
        h('td', { class: 'zx-td-strong' }, s.title, h('div', { class: 'zx-hint' }, s.reference)),
        h('td', {}, `@${s.buyer}`),
        h('td', { class: 'zx-amount' }, formatMoney(s.priceMinor, s.currency)),
        h('td', { class: 'zx-amount' }, s.status === 'refunded' ? '-' : formatMoney(s.netMinor, s.currency)),
        h('td', {}, badge(SALE_STATUS(s))))))
        : h('p', { class: 'zx-empty' }, 'No sales yet.')),
  ].filter(Boolean));
}

export async function init() {
  const name = new URLSearchParams(location.search).get('view');
  const view = Object.hasOwn(VIEWS, name ?? '') ? name : 'browse';
  $('#shop-title').textContent = VIEWS[view].title;
  $('#shop-intro').textContent = VIEWS[view].intro;
  $('#shop-tabs').replaceChildren(...Object.entries(VIEWS).map(([id, v]) =>
    h('a', { class: `zx-btn zx-btn--sm${id === view ? '' : ' zx-btn--secondary'}`, href: `/shop?view=${id}`, 'aria-current': id === view ? 'page' : undefined }, v.label)));
  const show = async () => {
    try {
      await VIEWS[view].show();
    } catch (err) {
      box().replaceChildren(errorState(err, show));
    }
  };
  await show();
}
