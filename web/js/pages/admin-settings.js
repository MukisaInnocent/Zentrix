import { api } from '../core/api.js';
import { $, h } from '../core/dom.js';
import { act, askForm, emptyRow, when } from '../admin/kit.js';

// System-wide settings. Each known setting gets a form with plain labels; the server validates every value and
// keeps each change as a new version.
const KNOWN = {
  'referral.tier_amounts_ugx': {
    title: 'Referral rewards (UGX)',
    fields: [
      { name: 'level1', label: 'Level 1 (direct inviter)', type: 'number' },
      { name: 'level2', label: 'Level 2', type: 'number' },
      { name: 'level3', label: 'Level 3', type: 'number' },
    ],
    hint: 'Paid when an invited member activates. Together at most UGX 19,000. The same everywhere: each receiver gets these amounts converted into their own currency at the latest rate.',
    show: v => `Level 1: UGX ${v.level1.toLocaleString()} · Level 2: UGX ${v.level2.toLocaleString()} · Level 3: UGX ${v.level3.toLocaleString()}`,
    read: v => ({ level1: Number(v.level1), level2: Number(v.level2), level3: Number(v.level3) }),
  },
  'chat.foreign_reward': {
    title: 'Chat with foreigners reward',
    fields: [
      { name: 'amountUgx', label: 'Reward per chat (UGX)', type: 'number' },
      { name: 'minMessages', label: 'Messages the member must send first', type: 'number' },
      { name: 'dailyLimit', label: 'Rewards a member can claim per day', type: 'number' },
    ],
    hint: 'Virtual money, not withdrawable. Paid once per chat after the other member replies. Other currencies get the converted amount. 0 turns it off.',
    show: v => `UGX ${v.amountUgx.toLocaleString()} per chat · after ${v.minMessages} messages · ${v.dailyLimit} a day`,
    read: v => ({ amountUgx: Number(v.amountUgx), minMessages: Number(v.minMessages), dailyLimit: Number(v.dailyLimit) }),
  },
  'voucher.value_multiples': {
    title: 'Voucher values',
    fields: [{ name: 'list', label: 'Multiples of the activation fee, separated by commas', hint: 'For example 1, 2, 3, 5. 1 means exactly the fee; values are never below it.' }],
    toForm: v => ({ list: v.join(', ') }),
    show: v => v.map(m => (m === 1 ? 'the fee' : `${m} x the fee`)).join(', '),
    read: v => v.list.split(',').map(s => s.trim()).filter(Boolean).map(Number),
  },
  'receipts.issuer': {
    title: 'Business on receipts',
    fields: [
      { name: 'name', label: 'Registered business name' },
      { name: 'tin', label: 'TIN (Tax Identification Number)' },
      { name: 'address', label: 'Physical address' },
      { name: 'phone', label: 'Phone' },
      { name: 'email', label: 'Email' },
    ],
    hint: 'Printed at the top of every receipt PDF (members\' downloads and the exports for URA). A change shows on every receipt downloaded afterwards; amounts and numbers never change.',
    show: v => [v.name, v.tin ? `TIN ${v.tin}` : 'no TIN yet', v.address, v.phone, v.email].filter(Boolean).join(' · '),
    read: v => ({ name: v.name.trim(), tin: v.tin.trim(), address: v.address.trim(), phone: v.phone.trim(), email: v.email.trim() }),
  },
  'support.contact': {
    title: 'Support contact',
    fields: [{ name: 'email', label: 'Email', type: 'email' }, { name: 'phone', label: 'Phone' }, { name: 'whatsapp', label: 'WhatsApp number (optional)' }, { name: 'hours', label: 'Opening hours' }],
    hint: 'Shown on the Contact page and the home page.',
    toForm: v => ({ ...v, whatsapp: v.whatsapp ?? '' }),
    show: v => [v.email, v.phone, v.whatsapp ? `WhatsApp ${v.whatsapp}` : null, v.hours].filter(Boolean).join(' · '),
    read: v => ({ email: v.email, phone: v.phone, ...(v.whatsapp ? { whatsapp: v.whatsapp } : {}), hours: v.hours }),
  },
  'email.allowance': {
    title: 'Email allowance',
    fields: [
      { name: 'daily', label: 'Emails per day', type: 'number' },
      { name: 'monthly', label: 'Emails per month', type: 'number' },
      { name: 'reserved', label: 'Kept free each day for members (sign-up, payments, rewards)', type: 'number' },
    ],
    hint: 'Set these to your email plan (Resend free plan: 100 a day, 3,000 a month). Announcements only use what is left after the reserved part.',
    show: v => `${v.daily.toLocaleString()} a day · ${v.monthly.toLocaleString()} a month · ${v.reserved.toLocaleString()} kept for members`,
    read: v => ({ daily: Number(v.daily), monthly: Number(v.monthly), reserved: Number(v.reserved) }),
  },
  'payments.active_provider': {
    title: 'Mobile money provider',
    fields: [{ name: 'provider', label: 'Members pay and are paid through', type: 'select', options: [{ value: 'livepay', label: 'LivePay' }, { value: 'obpay', label: 'ObPay' }, { value: 'manual', label: 'Manual only (no provider)' }] }],
    hint: 'Members see only this provider\'s payment methods, and automatic and staff payouts go through it. Manual only: no prompts and no API payouts; members see the manual methods (send money directly, then enter the transaction ID) and staff confirm deposits and pay withdrawals by hand. Payments already started finish with the provider that started them. Check that each country has a payment method for the choice first.',
    toForm: v => ({ provider: v }),
    show: v => ({ obpay: 'ObPay', manual: 'Manual only (no provider)' })[v] ?? 'LivePay',
    read: v => v.provider,
  },
  'livepay.charge_payer': {
    title: 'Who pays the LivePay charge',
    fields: [{ name: 'payer', label: 'Paid by', type: 'select', options: [{ value: 'platform', label: 'The platform (LivePay keeps it out of the fee)' }, { value: 'member', label: 'The member (added to the payment prompt)' }] }],
    hint: 'Set this to match the charge setting in the LivePay dashboard. Payouts are not affected.',
    toForm: v => ({ payer: v }),
    show: v => (v === 'member' ? 'The member' : 'The platform'),
    read: v => v.payer,
  },
  'shop.terms': {
    title: 'Shop commission and hold',
    fields: [
      { name: 'percent', label: 'Commission on each sale (%)', inputmode: 'decimal' },
      { name: 'holdDays', label: 'Days before the seller is paid', type: 'number' },
    ],
    hint: 'Between 0 and 50 percent, and 1 to 60 days. Orders already made keep the terms they were bought under.',
    toForm: v => ({ percent: v.commissionBp / 100, holdDays: v.holdDays }),
    show: v => `${v.commissionBp / 100}% commission · seller paid after ${v.holdDays} day(s)`,
    read: v => ({ commissionBp: Math.round(Number(v.percent) * 100), holdDays: Number(v.holdDays) }),
  },
  'email.copy_to': {
    title: 'Copy every email to',
    fields: [{ name: 'email', label: 'Email address, or leave empty for none', type: 'email' }],
    hint: 'This address gets its own copy of each email the site sends. Sign-in codes, password resets, address changes and announcements are never copied.',
    toForm: v => ({ email: v ?? '' }),
    show: v => v ?? 'None',
    read: v => v.email.trim() || null,
  },
  'community.url': {
    title: 'Community link',
    fields: [{ name: 'url', label: 'Link (https), or leave empty for none' }],
    toForm: v => ({ url: v ?? '' }),
    show: v => v ?? 'None',
    read: v => v.url || null,
  },
  'legal.terms_version': { title: 'Terms version', fields: [{ name: 'value', label: 'Version' }], toForm: v => ({ value: v }), read: v => v.value },
  'legal.privacy_version': { title: 'Privacy version', fields: [{ name: 'value', label: 'Version' }], toForm: v => ({ value: v }), read: v => v.value },
};

const display = s => {
  const known = KNOWN[s.key];
  if (known?.show) return known.show(s.value);
  return typeof s.value === 'string' ? s.value : JSON.stringify(s.value);
};

async function edit(s) {
  const known = KNOWN[s.key] ?? { title: s.key, fields: [{ name: 'json', label: 'Value (JSON)', type: 'textarea' }], toForm: v => ({ json: JSON.stringify(v) }), read: v => JSON.parse(v.json) };
  const current = known.toForm ? known.toForm(s.value) : s.value;
  const saved = await askForm({
    title: `Change ${known.title}`, text: [s.description, known.hint].filter(Boolean).join(' '), submitLabel: 'Save',
    fields: [
      ...known.fields.map(f => ({ ...f, value: current?.[f.name] ?? '' })),
      { name: 'note', label: 'Why is this changing?', required: true, minLength: 3 },
    ],
    submit: v => {
      const { note, ...rest } = v;
      return api.put(`/api/admin/settings/${encodeURIComponent(s.key)}`, { value: known.read ? known.read(rest) : rest, note });
    },
  });
  if (saved) await load();
}

let settings = [];

async function load() {
  ({ settings } = await api.get('/api/admin/settings'));
  $('#rows').replaceChildren(...(settings.length ? settings.map(s => {
    const btn = h('button', { type: 'button', class: 'zx-btn zx-btn--secondary zx-btn--sm' }, 'Change');
    btn.addEventListener('click', () => void edit(s));
    return h('tr', {},
      h('td', {}, h('div', { class: 'zx-td-strong' }, KNOWN[s.key]?.title ?? s.key), h('div', { class: 'zx-hint' }, s.description)),
      h('td', {}, display(s), s.isFallback ? h('div', { class: 'zx-hint' }, 'Default (never changed)') : null),
      h('td', {}, String(s.version)),
      h('td', { class: 'zx-td-muted' }, s.updatedAt ? when(s.updatedAt) : '-'),
      h('td', {}, btn));
  }) : [emptyRow(5, 'No settings.')]));
}

export async function init() {
  await act(load);
}
