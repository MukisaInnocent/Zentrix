import { api } from '../core/api.js';
import { $ } from '../core/dom.js';
import { formatMoney } from '../core/format.js';
import { toast } from '../core/toast.js';

const money = (minor, currency) => formatMoney(minor, currency);
const set = (id, text) => {
  const el = $(id);
  if (el) el.textContent = text;
};

const TASKS = ['youtube', 'tiktok', 'ads', 'trivia', 'music', 'fixtap', 'chat'];
const SHOW_KEY = 'zx-dash-currency';

// Balance holds referral money only; deposited money shows under Deposit. Every figure, and its USD value, comes from
// the server: the browser only formats it.
function render(values, c) {
  set('#stat-available', money(values.availableBalanceMinor, c));
  set('#stat-deposit', money(values.depositBalanceMinor, c));
  set('#stat-total-earnings', money(values.totalEarningsMinor, c));
  set('#stat-expenses', money(values.expensesMinor, c));
  set('#stat-net', money(values.netEarningsMinor, c));
  set('#stat-withdrawn', money(values.totalWithdrawnMinor, c));
  set('#stat-pending', money(values.reservedBalanceMinor, c));
  set('#stat-referrals', money(values.referralEarningsMinor, c));
  for (const m of TASKS) set(`#task-${m}-val`, money(values.taskBalancesMinor[m], c));
}

// Own currency or USD (owner, 2026-12-23). Display only; the choice is kept on this device.
async function setupSwitch(summary) {
  const own = summary.currency;
  if (own === 'USD') return;
  const usd = (await api.get('/api/wallet/summary?show=USD').catch(() => null))?.shown;
  if (!usd) return; // no rate yet: the switch stays hidden
  const ownBtn = $('#cur-own');
  const usdBtn = $('#cur-usd');
  ownBtn.textContent = own;
  set('#cur-rate', `1 USD \u2248 ${own} ${Number(usd.rate).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  $('#cur-switch-wrap').hidden = false;
  const choose = showUsd => {
    ownBtn.setAttribute('aria-pressed', String(!showUsd));
    usdBtn.setAttribute('aria-pressed', String(showUsd));
    if (showUsd) render({ ...usd.amounts, taskBalancesMinor: usd.taskBalancesMinor }, 'USD');
    else render(summary, own);
    try { localStorage.setItem(SHOW_KEY, showUsd ? 'USD' : own); } catch { /* private mode */ }
  };
  ownBtn.addEventListener('click', () => choose(false));
  usdBtn.addEventListener('click', () => choose(true));
  let saved = null;
  try { saved = localStorage.getItem(SHOW_KEY); } catch { /* private mode */ }
  if (saved === 'USD') choose(true);
}

// A label only: no rank pays a prize (rule 3).
function showRank(rank) {
  set('#rank-name', `Rank: ${rank.name}`);
  $('#rank-badge').hidden = false;
}

export async function init({ me }) {
  set('#welcome-heading', `Welcome, ${me.username}`);
  set('#me-username', `@${me.username}`);
  set('#me-phone', me.phone ?? '');
  set('#me-email', me.email ?? '');
  set('#me-upline', me.referrer ? `@${me.referrer.username}` : 'None');

  const [summary, referrals] = await Promise.all([
    api.get('/api/wallet/summary').catch(() => null),
    api.get('/api/referrals').catch(() => null),
  ]);

  if (summary) {
    render(summary, summary.currency);
    void setupSwitch(summary);
  }

  if (referrals?.rank) showRank(referrals.rank);

  if (referrals) {
    // Only activated direct referrals count (owner, 2026-11-08).
    set('#me-referred', String(referrals.levels[1].active));
    const input = $('#ref-link-input');
    // The server builds it on the site's own address (https://pexerearn.com), whichever address the member uses.
    input.value = referrals.referralLink;
    $('#copy-ref-btn').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(input.value);
        toast.success('Referral link copied');
      } catch {
        input.select();
      }
    });
  }
}
