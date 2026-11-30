import { api } from '../core/api.js';
import { $, $$, h } from '../core/dom.js';
import { act, ago, askForm, debounce, emptyRow, kv, live, moneyPost, pager, panel, segmented, sheet, when } from '../admin/kit.js';
import { columnChart, splitBar } from '../admin/charts.js';

// Aviator in the staff console. The overview (owner, 2026-11-30) answers: how much the company made, how much was
// deposited directly, how much was transferred in from members' other balances, how much was sent out, and how many
// members cash out, are in profit and are in loss, for a chosen period. The other tabs list the money, the players,
// rounds, house money, flags, settings and the audit trail. Every figure is computed on the server. Admins change
// settings and house money; finance and support look.
let me = null;
const isAdmin = () => Boolean(me?.roles.includes('admin'));
// Amounts in the currency's main unit (UGX has no decimals).
const credits = n => Number(n ?? 0).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const count = (n, one, many = `${one}s`) => `${credits(n)} ${n === 1 ? one : many}`;
const pct = n => (n === null || n === undefined ? '-' : `${(n * 100).toFixed(1)}%`);
const x = n => (n === null || n === undefined ? '-' : `${Number(n).toFixed(2)}x`);
const signed = n => `${n > 0 ? '+' : ''}${credits(n)}`;
const tone = n => (n > 0 ? 'zx-text-success' : n < 0 ? 'zx-text-danger' : '');
const BADGE = { pending: 'zx-badge--warning', approved: 'zx-badge--success', completed: 'zx-badge--success', rejected: 'zx-badge--danger', win: 'zx-badge--success', loss: 'zx-badge--danger', waiting: 'zx-badge--brand', active: 'zx-badge--warning', crashed: '' };
const badge = s => h('span', { class: `zx-badge ${BADGE[s] ?? ''}` }, s);
const MOVES = { deposit: 'Deposited directly', transfer_in: 'Transferred in', transfer_out: 'Moved to main balance', withdrawal: 'Withdrawn' };
const MOVE_STATUS = { confirmed: 'Received', completed: 'Done', pending: 'Waiting', requested: 'Waiting', approved: 'Waiting', processing: 'Sending', paid: 'Paid', rejected: 'Rejected', failed: 'Failed', cancelled: 'Cancelled' };
const moveBadge = m => h('span', { class: `zx-badge ${m.state === 'done' ? 'zx-badge--success' : m.state === 'waiting' ? 'zx-badge--warning' : ''}` }, MOVE_STATUS[m.status] ?? m.status);
const kpi = (label, value, note, kind = '') => h('div', { class: `zx-kpi${kind ? ` zx-kpi--${kind}` : ''}` },
  h('span', { class: 'zx-kpi__label' }, label), h('span', { class: 'zx-kpi__value' }, String(value)), note ? h('span', { class: 'zx-kpi__note' }, note) : null);
const td = (text, cls) => h('td', cls ? { class: cls } : {}, text);
const fill = (id, list, cols, empty) => $(id).replaceChildren(...(list.length ? list : [emptyRow(cols, empty)]));

function button(label, onClick, kind = 'secondary') {
  const b = h('button', { type: 'button', class: `zx-btn zx-btn--${kind} zx-btn--sm` }, label);
  b.addEventListener('click', onClick);
  return b;
}
const memberLink = (userId, username) => h('a', { href: `/admin/members?id=${encodeURIComponent(userId)}` }, username);
function playerButton(userId, username) {
  const b = h('button', { type: 'button', class: 'av-name' }, username);
  b.addEventListener('click', () => void openPlayer(userId));
  return b;
}

// ----- Period and currency, shared by the overview, money and players tabs -----
const PERIODS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['all', 'All time']];
const PERIOD_TEXT = { today: 'today', yesterday: 'yesterday', 7: 'in the last 7 days', 30: 'in the last 30 days', 90: 'in the last 90 days', all: 'so far' };
const state = { period: 'all', currency: '', kind: 'all', movePage: 1, outcome: 'all', playerPage: 1 };
const query = extra => new URLSearchParams({ period: state.period, ...(state.currency ? { currency: state.currency } : {}), ...extra }).toString();

// ----- Overview -----
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function bucketLabel(key, bucket) {
  const [y, m, rest = ''] = key.split('-');
  const month = MONTHS[Number(m) - 1];
  if (bucket === 'month') return { label: `${month} ${y.slice(2)}`, long: `${month} ${y}` };
  const [d, hour] = rest.split(' ');
  if (bucket === 'hour') return { label: `${hour}:00`, long: `${Number(d)} ${month}, ${hour}:00 to ${hour}:59` };
  return { label: `${Number(d)} ${month}`, long: `${Number(d)} ${month} ${y}` };
}
const line = (label, value, note, sub = false) => h('div', sub ? { class: 'av-sub' } : {}, h('dt', {}, label), h('dd', {}, value), note ? h('small', {}, note) : null);

function alerts(d) {
  const list = [];
  const banner = (kind, ...children) => list.push(h('div', { class: `zx-banner zx-banner--${kind}` }, h('span', { class: 'zx-banner__text' }, ...children)));
  const houseTab = () => {
    const b = h('button', { type: 'button' }, 'Open house money');
    b.addEventListener('click', () => show('house'));
    return b;
  };
  if (!d.enabled) banner('warning', `Real-money Aviator is off for ${d.currency}. `, houseTab());
  else if (d.house.atFloor) banner('danger', `House money is at its floor: every round with bets ends at 1.00x. `, houseTab());
  if (d.paused) banner('warning', 'The game is paused. No new rounds start.');
  if (!d.books.agree) banner('danger', `The records and the ledger do not agree (members ${signed(d.books.difference)}, house ${signed(d.books.houseDifference)}). Check the Balance check page.`);
  if (d.moneyIn.waiting.count) banner('warning', `${count(d.moneyIn.waiting.count, 'Aviator deposit')} waiting to be confirmed (${d.currency} ${credits(d.moneyIn.waiting.amount)}). `, h('a', { href: '/admin/deposits' }, 'Open deposits'));
  if (d.moneyOut.waiting.count) banner('warning', `${count(d.moneyOut.waiting.count, 'Aviator withdrawal')} waiting to be paid (${d.currency} ${credits(d.moneyOut.waiting.amount)}). `, h('a', { href: '/admin/withdrawals' }, 'Open withdrawals'));
  $('#av-alerts').replaceChildren(...list);
}

async function loadOverview() {
  const asked = query();
  const d = await api.get(`/api/admin/aviator/dashboard?${asked}`);
  if (asked !== query()) return; // the period changed while this was loading
  const cash = n => `${n < 0 ? '-' : ''}${d.currency} ${credits(Math.abs(n))}`;
  const text = PERIOD_TEXT[d.period];
  const currency = $('#av-currency');
  currency.hidden = d.currencies.length < 2;
  currency.replaceChildren(...d.currencies.map(c => h('option', { value: c, selected: c === d.currency }, c)));
  alerts(d);

  const p = d.profit;
  const loss = p.period < 0;
  $('#av-hero').replaceChildren(
    h('div', { class: 'av-hero__main' },
      h('span', { class: 'av-label' }, `${loss ? 'Company loss' : 'Company profit'} ${text}`),
      h('span', { class: `av-hero__value${loss ? ' zx-text-danger' : ''}` }, cash(p.period)),
      h('p', { class: 'av-hero__note' }, p.staked
        ? `Members staked ${cash(p.staked)} on ${count(d.bets.total, 'bet')} and were paid ${cash(p.paid)} in winnings.${p.charges ? ` Withdrawal charges collected on top: ${cash(p.charges)}.` : ''}`
        : `No finished bets ${text}.`),
      p.staked && !loss
        ? splitBar([{ name: 'Paid back to members', value: p.paid, text: pct(p.returned), cls: 'av-rest' }, { name: 'Kept by the company', value: p.period, text: pct(p.margin), cls: 'av-gain' }])
        : loss ? h('p', { class: 'av-hero__note' }, `Members won ${pct(p.returned)} of what they staked, more than they put on.`) : null),
    h('dl', { class: 'av-mini' }, [['Today', p.today], ['Last 7 days', p.week], ['Last 30 days', p.month], ['All time', p.total]].map(([label, n]) =>
      h('div', {}, h('dt', {}, label), h('dd', { class: n < 0 ? 'zx-text-danger' : '' }, cash(n))))));

  const i = d.moneyIn;
  $('#av-in').replaceChildren(
    h('div', { class: 'av-card__head' }, h('h2', {}, 'Money sent in'), h('span', { class: 'zx-hint' }, count(i.members, 'member'))),
    h('span', { class: 'av-card__value' }, cash(i.total)),
    h('dl', { class: 'av-lines' },
      line('Deposited directly', credits(i.deposited.amount), `${count(i.deposited.count, 'deposit')} by ${count(i.deposited.members, 'member')}`),
      line('Transferred to Aviator', credits(i.transferred.amount), `${count(i.transferred.count, 'transfer')} by ${count(i.transferred.members, 'member')}`),
      line('From deposit balances', credits(i.transferred.fromDeposit), null, true),
      line('From main balances', credits(i.transferred.fromMain), null, true),
      line('Deposits waiting', credits(i.waiting.amount), i.waiting.count ? `${count(i.waiting.count, 'deposit')} not confirmed yet, not counted above` : 'None')));
  const o = d.moneyOut;
  $('#av-out').replaceChildren(
    h('div', { class: 'av-card__head' }, h('h2', {}, 'Money sent out'), h('span', { class: 'zx-hint' }, count(o.members, 'member'))),
    h('span', { class: 'av-card__value' }, cash(o.total)),
    h('dl', { class: 'av-lines' },
      line('Withdrawn to phones', credits(o.withdrawn.amount), `${count(o.withdrawn.count, 'withdrawal')} by ${count(o.withdrawn.members, 'member')}`),
      line('Moved to main balances', credits(o.transferred.amount), `${count(o.transferred.count, 'transfer')} by ${count(o.transferred.members, 'member')}`),
      line('Withdrawals waiting', credits(o.waiting.amount), o.waiting.count ? `${count(o.waiting.count, 'withdrawal')} not paid yet, not counted above` : 'None'),
      line('In less out', signed(d.netIn), `Money sent in less money sent out ${text}`)));
  const hs = d.house;
  $('#av-held').replaceChildren(
    h('div', { class: 'av-card__head' }, h('h2', {}, 'House money now'), h('span', { class: `zx-badge ${d.enabled ? 'zx-badge--success' : ''}` }, d.enabled ? 'Real money on' : 'Real money off')),
    h('span', { class: 'av-card__value' }, cash(hs.balance)),
    h('dl', { class: 'av-lines' },
      line('Floor', credits(hs.floor), hs.atFloor ? 'At or below the floor' : `${credits(hs.above)} above the floor`),
      line("Members' Aviator balances", credits(d.memberBalances), `${count(d.members.withBalance, 'member')} with money in Aviator`),
      line('Bets in the air', credits(d.books.inFlight)),
      line(`House money added ${text}`, credits(hs.funded), hs.returned ? `${credits(hs.returned)} returned to revenue` : null)));

  const m = d.members;
  $('#av-people-note').textContent = m.players ? `${count(m.players, 'member')} played ${text}: ${count(d.bets.total, 'bet')} in ${count(d.bets.rounds, 'round')}, ${cash(d.bets.average)} on average` : `Nobody played ${text}`;
  $('#av-people-bar').replaceChildren(m.players ? splitBar([
    { name: 'In profit', value: m.inProfit, text: credits(m.inProfit), cls: 'av-in' }, { name: 'Even', value: m.even, text: credits(m.even), cls: 'av-rest' },
    { name: 'In loss', value: m.inLoss, text: credits(m.inLoss), cls: 'av-out' },
  ]) : '');
  const share = n => (m.players ? `${Math.round((n / m.players) * 100)}% of players` : 'No players');
  const person = (label, n, note, outcome, cls) => {
    const b = h('button', { type: 'button', class: 'av-person' }, h('span', { class: 'av-label' }, cls ? h('i', { class: cls, 'aria-hidden': 'true' }) : null, label), h('strong', {}, credits(n)), h('span', {}, note));
    b.addEventListener('click', () => showPlayers(outcome));
    return b;
  };
  $('#av-people').replaceChildren(
    person('In profit', m.inProfit, `${share(m.inProfit)}, won ${cash(m.wonTotal)}`, 'profit', 'av-in'),
    person('In loss', m.inLoss, `${share(m.inLoss)}, lost ${cash(m.lostTotal)}`, 'loss', 'av-out'),
    person('Cashed out a win', m.cashedOut, `${share(m.cashedOut)}, ${count(d.bets.won, 'winning bet')}`, 'won'),
    person('Sent money in', m.putIn, cash(i.total), 'in'),
    person('Took money out', m.tookOut, cash(o.total), 'out'),
    person('Played', m.players, `${credits(d.bets.won)} bets won, ${credits(d.bets.lost)} lost`, 'all'));

  const data = keys => d.series.map(b => ({ ...bucketLabel(b.key, d.bucket), values: keys.map(k => b[k]) }));
  columnChart($('#av-chart-profit'), { title: 'Company profit over time', data: data(['profit']), series: [{ name: 'Profit', cls: 'av-gain', negCls: 'av-loss' }], format: cash });
  columnChart($('#av-chart-flow'), { title: 'Money in and out over time', data: data(['moneyIn', 'moneyOut']), series: [{ name: 'Money in', cls: 'av-in' }, { name: 'Money out', cls: 'av-out' }], format: cash });

  const row = q => h('tr', {}, h('td', {}, playerButton(q.userId, q.username)), td(credits(q.bets), 'av-num'), td(credits(q.staked), 'av-num'), td(credits(q.paid), 'av-num'), td(signed(q.net), `av-num zx-td-strong ${tone(q.net)}`));
  fill('#av-winners', d.topWinners.map(row), 5, `No members in profit ${text}.`);
  fill('#av-losers', d.topLosers.map(row), 5, `No members in loss ${text}.`);
  fill('#av-wins', d.biggestWins.map(b => h('tr', {}, h('td', {}, playerButton(b.userId, b.username)), td(credits(b.amount), 'av-num'), td(x(b.multiplier), 'av-num'),
    td(signed(b.profit), 'av-num zx-td-strong zx-text-success'), td(ago(b.date), 'zx-td-muted'))), 5, `No wins ${text}.`);

  const k = d.books;
  const less = n => (n ? `-${credits(n)}` : '0');
  $('#av-books').replaceChildren(
    h('div', { class: 'av-card__head' }, h('h2', {}, 'Where the money is (all time)'), h('span', { class: `zx-badge ${k.agree ? 'zx-badge--success' : 'zx-badge--danger'}` }, k.agree ? 'Matches the ledger' : 'Does not match the ledger')),
    h('dl', { class: 'av-lines' },
      line('Sent in by members', credits(k.moneyIn)),
      line('Less sent out', less(k.moneyOut), 'With withdrawal charges and withdrawals still waiting'),
      line("Less members' balances now", less(k.balances)),
      line('Less bets in the air', less(k.inFlight)),
      line('Company profit', cash(k.profit))));
}

// ----- House money (owner, 2026-11-19) -----
async function currencyAction(c, kind) {
  const isFund = kind === 'fund';
  const values = await askForm(kind === 'floor' ? {
    title: `Floor for ${c.currency}`,
    text: 'The house money never goes below this: the house limit ends a round first. At or below it, rounds with bets end at 1.00x.',
    fields: [{ name: 'floor', label: `Floor (${c.currency})`, inputmode: 'decimal', required: true, value: String(c.floor) }],
    submitLabel: 'Save',
    submit: v => api.put(`/api/admin/aviator/currencies/${c.currency}`, { floor: v.floor }),
  } : {
    title: isFund ? `Add house money (${c.currency})` : `Return house money to revenue (${c.currency})`,
    text: isFund ? 'Moves money from platform revenue into the Aviator house.' : `Moves money from the Aviator house back to platform revenue, never below the floor (${credits(c.floor)}).`,
    fields: [
      { name: 'amount', label: `Amount (${c.currency})`, inputmode: 'decimal', required: true },
      { name: 'reason', label: 'Reason (kept in the audit log)', required: true, minLength: 3, maxLength: 200 },
    ],
    submitLabel: isFund ? 'Add' : 'Return',
    submit: v => moneyPost('/api/admin/aviator/house', { currency: c.currency, direction: kind, amount: v.amount, reason: v.reason }),
  });
  if (values) await loadMoney();
}
async function toggleCurrency(c) {
  const on = !c.enabled;
  if (on && !confirm(`Switch real-money Aviator on for ${c.currency}? Members in that currency can then move money in and bet.`)) return;
  await act(async () => {
    await api.put(`/api/admin/aviator/currencies/${c.currency}`, { enabled: on });
    await loadMoney();
  }, on ? `Real money on for ${c.currency}.` : `Aviator closed for ${c.currency}.`);
}
async function loadMoney() {
  const { currencies } = await api.get('/api/admin/aviator/money');
  fill('#money-rows', currencies.map(c => h('tr', {},
    td(c.currency, 'zx-td-strong'), h('td', {}, h('span', { class: `zx-badge ${c.enabled ? 'zx-badge--success' : ''}` }, c.enabled ? 'On' : 'Off')),
    td(credits(c.house), `av-num ${c.house <= c.floor ? 'zx-text-danger' : ''}`), td(credits(c.floor), 'av-num'), td(`${credits(c.memberBalances)} (${c.playersWithBalance})`, 'av-num'),
    td(credits(c.inFlight), 'av-num'), td(signed(c.companyResult), `av-num ${tone(c.companyResult)}`),
    h('td', {}, isAdmin()
      ? h('span', { class: 'zx-row-actions' },
        button('Add house money', () => void currencyAction(c, 'fund')), button('Return', () => void currencyAction(c, 'return'), 'ghost'),
        button('Floor', () => void currencyAction(c, 'floor'), 'ghost'), button(c.enabled ? 'Switch off' : 'Switch on', () => void toggleCurrency(c), c.enabled ? 'ghost' : 'secondary'))
      : '-'))),
  8, 'No currencies set up.');
}

// ----- Live round -----
async function loadLive() {
  const r = await api.get('/api/admin/aviator/live');
  if (!r.round) {
    $('#live-kpis').replaceChildren(kpi('Round', '-', r.paused ? 'The game is paused' : 'No round yet'));
    fill('#live-bets', [], 5, 'No bets yet.');
    return;
  }
  const g = r.round;
  const now = g.status === 'waiting' ? `Starts in ${g.starts_in}s` : g.status === 'active' ? `In flight at ${x(g.multiplier)}` : `Flew away at ${x(g.crash_point)}`;
  $('#live-kpis').replaceChildren(
    kpi('Round', `#${g.id}`, r.paused ? 'Game paused: no new round after this one' : now, r.paused ? 'attention' : ''),
    kpi('Status', g.status, now),
    kpi('Bets', g.bets, `${r.players_in_flight} still in flight`),
    kpi('Staked', credits(g.staked), `Paid out ${credits(g.paid)}`),
  );
  fill('#live-bets', r.bets.map(b => h('tr', {}, td(b.username, 'zx-td-strong'), td(credits(b.amount), 'zx-td-mono'), h('td', {}, badge(b.result)), td(x(b.multiplier)), td(credits(b.payout), 'zx-td-mono'))),
    5, 'No bets in this round yet.');
}

// ----- Rounds -----
async function openRound(id) {
  const s = sheet(`Round #${id}`);
  await act(async () => {
    const r = await api.get(`/api/admin/aviator/rounds/${id}`);
    const f = r.fairness;
    const check = (ok) => h('span', { class: `zx-badge ${ok ? 'zx-badge--success' : 'zx-badge--danger'}` }, ok ? 'matches' : 'does not match');
    s.body.replaceChildren(
      panel('Round', kv([
        ['Status', r.round.status], ['Started', when(r.round.start_time)], ['Ended at', x(r.round.crash_point)],
        ['Crash point from the seed', x(r.round.seed_crash_point)], ['Ended by the house limit', r.round.house_limit ? 'Yes' : 'No'],
        ['Bets', `${r.round.bets} (${r.round.wins} won)`], ['Staked', credits(r.round.staked)], ['Paid out', credits(r.round.paid)],
        ['House profit', r.round.house_profit === null ? '-' : credits(r.round.house_profit)], ['House edge', r.round.house_edge_percent === null ? '-' : `${r.round.house_edge_percent}%`],
      ])),
      panel('Fairness check', f.verifiable
        ? kv([['Published hash', h('span', { class: 'zx-mono' }, f.hash)], ['Hash check', check(f.hash_matches)], ['Server seed', h('span', { class: 'zx-mono' }, f.server_seed)],
          ['Crash point from the seed', x(f.computed_crash_point)], ['Crash point check', check(f.crash_matches)], ['Formula', h('span', { class: 'zx-hint' }, f.formula)]])
        : h('p', { class: 'zx-hint' }, f.reason)),
      panel('Bets', r.bets.length
        ? h('div', { class: 'zx-table-wrap' }, h('table', { class: 'zx-table' },
          h('thead', {}, h('tr', {}, ...['Member', 'Bet', 'Result', 'Cashed out at', 'Payout'].map(c => h('th', { scope: 'col' }, c)))),
          h('tbody', {}, ...r.bets.map(b => h('tr', {}, td(b.username, 'zx-td-strong'), td(credits(b.amount), 'zx-td-mono'), h('td', {}, badge(b.result)), td(x(b.multiplier)), td(credits(b.payout), 'zx-td-mono'))))))
        : h('p', { class: 'zx-hint' }, 'No bets in this round.')),
    );
  });
}

async function loadRounds() {
  const { rounds } = await api.get('/api/admin/aviator/rounds?limit=100');
  fill('#rounds-rows', rounds.map(r => h('tr', {}, td(`#${r.id}`, 'zx-td-strong'), td(when(r.start_time), 'zx-td-muted'), h('td', {}, badge(r.status)), td(x(r.crash_point)),
    td(r.bets), td(credits(r.staked), 'zx-td-mono'), td(credits(r.paid), 'zx-td-mono'),
    td(r.house_profit === null ? '-' : credits(r.house_profit), `zx-td-mono ${tone(r.house_profit ?? 0)}`), h('td', {}, button('Details', () => void openRound(r.id))))),
  9, 'No rounds yet.');
}

// ----- Players -----
async function openPlayer(userId) {
  const s = sheet('Player');
  await act(async () => {
    const d = await api.get(`/api/admin/aviator/players/${userId}`);
    s.setTitle(d.user.username);
    const st = d.stats;
    s.body.replaceChildren(
      panel('Player', kv([
        ['Member', memberLink(d.user.id, d.user.username)], ['Account', d.user.status], ['Aviator balance', credits(d.user.balance)],
        ['Bets', `${st.bets} (${st.wins} won)`], ['Staked', credits(st.staked)], ['Paid out', credits(st.paid)],
        ['Net', h('span', { class: tone(st.net) }, signed(st.net))], ['Return', pct(st.rtp)], ['Best cash-out', x(st.best_multiplier)],
      ])),
      panel('Recent bets', d.bets.length
        ? h('div', { class: 'zx-table-wrap' }, h('table', { class: 'zx-table' },
          h('thead', {}, h('tr', {}, ...['Round', 'Bet', 'Result', 'At', 'Payout', 'When'].map(c => h('th', { scope: 'col' }, c)))),
          h('tbody', {}, ...d.bets.map(b => h('tr', {}, td(`#${b.round_id}`), td(credits(b.amount), 'zx-td-mono'), h('td', {}, badge(b.result)),
            td(b.result === 'win' ? x(b.multiplier) : '-'), td(credits(b.payout), 'zx-td-mono'), td(ago(b.date), 'zx-td-muted'))))))
        : h('p', { class: 'zx-hint' }, 'No bets yet.')),
      panel('Money in and out', d.transactions.length
        ? h('div', { class: 'zx-table-wrap' }, h('table', { class: 'zx-table' },
          h('thead', {}, h('tr', {}, ...['What', 'Amount', 'Charges', 'Status', 'When'].map(c => h('th', { scope: 'col' }, c)))),
          h('tbody', {}, ...d.transactions.map(t => h('tr', {}, td(MOVES[t.kind]), td(credits(t.amount), 'zx-td-mono'), td(t.fee ? credits(t.fee) : '-', 'zx-td-mono'),
            h('td', {}, moveBadge(t)), td(ago(t.at), 'zx-td-muted'))))))
        : h('p', { class: 'zx-hint' }, 'No money moved yet.')),
    );
  });
}

function showPlayers(outcome) {
  state.outcome = outcome;
  state.playerPage = 1;
  outcomes.render(outcome);
  $('#pl-sort').value = { profit: 'won', loss: 'lost', in: 'in', out: 'out' }[outcome] ?? 'recent';
  show('players');
}
let outcomes = null;

async function loadPlayers() {
  const q = $('#pl-q').value.trim();
  const r = await api.get(`/api/admin/aviator/players?${query({ outcome: state.outcome, sort: $('#pl-sort').value, page: state.playerPage, ...(q ? { q } : {}) })}`);
  fill('#pl-rows', r.players.map(p => h('tr', {}, h('td', {}, playerButton(p.userId, p.username), p.status === 'active' ? null : h('span', { class: 'zx-badge zx-badge--danger' }, p.status)),
    td(credits(p.deposited), 'av-num'), td(credits(p.transferred), 'av-num'), td(`${credits(p.wins)} of ${credits(p.bets)}`, 'av-num'), td(credits(p.staked), 'av-num'), td(credits(p.paid), 'av-num'),
    td(signed(p.net), `av-num zx-td-strong ${tone(p.net)}`), td(credits(p.out), 'av-num'), td(credits(p.balance), 'av-num'), td(p.lastBet ? ago(p.lastBet) : '-', 'zx-td-muted'))),
  10, 'No members match.');
  pager($('#pl-pager'), r, page => {
    state.playerPage = page;
    void act(loadPlayers);
  });
}

// ----- Money in and out -----
async function decide(r, action) {
  await act(async () => {
    await api.post(`/api/admin/aviator/requests/${r.id}/process`, { action });
    await loadMovements();
  }, `Request ${action === 'approve' ? 'approved' : 'rejected'}.`);
}

async function loadMovements() {
  const q = $('#mv-q').value.trim();
  const r = await api.get(`/api/admin/aviator/movements?${query({ kind: state.kind, page: state.movePage, ...(q ? { q } : {}) })}`);
  const ref = m => (m.paymentId ? h('a', { href: `/admin/${m.kind === 'deposit' ? 'deposits' : 'withdrawals'}?id=${encodeURIComponent(m.paymentId)}` }, m.reference) : '-');
  fill('#mv-rows', r.movements.map(m => h('tr', {}, td(when(m.at), 'zx-td-muted'), h('td', {}, playerButton(m.userId, m.username)), td(MOVES[m.kind]),
    td(`${m.kind === 'deposit' || m.kind === 'transfer_in' ? '+' : '-'}${credits(m.amount)}`, 'av-num zx-td-strong'), td(m.fee ? credits(m.fee) : '-', 'av-num'), h('td', {}, moveBadge(m)), h('td', { class: 'zx-td-mono' }, ref(m)))),
  7, 'No money moved in this period.');
  pager($('#mv-pager'), r, page => {
    state.movePage = page;
    void act(loadMovements);
  });
  // Old demo-credit requests are shown only while some are still waiting.
  const pending = (await api.get('/api/admin/aviator/requests')).requests.filter(t => t.status === 'pending');
  const canDecide = me?.roles.some(role => role === 'admin' || role === 'finance');
  $('#demo-card').hidden = !pending.length;
  fill('#demo-rows', pending.map(t => h('tr', {}, td(when(t.createdAt), 'zx-td-muted'), td(t.username), td(t.kind), td(credits(t.amount), 'av-num'),
    h('td', {}, canDecide ? h('span', { class: 'zx-row-actions' }, button('Approve', () => void decide(t, 'approve')), button('Reject', () => void decide(t, 'reject'), 'ghost')) : '-'))), 5, '');
}

// ----- Flags -----
async function loadFlags() {
  const f = await api.get('/api/admin/aviator/flags');
  $('#flags-rule').textContent = `High returns: ${f.rules.high_rtp}`;
  fill('#flags-rows', f.high_rtp.map(p => h('tr', {}, td(p.username, 'zx-td-strong'), td(p.bets), td(credits(p.staked), 'zx-td-mono'), td(credits(p.paid), 'zx-td-mono'),
    td(`${p.rtp.toFixed(2)}x`), h('td', {}, button('Open', () => void openPlayer(p.userId))))), 6, 'Nothing to review.');
}

// ----- Settings -----
async function loadSettings() {
  const s = await api.get('/api/admin/aviator/settings');
  const form = $('#settings-form');
  for (const [name, value] of Object.entries(s)) {
    const input = form.elements.namedItem(name);
    if (!input) continue;
    if (input.type === 'checkbox') input.checked = Boolean(value);
    else input.value = value;
  }
  $('#s-updated').textContent = `Last changed ${when(s.updated_at)}.`;
  for (const el of form.elements) el.disabled = !isAdmin();
}

function bindSettings() {
  const form = $('#settings-form');
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const v = name => form.elements.namedItem(name).value.trim();
    const body = {
      betting_seconds: Number(v('betting_seconds')), crash_display_seconds: Number(v('crash_display_seconds')), growth_rate: Number(v('growth_rate')),
      house_edge_percent: Number(v('house_edge_percent')),
      paused: form.elements.namedItem('paused').checked, pause_message: v('pause_message'),
    };
    const error = form.querySelector('[data-form-error]');
    error.hidden = true;
    const ok = await act(async () => {
      try {
        const r = await api.put('/api/admin/aviator/settings', body);
        await loadSettings();
        return r;
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
        throw err;
      }
    }, 'Settings saved.');
    if (ok) void loadLive();
  });
}

// ----- Audit -----
const ACTIONS = { 'aviator.currency_update': 'Currency changed', 'aviator.house_fund': 'House money added', 'aviator.house_return': 'House money returned', 'aviator.balance_adjust': 'Credits changed', 'aviator.settings_update': 'Settings changed', 'aviator.export': 'Exported', 'aviator.request_approved': 'Request approved', 'aviator.request_rejected': 'Request rejected' };
function details(a) {
  if (!a.details || typeof a.details !== 'object') return '-';
  return Object.entries(a.details).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ');
}
async function loadAudit() {
  const { entries } = await api.get('/api/admin/aviator/audit');
  fill('#audit-rows', entries.map(a => h('tr', {}, td(when(a.date), 'zx-td-muted'), td(a.staff || '-'), td(ACTIONS[a.action] ?? a.action), td(details(a)), td(a.reason || '-'), td(a.ip || '-', 'zx-td-mono'))),
    6, 'No Aviator changes yet.');
}

const LOADERS = { overview: loadOverview, movements: loadMovements, players: loadPlayers, house: loadMoney, live: loadLive, rounds: loadRounds, flags: loadFlags, settings: loadSettings, audit: loadAudit };
const WITH_PERIOD = ['overview', 'movements', 'players'];
let current = '';
let poll = null;

async function reload() {
  const tab = current;
  const section = $(`[data-panel="${tab}"]`);
  section.classList.add('zx-is-loading');
  try {
    await LOADERS[tab]();
  } finally {
    section.classList.remove('zx-is-loading');
  }
}

function show(tab) {
  current = tab;
  for (const b of $$('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  for (const p of $$('[data-panel]')) p.hidden = p.dataset.panel !== tab;
  $('#av-filters').hidden = !WITH_PERIOD.includes(tab);
  $('#av-live').hidden = tab !== 'overview';
  if (tab === 'overview' && poll) void poll.refresh();
  else void act(reload);
}

export async function init({ me: staff }) {
  me = staff;
  if (!isAdmin()) for (const el of $$('[data-admin-only]')) el.hidden = true;
  for (const b of $$('[data-tab]')) b.addEventListener('click', () => show(b.dataset.tab));
  const changed = () => {
    state.movePage = 1;
    state.playerPage = 1;
    void act(reload);
  };
  segmented($('#av-period'), PERIODS.map(([value, label]) => ({ value, label })), state.period, value => {
    state.period = value;
    changed();
  });
  $('#av-currency').addEventListener('change', e => {
    state.currency = e.target.value;
    changed();
  });
  segmented($('#mv-kind'), [{ value: 'all', label: 'All' }, ...Object.entries(MOVES).map(([value, label]) => ({ value, label }))], 'all', value => {
    state.kind = value;
    changed();
  });
  outcomes = segmented($('#pl-outcome'), [['all', 'All'], ['profit', 'In profit'], ['loss', 'In loss'], ['even', 'Even'], ['won', 'Cashed out a win'], ['in', 'Sent money in'], ['out', 'Took money out']].map(([value, label]) => ({ value, label })), 'all', value => {
    state.outcome = value;
    changed();
  });
  $('#pl-sort').addEventListener('change', changed);
  $('#pl-q').addEventListener('input', debounce(changed, 300));
  $('#mv-q').addEventListener('input', debounce(changed, 300));
  bindSettings();
  // The live round refreshes every second while its tab is open and the page is visible (as in the project).
  setInterval(() => {
    if (current === 'live' && document.visibilityState === 'visible') void loadLive().catch(() => {});
  }, 1000);
  show('overview');
  // The overview refreshes itself once a minute while it is open.
  let first = true;
  poll = live(async () => {
    if (first) first = false; // show() has just loaded it
    else if (current === 'overview') await loadOverview();
  }, { ms: 60_000, indicator: $('#av-live') });
}
