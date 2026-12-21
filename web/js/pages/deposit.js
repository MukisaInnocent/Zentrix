import { api, newIdempotencyKey } from '../core/api.js';
import { $, h, icon } from '../core/dom.js';
import { formatDate, formatMoney } from '../core/format.js';
import { bindForm } from '../core/forms.js';
import { paymentBadge } from '../core/payments.js';
import { toast } from '../core/toast.js';

// Deposit into the deposit balance (kept apart from the balance, which holds referral money only). Works like the
// activation page (owner, 2026-10-31), except that the member enters the amount. Mobile-money prompt methods
// (LivePay): the prompt goes to the number the member enters (any Ugandan number) and the deposit is credited when LivePay confirms. Manual
// methods: the member sends money to a business channel and submits the transaction ID; staff confirm it against the
// statement. The page never changes a balance itself.
let info = null;
let selected = null;
// A payment page from the provider (ObPay, where it sends no prompt) replaces the prompt text.
function showPayPage(d) {
  const link = $('#waiting-pay');
  link.hidden = !d?.payUrl;
  $('#waiting-title').textContent = d?.payUrl ? 'Finish the payment on the payment page' : 'Approve the payment on your phone';
  if (!d?.payUrl) return;
  link.href = d.payUrl;
  $('#waiting-text').textContent = `Open the payment page to pay ${formatMoney(d.claimedAmountMinor, d.currency)}. This page updates by itself once the payment is confirmed.`;
}

let waitingOnPrompt = false;

const selectedChannel = () => info?.channels.find(x => x.code === selected) ?? null;
// Deposits are in the account's own currency (an activation fee in USD has its own methods).
const usableChannels = () => info.channels.filter(c => c.depositsEnabled && c.currency === info.currency);
let submitBlocked = false;
// No balance this member may deposit to (not activated and Aviator off).
let noTarget = false;

// A payment link (owner, 2026-11-01) opens the method's payment page in a new tab; the member then claims as usual.
const payLink = c => h('a', { class: 'zx-btn zx-btn--primary', href: c.payUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open payment link');

function row(label, value, copy = false) {
  const btn = copy ? h('button', { type: 'button', class: 'zx-icon-btn zx-icon-btn--square', 'aria-label': `Copy ${label}` }, icon('copy')) : null;
  btn?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success('Copied');
    } catch {
      toast.error('Copy is blocked in this browser.');
    }
  });
  return h('div', { class: 'zx-paybox__row' }, h('span', { class: 'zx-hint' }, label), h('strong', { class: 'zx-paybox__value' }, value), btn);
}

function renderPaybox() {
  const c = selectedChannel();
  const box = $('#paybox');
  renderForm(c);
  // Several methods (for example MTN and Airtel, owner 2026-12-21): the member picks one before seeing where to pay.
  $('#deposit-submit').disabled = submitBlocked || !c;
  if (!c && usableChannels().length > 1) return box.replaceChildren(h('p', { class: 'zx-hint' }, 'Choose the network you will send with (for example MTN or Airtel). Its number and steps then show here.'));
  if (!c) return box.replaceChildren(h('p', {}, 'No payment method is set up for your country yet. Please contact support.'));
  if (c.provider) {
    box.replaceChildren(
      h('ol', { class: 'zx-steps-list' }, [
        'Enter the amount you want to deposit.',
        info.providerNetworks.length
          ? 'Enter the mobile money number that will pay and choose its network. It can be your own or someone else\'s number in your country.'
          : 'Enter the MTN or Airtel number that will pay. It can be your own or someone else\'s Ugandan number.',
        'Press Send payment prompt. It goes to that number.',
        'Check the amount on your phone and approve it with your PIN. The deposit is added by itself.',
      ].map(x => h('li', {}, x))),
      c.instructions ? h('p', { class: 'zx-hint' }, c.instructions) : null,
      h('p', { class: 'zx-hint' }, 'You type your PIN only on your phone. Pexerearn never sees it and staff will never ask for it.'));
    return;
  }
  const code = c.merchantCode ?? c.accountNumber;
  if (c.payUrl) {
    box.replaceChildren(
      row('Pay to', c.accountName),
      h('ol', { class: 'zx-steps-list' }, [
        'Open the payment link and pay the amount you want to deposit.', 'Copy the transaction ID or reference from your receipt.', 'Come back here and enter it below with the amount. Staff check it and add it.',
      ].map(x => h('li', {}, x))),
      payLink(c),
      c.instructions ? h('p', { class: 'zx-hint' }, c.instructions) : null,
      h('p', { class: 'zx-hint' }, 'Never share your PIN or card code. Pexerearn staff will never ask for it.'));
    return;
  }
  // Sending straight to the account (owner, 2026-12-21: payments are manual).
  const steps = c.ussdCode
    ? [`Dial ${c.ussdCode} on your phone.`, c.merchantCode ? `Choose pay merchant and enter the code ${code}.` : `Choose send money and enter the number ${code}.`, `Check that the name shown is ${c.accountName}.`, 'Enter the amount you want to deposit and confirm with your PIN.', 'Copy the transaction ID from the confirmation message.', 'Enter it below with the amount and press Submit deposit. Our team checks it and adds it.']
    : ['Send the amount you want to deposit to the account below.', `Check that the name shown is ${c.accountName} before you confirm.`, 'Copy the transaction ID or reference from your receipt.', 'Enter it below with the amount and press Submit deposit. Our team checks it and adds it.'];
  box.replaceChildren(
    c.ussdCode ? row('Dial', c.ussdCode, true) : null,
    row(c.ussdCode ? (c.merchantCode ? 'Merchant code' : 'Number') : 'Account', code, true),
    row('Account name', c.accountName),
    h('ol', { class: 'zx-steps-list' }, steps.map(x => h('li', {}, x))),
    c.instructions ? h('p', { class: 'zx-hint' }, c.instructions) : null,
    h('p', { class: 'zx-hint' }, 'Never share your PIN. Pexerearn staff will never ask for it.'));
}

// A prompt method needs the amount and the number that pays; a manual one also needs the transaction ID.
function renderForm(c) {
  const prompt = Boolean(c?.provider);
  $('#txn-field').hidden = prompt;
  $('#deposit-txn').required = !prompt;
  $('#deposit-txn').disabled = prompt;
  $('#form-title').textContent = prompt ? '2. Enter the amount and get the payment prompt' : '2. Enter your payment details';
  $('#deposit-amount-label').textContent = prompt ? `Amount to deposit (${info.currency})` : 'Amount you sent';
  $('#deposit-phone-label').textContent = prompt ? 'Number that will pay (the prompt goes here)' : 'Number you paid from';
  if (prompt && info?.phone && !$('#deposit-phone').value) $('#deposit-phone').value = info.phone;
  // LivePay needs the network outside Uganda (owner, 2026-11-11: Ghana).
  const networks = prompt ? info?.providerNetworks ?? [] : [];
  $('#network-field').hidden = networks.length === 0;
  $('#deposit-network').disabled = networks.length === 0;
  $('#deposit-network').required = networks.length > 0;
  if (networks.length && !$('#deposit-network').options.length) {
    $('#deposit-network').replaceChildren(h('option', { value: '' }, 'Choose the network'), ...networks.map(n => h('option', { value: n.code }, n.label)));
  }
  $('#deposit-submit').textContent = prompt ? 'Send payment prompt' : 'Submit deposit';
}

function renderChannels() {
  const usable = usableChannels();
  // One method: chosen for the member. Several: nothing until the member picks one.
  if (!usable.find(c => c.code === selected)) selected = usable.length === 1 ? usable[0].code : null;
  $('#channel-pick').replaceChildren(...usable.map(c => {
    const input = h('input', { type: 'radio', name: 'channel-choice', value: c.code, checked: c.code === selected });
    input.addEventListener('change', () => {
      selected = c.code;
      renderPaybox();
    });
    return h('label', {}, input, c.name);
  }));
  renderPaybox();
}

async function refresh() {
  const [channels, list] = await Promise.all([api.get('/api/payments/channels'), api.get('/api/payments/deposits')]);
  info = channels;
  $('#paused').hidden = !info.depositsPaused;
  $('#auto-note').hidden = !info.autoApprove;
  if (info.autoApprove && !$('#deposit-txn').value) $('#deposit-txn').value = `TEST${Date.now().toString(36).toUpperCase()}`;
  submitBlocked = noTarget || info.depositsPaused || !info.channels.some(c => c.depositsEnabled && c.currency === info.currency);
  renderChannels();
  const deposits = list.deposits.filter(d => d.purpose !== 'activation');
  // A prompt on its way: say so, and check again every few seconds until LivePay answers.
  const prompt = deposits.find(d => d.status === 'pending' && d.method === 'api');
  waitingOnPrompt = Boolean(prompt);
  $('#waiting').hidden = !prompt;
  if (prompt) $('#waiting-text').textContent = `We sent a prompt for ${formatMoney(prompt.claimedAmountMinor, prompt.currency)} to ${prompt.senderPhone}. Approve it with your PIN. This page updates by itself.`;
  // ObPay sent a payment page instead of a prompt: the member opens it to pay.
  showPayPage(prompt);
  $('#deposits-body').replaceChildren(...(deposits.length
    ? deposits.map(d => h('tr', {},
      h('td', { class: 'zx-td-muted' }, formatDate(d.createdAt, { withTime: true })),
      h('td', {}, d.channel.name),
      h('td', {}, d.purpose === 'aviator' ? 'Aviator' : 'Deposit balance'),
      h('td', { class: 'zx-td-mono' }, d.providerTxnId),
      h('td', { class: 'zx-amount zx-amount--in' }, formatMoney(d.creditedAmountMinor ?? d.claimedAmountMinor, d.currency)),
      h('td', {}, paymentBadge(d.status), d.reviewNote ? h('div', { class: 'zx-hint' }, d.reviewNote) : null)))
    : [h('tr', {}, h('td', { colspan: '6', class: 'zx-td-empty' }, 'No deposits yet.'))]));
}

// Where the deposit goes (owner, 2026-11-20): the deposit balance or straight into the Aviator balance. Members who
// have not activated can deposit only to Aviator (open before activation); ?to=aviator comes from the Aviator page.
async function setupTarget(me) {
  const select = $('#deposit-target');
  let aviator = false;
  try { aviator = (await api.get('/api/aviator/wallet/balance')).available; } catch { /* Aviator not reachable: deposit balance only */ }
  const activated = Boolean(me?.activated);
  if (!activated) select.querySelector('option[value="wallet"]').remove();
  if (!aviator) select.querySelector('option[value="aviator"]').remove();
  if (!aviator && !activated) {
    noTarget = true;
    submitBlocked = true;
    $('#deposit-submit').disabled = true;
    return () => 'wallet';
  }
  if (aviator && (new URLSearchParams(location.search).get('to') === 'aviator' || !activated)) select.value = 'aviator';
  $('#target-card').hidden = !aviator;
  return () => select.value;
}

export async function init({ me }) {
  await refresh();
  const purpose = await setupTarget(me);
  $('#deposit-phone').value = me?.phone ?? '';
  bindForm($('#deposit-form'), async (data, form) => {
    if (!selected) throw new Error('No payment method');
    if (selectedChannel()?.provider) {
      const res = await api.post('/api/payments/collections', { purpose: purpose(), channel: selected, amount: data.amount, phone: data.senderPhone, ...(data.network ? { network: data.network } : {}) }, { idempotencyKey: newIdempotencyKey() });
      if (res.deposit.status === 'confirmed') toast.success('Deposit received.');
      else if (res.deposit.status === 'rejected') toast.error(`The payment did not go through.${res.deposit.reviewNote ? ` ${res.deposit.reviewNote}` : ''} Please try again.`);
      else toast.success('Prompt sent. Approve it on your phone.');
    } else {
      const res = await api.post('/api/payments/deposits', { purpose: purpose(), channel: selected, ...data }, { idempotencyKey: newIdempotencyKey() });
      toast.success(`Submitted. Reference ${res.deposit.reference}.`);
    }
    form.reset();
    $('#deposit-phone').value = me?.phone ?? '';
    await refresh();
  });

  // While a prompt waits, check every 5 seconds so the deposit shows without a reload.
  setInterval(() => {
    if (document.visibilityState === 'visible' && waitingOnPrompt) void refresh();
  }, 5_000);
}
