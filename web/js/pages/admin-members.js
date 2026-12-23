import { api } from '../core/api.js';
import { $, h, on } from '../core/dom.js';
import { act, ago, askForm, debounce, emptyRow, kv, money, moneyPost, pager, panel, queryParam, sheet, statusBadge, when } from '../admin/kit.js';
import { toast } from '../core/toast.js';

// Member search and detail: profile, balances, recent payments and statement, and freeze or unfreeze.
// status: active = paid the activation fee, inactive = not paid yet (owner, 2026-11-03).
const state = { q: '', status: 'active', page: 1 };
let me = null;

async function load() {
  const params = new URLSearchParams({ page: String(state.page), status: state.status });
  if (state.q) params.set('q', state.q);
  const data = await api.get(`/api/admin/members?${params}`);
  const body = $('#rows');
  if (!data.members.length) body.replaceChildren(emptyRow(7, 'No members match.'));
  else body.replaceChildren(...data.members.map(m => h('tr', { tabindex: '0', dataset: { open: m.id } },
    h('td', { class: 'zx-td-strong' }, m.username, m.roles.some(r => r !== 'member') ? h('span', { class: 'zx-badge zx-badge--brand' }, ` ${m.roles.filter(r => r !== 'member').join(', ')}`) : null),
    h('td', { class: 'zx-td-mono' }, m.phone),
    h('td', {}, m.country),
    h('td', { class: 'zx-td-muted' }, ago(m.createdAt)),
    h('td', {}, m.phoneVerified ? 'Phone' : 'Not yet', m.emailVerified ? ', email' : ''),
    h('td', {}, h('span', { class: `zx-badge ${m.activated ? 'zx-badge--success' : 'zx-badge--warning'}` }, m.activated ? 'Active' : 'Inactive')),
    h('td', {}, h('span', { class: `zx-badge${m.status === 'active' ? ' zx-badge--success' : ' zx-badge--danger'}` }, m.status === 'active' ? 'Open' : m.status), m.openFlags ? h('span', { class: 'zx-badge zx-badge--warning' }, ` ${m.openFlags} flag(s)`) : null))));
  pager($('#pager'), data, page => {
    state.page = page;
    void load();
  });
}

async function openMember(id) {
  const view = sheet('Member', { onClose: () => history.replaceState(null, '', location.pathname) });
  history.replaceState(null, '', `?id=${id}`);
  const render = async () => {
    const [detail, money_] = await Promise.all([api.get(`/api/admin/members/${id}`), api.get(`/api/admin/payments/members/${id}`)]);
    const m = detail.member;
    const b = money_.balances;
    view.setTitle(m.username);
    view.body.replaceChildren(
      panel('Account', kv([
        ['Status', `${m.status}${m.statusReason ? `: ${m.statusReason}` : ''}`],
        ['Phone', `${m.phone}${m.phoneVerified ? ' (verified)' : ' (not verified)'}`],
        ['Email', m.email],
        ['Country', `${m.country.name} · ${m.currency}`],
        ['Joined', when(m.createdAt)],
        ['Referred by', m.referrer ? m.referrer.username : 'Nobody'],
        ['Account', b.membershipActive ? `Activated ${when(b.membershipActivatedAt)}` : 'Not activated'],
        m.withdrawalsLockedUntil ? ['Withdrawals locked until', when(m.withdrawalsLockedUntil)] : null,
      ])),
      panel('Balances', kv([
        ['Balance (referrals)', money(b.availableBalanceMinor, b.currency)],
        ['Deposit', money(b.depositBalanceMinor, b.currency)],
        b.debtMinor !== '0' ? ['Owes (moved referral rewards)', money(b.debtMinor, b.currency)] : null,
        ...Object.entries(b.taskBalancesMinor).map(([k, v]) => [`${k} earnings`, money(v, b.currency)]),
        ['On hold for withdrawals', money(b.reservedBalanceMinor, b.currency)],
        ['Deposits waiting review', money(b.pendingDepositsMinor, b.currency)],
        ['Deposited, all time', money(b.totalDepositedMinor, b.currency)],
        ['Withdrawn, all time', money(b.totalWithdrawnMinor, b.currency)],
      ])),
      panel('Deposits', money_.deposits.length ? h('ul', { class: 'zx-feed' }, money_.deposits.map(d => h('li', {},
        h('div', { class: 'zx-feed__body' }, h('a', { class: 'zx-feed__title', href: `/admin/deposits?id=${d.id}` }, d.reference), h('span', { class: 'zx-feed__meta' }, `${d.channel.name} · ${d.providerTxnId ?? d.senderPhone} · ${ago(d.createdAt)}`)),
        h('span', { class: 'zx-feed__amount' }, money(d.creditedAmountMinor ?? d.claimedAmountMinor, d.currency)), statusBadge(d.status)))) : h('p', { class: 'zx-hint' }, 'No deposits.')),
      panel('Withdrawals', money_.withdrawals.length ? h('ul', { class: 'zx-feed' }, money_.withdrawals.map(w => h('li', {},
        h('div', { class: 'zx-feed__body' }, h('a', { class: 'zx-feed__title', href: `/admin/withdrawals?id=${w.id}` }, w.reference), h('span', { class: 'zx-feed__meta' }, `${w.channel.name} · ${ago(w.createdAt)}`)),
        h('span', { class: 'zx-feed__amount' }, money(w.amountMinor, w.currency)), statusBadge(w.status)))) : h('p', { class: 'zx-hint' }, 'No withdrawals.')),
      panel('Statement', money_.statement.length ? h('ul', { class: 'zx-feed' }, money_.statement.map(t => h('li', {},
        h('div', { class: 'zx-feed__body' }, h('span', { class: 'zx-feed__title' }, t.description), h('span', { class: 'zx-feed__meta' }, `${t.balance} · ${when(t.createdAt)}${t.reference ? ` · ${t.reference}` : ''}`)),
        h('span', { class: `zx-feed__amount ${t.amountMinor.startsWith('-') ? 'zx-amount--out' : 'zx-amount--in'}` }, money(t.amountMinor, t.currency))))) : h('p', { class: 'zx-hint' }, 'No ledger entries.')),
      detail.fraudFlags.length ? panel('Fraud flags', h('ul', { class: 'zx-warnlist' }, detail.fraudFlags.map(f => h('li', {}, `${f.kind} (${f.severity}, ${f.status})`)))) : null,
      detail.auditTrail.length ? panel('Staff actions', h('ul', { class: 'zx-feed' }, detail.auditTrail.map(a => h('li', {}, h('div', { class: 'zx-feed__body' }, h('span', { class: 'zx-feed__title' }, a.action), h('span', { class: 'zx-feed__meta' }, `${when(a.created_at)}${a.reason ? ` · ${a.reason}` : ''}`)))))) : null,
    );
    const canFreeze = me.roles.some(r => r === 'admin' || r === 'compliance') && me.id !== m.id;
    const frozen = m.status === 'frozen';
    const btn = h('button', { type: 'button', class: `zx-btn ${frozen ? 'zx-btn--success' : 'zx-btn--danger'}` }, frozen ? 'Unfreeze account' : 'Freeze account');
    btn.addEventListener('click', async () => {
      if (await askForm({
        title: frozen ? 'Unfreeze account' : 'Freeze account', text: frozen ? 'The member can deposit and withdraw again.' : 'The member cannot claim deposits or withdraw while frozen.',
        submitLabel: frozen ? 'Unfreeze' : 'Freeze', tone: frozen ? 'success' : 'danger',
        fields: [{ name: 'reason', label: 'Reason', type: 'textarea', required: true, minLength: 5 }],
        submit: v => api.post(`/api/admin/members/${id}/${frozen ? 'unfreeze' : 'freeze'}`, { reason: v.reason }),
      })) await render();
    });
    const unlockButtons = me.roles.includes('admin') && me.id !== m.id
      ? ['password', 'email', 'phone'].map(kind => {
        const open = detail.unlocked?.[kind];
        const b = h('button', { type: 'button', class: 'zx-btn zx-btn--secondary' }, open ? `${kind} unlocked until ${when(open)}` : `Unlock ${kind} change`);
        b.addEventListener('click', async () => {
          if (await askForm({
            title: `Unlock ${kind} change`,
            text: 'Only after you have checked this is the real member. They can then make the change once in the next 24 hours.',
            submitLabel: 'Unlock for 24 hours',
            fields: [{ name: 'verification', label: 'How did you verify them?', type: 'textarea', required: true, minLength: 10 }],
            submit: v => api.post(`/api/admin/members/${id}/unlock`, { kind, verification: v.verification }),
          })) await render();
        });
        return b;
      })
      : [];
    // No SMS provider yet (owner, 2026-11-01): outside LivePay an admin confirms the member's number before withdrawals.
    const verifyBtn = me.roles.includes('admin') && me.id !== m.id && !m.phoneVerified ? h('button', { type: 'button', class: 'zx-btn zx-btn--secondary' }, 'Mark phone verified') : null;
    verifyBtn?.addEventListener('click', async () => {
      if (await askForm({
        title: 'Mark phone verified',
        text: `Only after you have checked that ${m.phone} belongs to ${m.username}, for example by calling it. Withdrawals are paid only to this number.`,
        submitLabel: 'Mark verified',
        fields: [{ name: 'verification', label: 'How did you check it?', type: 'textarea', required: true, minLength: 10 }],
        submit: v => api.post(`/api/admin/members/${id}/phone/verify`, { verification: v.verification }),
      })) await render();
    });
    // Admins can change who invited the member; referral rewards then move to the new line.
    const inviterBtn = me.roles.includes('admin') && me.id !== m.id ? h('button', { type: 'button', class: 'zx-btn zx-btn--secondary' }, 'Change inviter') : null;
    inviterBtn?.addEventListener('click', async () => {
      const result = await askForm({
        title: 'Change inviter',
        text: `Now invited by ${m.referrer ? m.referrer.username : 'nobody'}. Rewards already paid for this member, and for the people up to two levels below them, move to the new line. If an old inviter already used the money, their balance goes below zero and their next referral earnings repay it.`,
        submitLabel: 'Change inviter', tone: 'danger',
        fields: [
          { name: 'username', label: 'Username of the new inviter', required: true, minLength: 3 },
          { name: 'reason', label: 'Why does the inviter change?', type: 'textarea', required: true, minLength: 5 },
        ],
        submit: v => moneyPost(`/api/admin/members/${id}/inviter`, { username: v.username.replace(/^@/, ''), reason: v.reason }),
      });
      if (!result) return;
      const debts = result.moved.filter(r => r.debtMinor !== '0');
      toast.success(`Now invited by ${result.inviter}. ${result.moved.length} reward(s) moved${debts.length ? `; ${debts.length} left a debt` : ''}.`);
      await render();
    });
    // Owner, 2026-11-02: a member who paid an admin directly is activated here, recorded as Paid to admin.
    const activateBtn = me.roles.includes('admin') && me.id !== m.id && !b.membershipActive && m.status === 'active'
      ? h('button', { type: 'button', class: 'zx-btn zx-btn--success' }, 'Activate (paid to admin)') : null;
    activateBtn?.addEventListener('click', async () => {
      const result = await askForm({
        title: 'Activate (paid to admin)',
        text: `Only when ${m.username} has paid you the full activation fee. It is recorded as paid to admin and works like any activation: the account opens, a receipt is made and the inviters get their rewards. Move the money to a business method later with a Treasury channel transfer.`,
        submitLabel: 'Activate', tone: 'success',
        fields: [
          { name: 'note', label: 'How did they pay you?', type: 'textarea', required: true, minLength: 3 },
          { name: 'reference', label: 'Transaction ID or reference (optional)' },
          { name: 'payerPhone', label: 'Number that paid, with country code (optional)', inputmode: 'tel' },
        ],
        submit: v => moneyPost(`/api/admin/payments/members/${id}/activate`, {
          note: v.note, ...(v.reference ? { reference: v.reference } : {}), ...(v.payerPhone ? { payerPhone: v.payerPhone } : {}),
        }),
      });
      if (!result) return;
      toast.success(`${m.username} is activated. Receipt ${result.receiptNo}.`);
      await render();
    });
    // Owner, 2026-12-23: an admin deactivates a member activated by mistake. The fee and the referral rewards are reversed.
    const deactivateBtn = me.roles.includes('admin') && me.id !== m.id && b.membershipActive
      ? h('button', { type: 'button', class: 'zx-btn zx-btn--danger' }, 'Deactivate') : null;
    deactivateBtn?.addEventListener('click', async () => {
      const result = await askForm({
        title: 'Deactivate this member',
        text: `Only when ${m.username} was activated by mistake (for example a payment that never arrived). The activation fee is taken back out of platform revenue, the referral rewards it paid are taken back from the inviters (any part they already used becomes a debt, and they get an email), the receipt is marked cancelled and the account goes back to not activated. ${m.username} can activate again later with a new payment. If the money did arrive (for example the wrong member was confirmed), refund it by hand or confirm it for the right member: the system records it as never received.`,
        submitLabel: 'Deactivate', tone: 'danger',
        fields: [{ name: 'reason', label: 'What was the mistake?', type: 'textarea', required: true, minLength: 5 }],
        submit: v => moneyPost(`/api/admin/members/${id}/deactivate`, { reason: v.reason }),
      });
      if (!result) return;
      const debts = result.rewards.filter(r => r.debtMinor !== '0');
      toast.success(`${m.username} is deactivated. ${result.rewards.length} referral reward(s) taken back${debts.length ? `; ${debts.length} left a debt` : ''}.`);
      await render();
    });
    view.setActions(activateBtn, deactivateBtn, canFreeze ? btn : null, verifyBtn, inviterBtn, ...unlockButtons);
  };
  try {
    await render();
  } catch (err) {
    view.body.replaceChildren(h('p', { class: 'zx-error' }, err.message));
  }
}

export async function init({ me: current }) {
  me = current;
  $('#search').addEventListener('input', debounce(e => {
    state.q = e.target.value.trim();
    state.page = 1;
    void load();
  }));
  on($('#rows'), 'click', 'tr[data-open]', (_e, tr) => void openMember(tr.dataset.open));
  on($('#rows'), 'keydown', 'tr[data-open]', (e, tr) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      void openMember(tr.dataset.open);
    }
  });
  const tabs = [...document.querySelectorAll('.zx-tab[data-status]')];
  const selectTab = status => {
    state.status = status;
    for (const t of tabs) t.setAttribute('aria-selected', String(t.dataset.status === status));
  };
  for (const t of tabs) {
    t.addEventListener('click', () => {
      selectTab(t.dataset.status);
      state.page = 1;
      void load();
    });
  }
  // Other staff pages link here with ?q=username to find a member, paid or not.
  const q = queryParam('q');
  if (q) {
    state.q = q;
    $('#search').value = q;
    selectTab('all');
  }
  await load();
  const id = queryParam('id');
  if (id) await act(() => openMember(id));
}
