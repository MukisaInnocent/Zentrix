import type { Request, Response } from 'express';
import type { PoolClient } from '../../db/pool.js';
import type { Db } from '../../db/sql.js';
import { maybeOne, one, rows } from '../../db/sql.js';
import { withTransaction } from '../../db/tx.js';
import { sha256 } from '../../lib/crypto.js';
import { AppError, badRequest, conflict, serviceUnavailable } from '../../lib/errors.js';
import { toDecimalString } from '../../lib/money.js';
import { providerLabel, type MethodProvider } from '../../providers/gateways.js';
import { providerAmountToMinor, scalar, verifyLivePaySignature, type PaymentGateway, type ProviderCommand, type ProviderOutcome } from '../../providers/livepay.js';
import { OBPAY_COLLECT, OBPAY_PAYOUT_CURRENCIES, safePayUrl, verifyObPaySignature } from '../../providers/obpay.js';
import { MISSING_FAIL_MINUTES, REVIEW_AFTER_HOURS } from '../../providers/paywatch.js';
import type { Services } from '../../services.js';
import type { Role } from '../auth/context.js';
import { currentCountryConfig } from '../countries/service.js';
import { accountId, balanceOf, InsufficientFundsError, move, post } from '../ledger/ledger.js';
import { moneyTx } from '../ledger/idempotency.js';
import { notifyPayment, type PaymentEvent } from '../notifications/notify.js';
import { getSetting } from '../settings/registry.js';
import { memberInfo } from '../wallet/service.js';
import { systemUser } from './autopilot.js';
import { channelByCode, listChannels, exponentOf, normalizePhone, normalizeTxnId, type Channel } from './common.js';
import { confirmDeposit, rejectDeposit, submitDeposit, type DepositView } from './deposits.js';
import { raise } from './reconciliation.js';
import { staffWithdrawalAction, WITHDRAWAL_SELECT, withdrawalView, type WithdrawalRow, type WithdrawalView } from './withdrawals.js';

// Payments through the provider API (owner, 2026-10-30: LivePay; docs/PLAN.md D29). A collection or payout is a
// provider_requests row plus a command; the provider's answers (outcomes) are applied here, by one function, whether
// they come straight back (local, Render, simulator), through S3 (AWS), from a webhook-triggered status read, or from
// the polling job. Money moves only on a status read that matches the request's amount and currency. The system
// account zx_livepay confirms, rejects and records payouts, so staff and member checks (two-person rule) still hold.

const PROVIDER_ACTOR = { username: 'zx_livepay', phone: '+256700990003' };

// LivePay's limits: 50 collections and status reads per 15 minutes, 5 payouts a minute. We keep a margin; status
// reads after a webhook may use part of it. A member may have 5 failed prompts a day, to at most 3 other numbers.
export const BUDGET = { readsPer15Min: 45, webhookReadsPer15Min: 48, payoutsPerMinute: 5, reserveForStatus: 10, failedPromptsPerDay: 5, otherNumbersPerDay: 3 };
// ObPay (owner, 2026-12-08): 90 writes a minute per merchant; status reads do not count but should come no faster
// than every 30 seconds per reference (RECHECK_MINUTES and the paygate watch keep to that).
const OBPAY_BUDGET = { ...BUDGET, readsPer15Min: 600, webhookReadsPer15Min: 700, payoutsPerMinute: 30, reserveForStatus: 100 };
const budgetOf = (provider: string) => (provider === 'obpay' ? OBPAY_BUDGET : BUDGET);
// A request with no answer is read again after this long; one still open after a day goes to staff review.
// On AWS the paygate function watches open requests every minute without the database (providers/paywatch.ts);
// the polling job there is a daily backstop.
const RECHECK_MINUTES = 1;

interface RequestRow {
  id: string; public_id: string; provider: string; kind: 'collect' | 'payout'; deposit_id: string | null; withdrawal_id: string | null;
  channel_id: string; reference: string; phone: string; amount_minor: string; currency_code: string; status: string;
  provider_ref: string | null; created_at: Date; network: string | null;
}

// The provider members pay through and payouts go out with (staff setting, owner 2026-12-08).
// 'manual' (owner, 2026-12-21): no provider; members see only the manual methods.
export type ActiveProvider = MethodProvider | 'manual';
export async function activeProvider(db: Db): Promise<ActiveProvider> {
  return getSetting(db, 'payments.active_provider');
}

// Networks a provider needs for a currency (none for UGX); null when the provider cannot take that currency.
// LivePay: the staff setting livepay.networks. ObPay finds the network from the number in Uganda and Ghana.
export async function providerNetworks(db: Db, provider: string | null, currency: string): Promise<{ code: string; label: string; prefixes: string[] }[] | null> {
  if (provider === 'manual') return [];
  if (provider === 'obpay') return OBPAY_COLLECT[currency]?.networks.map(n => ({ ...n, prefixes: [] })) ?? null;
  if (currency === 'UGX') return [];
  return (await getSetting(db, 'livepay.networks'))[currency] ?? null;
}

async function dialCodeOf(db: Db, countryCode: string): Promise<string> {
  return (await one<{ dial_code: string }>(db, 'SELECT dial_code FROM countries WHERE code = $1', [countryCode])).dial_code;
}

async function recordCall(db: Db, provider: string, op: ProviderCommand['op'], reference: string): Promise<void> {
  await db.query('INSERT INTO provider_calls (provider, op, reference) VALUES ($1, $2, $3)', [provider, op, reference]);
}

// Counting and recording calls happens under one lock, so concurrent requests cannot overshoot the budget.
async function lockBudget(db: Db): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('zentrix-provider-budget'))`);
}

async function callsSince(db: Db, provider: string, ops: string[], interval: string): Promise<number> {
  const row = await one<{ n: string }>(
    db, `SELECT count(*) AS n FROM provider_calls WHERE provider = $1 AND op = ANY($2) AND at > now() - $3::interval`, [provider, ops, interval],
  );
  return Number(row.n);
}

// The gateway that runs a payment method's provider here (the simulator in test mode).
function gatewayFor(services: Services, provider: string | null): PaymentGateway {
  const g = services.payments?.forMethod(provider) ?? null;
  if (!g) throw serviceUnavailable('payments.provider_off', 'Mobile money payments are not available right now. Please use another payment method.');
  return g;
}

// The chosen provider's payment method for a country, if one is set up, switched on and connected here.
export async function providerChannel(db: Db, services: Services, country: string, currency: string, use: 'deposits' | 'payouts'): Promise<Channel | null> {
  if (!services.payments) return null;
  const active = await activeProvider(db);
  if (!services.payments.forMethod(active)) return null;
  const list = await listChannels(db, { country, currency });
  return list.find(c => c.provider === active && (use === 'deposits' ? c.depositsEnabled : c.payoutsEnabled)) ?? null;
}

// Whether members can pay through this method now: a provider method shows only for the chosen, connected provider.
export function methodOpen(services: Services, active: ActiveProvider, c: Channel): boolean {
  return !c.provider || (c.provider === active && Boolean(services.payments?.forMethod(c.provider)));
}

async function commandFor(db: Db, r: Pick<RequestRow, 'kind' | 'reference' | 'currency_code' | 'phone' | 'amount_minor' | 'network'>, provider: string, customerName?: string): Promise<ProviderCommand> {
  const exponent = await exponentOf(db, r.currency_code);
  return {
    op: r.kind, provider: provider as ProviderCommand['provider'], reference: r.reference, currency: r.currency_code, phone: r.phone,
    amount: toDecimalString(BigInt(r.amount_minor), exponent),
    description: r.kind === 'collect' ? `Pexerearn payment ${r.reference}` : `Pexerearn withdrawal ${r.reference}`,
    ...(r.network ? { network: r.network } : {}),
    ...(customerName ? { customerName } : {}),
    createdAt: new Date().toISOString(),
  };
}

// Member: pay the activation fee, or deposit an amount into the deposit balance (owner, 2026-10-31), through the
// provider. Runs inside the request's idempotent transaction; the caller sends the returned command after commit
// (sendCommand), so no money call happens inside a transaction.
export async function startCollection(
  db: PoolClient, services: Services, userId: number,
  input: { channelCode: string; phone?: string | undefined; network?: string | undefined; purpose?: 'activation' | 'wallet' | 'aviator'; amountMinor?: bigint },
): Promise<{ deposit: DepositView; command: ProviderCommand }> {
  const member = await memberInfo(db, userId);
  // Only the chosen provider's method takes prompts (owner, 2026-12-08); a manual method is claimed, not prompted.
  const channel = await channelByCode(db, input.channelCode);
  if (!channel.provider || channel.provider !== await activeProvider(db) || !services.payments?.forMethod(channel.provider)) {
    throw badRequest('payments.channel_unavailable', 'This payment method is not available right now. Please choose another one.');
  }
  const g = gatewayFor(services, channel.provider);
  const budget = budgetOf(g.provider);
  // LivePay needs the network for every currency except UGX (owner, 2026-11-11: Ghana); the member picks it.
  const networks = await providerNetworks(db, channel.provider, channel.currency);
  if (networks === null) {
    throw badRequest('payments.channel_unavailable', 'Mobile money prompts are not available for your country yet. Please use another payment method.');
  }
  let network: string | null = null;
  if (networks.length > 0) {
    // The form sends the code in capitals (LivePay's codes); ObPay's are lower case: the provider's own spelling is sent.
    network = networks.find(n => n.code.toUpperCase() === input.network?.toUpperCase())?.code ?? null;
    if (!network) throw badRequest('validation_failed', 'Choose your mobile money network.', { network: ['Choose your mobile money network.'] });
  }
  // Owner, 2026-11-02: a member may pay from any number in their own country (a friend's phone, for example). Payouts
  // still go only to the registered number. To keep prompts from being sent to strangers, a member reaches at most 3
  // other numbers a day.
  const dial = await dialCodeOf(db, member.countryCode);
  const phone = normalizePhone(input.phone ?? member.phone ?? '');
  if (!phone.startsWith(`+${dial}`)) {
    throw badRequest('payments.phone_country', `Payment prompts go to numbers in your country only (+${dial}). To pay from another phone, use a manual method.`, { phone: [`Use a +${dial} number.`] });
  }
  if (phone !== member.phone) {
    const others = await rows<{ phone: string }>(
      db,
      `SELECT DISTINCT r.phone FROM provider_requests r JOIN deposits d ON d.id = r.deposit_id
       WHERE d.user_id = $1 AND r.phone <> $2 AND r.created_at > now() - interval '1 day'`,
      [userId, member.phone ?? ''],
    );
    if (others.length >= BUDGET.otherNumbersPerDay && !others.some(o => o.phone === phone)) {
      throw badRequest('payments.too_many_numbers', 'You have sent prompts to several other numbers today. Use one of those numbers or your registered number, or try again tomorrow.', { phone: ['Use a number you used today.'] });
    }
  }
  const failed = await one<{ n: string }>(
    db,
    `SELECT count(*) AS n FROM provider_requests r JOIN deposits d ON d.id = r.deposit_id
     WHERE d.user_id = $1 AND r.status = 'failed' AND r.created_at > now() - interval '1 day'
       -- ObPay: only prompts that reached the member count (a provider status). LivePay counts every failure, as it
       -- always has (owner, 2026-12-11: LivePay stays exactly as it was; the ObPay changes are for ObPay only).
       AND (r.provider <> 'obpay' OR r.provider_status IS NOT NULL)`,
    [userId],
  );
  if (Number(failed.n) >= BUDGET.failedPromptsPerDay) {
    throw badRequest('payments.too_many_failed', 'Several payment prompts did not go through today. Please try again tomorrow, or use another payment method.');
  }
  await lockBudget(db);
  if (await callsSince(db, g.provider, ['collect', 'status'], '15 minutes') >= budget.readsPer15Min - budget.reserveForStatus) {
    throw serviceUnavailable('payments.provider_busy', 'Mobile money payments are busy right now. Please try again in a few minutes, or use another payment method.');
  }
  // ObPay serves each currency for one country's numbers (XOF: Senegal, XAF: Cameroon).
  const market = channel.provider === 'obpay' ? OBPAY_COLLECT[channel.currency] : undefined;
  if (market && !phone.startsWith(`+${market.dial}`)) {
    throw badRequest('payments.channel_unavailable', 'Mobile money prompts are not available for your country yet. Please use another payment method.');
  }
  const deposit = await submitDeposit(db, userId, {
    purpose: input.purpose ?? 'activation', method: 'api', channelCode: input.channelCode, senderPhone: phone,
    ...(input.amountMinor === undefined ? {} : { amountMinor: input.amountMinor }),
  });
  // ObPay takes whole amounts only (no cents); refused here, before anything is sent.
  if (market && BigInt(deposit.claimedAmountMinor) % 10n ** BigInt(await exponentOf(db, deposit.currency)) !== 0n) {
    throw badRequest('validation_failed', 'Enter a whole amount, without cents.', { amount: ['Enter a whole amount, without cents.'] });
  }
  const d = await one<{ id: string; channel_id: string }>(db, 'SELECT id, channel_id FROM deposits WHERE public_id = $1', [deposit.id]);
  const request: RequestRow = await one<RequestRow>(
    db,
    `INSERT INTO provider_requests (provider, kind, deposit_id, channel_id, reference, phone, amount_minor, currency_code, network)
     VALUES ($1, 'collect', $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [g.provider, d.id, d.channel_id, deposit.reference, phone, deposit.claimedAmountMinor, deposit.currency, network],
  );
  await recordCall(db, g.provider, 'collect', request.reference);
  return { deposit, command: await commandFor(db, request, g.provider, member.username) };
}

// Staff: send an approved withdrawal through the provider (staffWithdrawalAction 'start'; the approver may send it,
// owner 2026-11-08); the provider's method for the member's country pays it.
export async function startPayout(
  db: PoolClient, services: Services, publicId: string, staff: { id: number; roles: Role[]; note?: string | null | undefined },
): Promise<{ withdrawal: WithdrawalView; command: ProviderCommand; before: WithdrawalView }> {
  const w = await maybeOne<{ id: string; reference: string; status: string; currency_code: string; amount_minor: string; payout_phone: string; country_code: string }>(
    db,
    `SELECT w.id, w.reference, w.status, w.currency_code, w.amount_minor, w.payout_phone, u.country_code
     FROM withdrawals w JOIN users u ON u.id = w.user_id WHERE w.public_id = $1`,
    [publicId],
  );
  if (!w) throw badRequest('validation_failed', 'Unknown withdrawal.');
  if (w.status !== 'approved') throw conflict('withdrawal.wrong_state', `This withdrawal is ${w.status}; only an approved withdrawal can be sent.`);
  const channel = await providerChannel(db, services, w.country_code, w.currency_code, 'payouts');
  if (!channel) throw badRequest('payments.channel_unavailable', 'No mobile money payout method of the chosen provider is switched on for this country. Pay this one by hand.');
  const g = gatewayFor(services, channel.provider);
  const label = providerLabel(channel.provider ?? '');
  await lockBudget(db);
  if (await callsSince(db, g.provider, ['payout'], '1 minute') >= budgetOf(g.provider).payoutsPerMinute) {
    throw serviceUnavailable('payments.provider_busy', `${label} takes only so many payouts a minute. Wait a minute and send again.`);
  }
  // The network for the registered number, from its prefix (owner, 2026-11-11: Ghana); UGX needs none. ObPay pays
  // Uganda numbers only (it needs the registered name, which it checks for Uganda only).
  const networks = channel.provider === 'obpay'
    ? ((OBPAY_PAYOUT_CURRENCIES as readonly string[]).includes(w.currency_code) ? [] : null)
    : await providerNetworks(db, channel.provider, w.currency_code);
  if (networks === null) throw badRequest('payments.channel_unavailable', `${label} payouts are not set up for ${w.currency_code}. Pay this one by hand.`);
  let network: string | null = null;
  if (networks.length > 0) {
    const local = w.payout_phone.slice(1 + (await dialCodeOf(db, w.country_code)).length);
    network = networks.find(n => n.prefixes.some(p => local.startsWith(p)))?.code ?? null;
    if (!network) throw badRequest('payments.network_unknown', 'The mobile money network of this number is not known. Pay this one by hand.');
  }
  // Never send real money the ledger says the provider account does not hold.
  const clearing = await accountId(db, { kind: 'payment_clearing', channelId: channel.id, currency: w.currency_code });
  if (await balanceOf(db, clearing) < BigInt(w.amount_minor)) {
    throw conflict('withdrawal.channel_short', `The ledger shows less money held on ${channel.name} than this payout. Record a channel transfer first.`);
  }
  const { before } = await staffWithdrawalAction(db, publicId, { action: 'start', staffId: staff.id, roles: staff.roles, note: staff.note ?? `Sent with ${channel.name}` });
  await db.query(`UPDATE withdrawals SET payout_method = 'api' WHERE id = $1`, [w.id]);
  const request = await one<RequestRow>(
    db,
    `INSERT INTO provider_requests (provider, kind, withdrawal_id, channel_id, reference, phone, amount_minor, currency_code, network)
     VALUES ($1, 'payout', $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [g.provider, w.id, channel.id, w.reference, w.payout_phone, w.amount_minor, w.currency_code, network],
  );
  await recordCall(db, g.provider, 'payout', request.reference);
  const after = withdrawalView(await one<WithdrawalRow>(db, `${WITHDRAWAL_SELECT} WHERE w.id = $1`, [w.id]));
  return { withdrawal: after, command: await commandFor(db, request, g.provider), before };
}

// Automatic payout (owner, 2026-10-31: Uganda). A withdrawal below the country's approval threshold
// (needs_two_people false), in a country with auto_payout on, is approved and sent
// through the chosen provider (LivePay or ObPay, staff setting) by zx_livepay right after the request, through the
// same steps staff use. Anything that stops it (the provider off or busy, no method of the chosen provider, the ledger
// short on its account, withdrawals paused) leaves the whole request untouched for staff. Returns whether a payout
// was sent.
export async function autoPayout(services: Services, publicId: string): Promise<boolean> {
  if (!services.payments) return false;
  // Manual payments only (owner, 2026-12-21): nothing is paid automatically; staff handle every withdrawal.
  if (await activeProvider(services.pool) === 'manual') return false;
  let command: ProviderCommand | null;
  try {
    command = await moneyTx(services.pool, async db => {
      const w = await maybeOne<{ status: string; needs_two_people: boolean; country_code: string }>(
        db,
        `SELECT w.status, w.needs_two_people, u.country_code FROM withdrawals w JOIN users u ON u.id = w.user_id WHERE w.public_id = $1 FOR UPDATE OF w`,
        [publicId],
      );
      if (!w || w.status !== 'requested' || w.needs_two_people) return null;
      const config = await currentCountryConfig(db, w.country_code);
      if (!config?.autoPayout) return null;
      const actor = await systemUser(db, services, PROVIDER_ACTOR);
      const note = `Below the approval amount: paid automatically through ${providerLabel(await activeProvider(db))}`;
      await staffWithdrawalAction(db, publicId, { action: 'approve', staffId: actor, roles: ['finance'], note });
      return (await startPayout(db, services, publicId, { id: actor, roles: ['finance'], note })).command;
    });
  } catch (err) {
    // The withdrawal request itself is already saved; whatever stopped the payout, staff finish it.
    if (err instanceof AppError) services.logger.warn({ withdrawalId: publicId, code: err.code }, 'automatic payout not sent; left for staff');
    else services.logger.error({ err, withdrawalId: publicId }, 'automatic payout failed; left for staff');
    return false;
  }
  if (!command) return false;
  try {
    await sendCommand(services, command);
  } catch (err) {
    // The polling job reads its status; nothing is lost.
    services.logger.error({ err, reference: command.reference }, 'automatic payout could not be sent now');
  }
  return true;
}

// Staff or the polling job: ask the provider for the latest status of a request.
export async function checkRequest(services: Services, reference: string, opts: { force?: boolean } = {}): Promise<boolean> {
  const r = await maybeOne<RequestRow>(services.pool, 'SELECT * FROM provider_requests WHERE reference = $1', [reference]);
  if (!r || r.status === 'succeeded' || r.status === 'failed') return false;
  // Read back from the provider that started it, whichever provider is chosen now.
  if (!services.payments?.forRequest(r.provider)) return false;
  const budget = budgetOf(r.provider);
  const limit = opts.force ? budget.webhookReadsPer15Min : budget.readsPer15Min;
  const allowed = await withTransaction(services.pool, async db => {
    await lockBudget(db);
    if (await callsSince(db, r.provider, ['collect', 'status'], '15 minutes') >= limit) return false;
    await recordCall(db, r.provider, 'status', reference);
    await db.query('UPDATE provider_requests SET checks = checks + 1, last_checked_at = now() WHERE id = $1', [r.id]);
    return true;
  });
  if (!allowed) return false;
  await sendCommand(services, {
    op: 'status', provider: r.provider as ProviderCommand['provider'], reference, currency: r.currency_code, createdAt: r.created_at.toISOString(),
  });
  return true;
}

// Sends a command and applies whatever comes straight back (nothing, on AWS: the outcome arrives through S3).
export async function sendCommand(services: Services, command: ProviderCommand): Promise<void> {
  const g = services.payments?.forRequest(command.provider) ?? null;
  if (!g) throw serviceUnavailable('payments.provider_off', 'Mobile money payments are not available right now. Please use another payment method.');
  const outcomes = await g.dispatch(command);
  for (const outcome of outcomes) await applyOutcome(services, outcome);
}

type Notice = { event: PaymentEvent; reference: string; note: string | null };

// Applies one provider outcome. Safe to repeat: a closed request ignores later outcomes, and every money step
// runs through the same deposit and withdrawal functions staff use, with their state checks.
export async function applyOutcome(services: Services, outcome: ProviderOutcome): Promise<void> {
  const notices = await moneyTx(services.pool, async db => {
    const out: Notice[] = [];
    const r = await maybeOne<RequestRow>(db, 'SELECT * FROM provider_requests WHERE reference = $1 FOR UPDATE', [outcome.reference]);
    if (!r) {
      services.logger.warn({ reference: outcome.reference, op: outcome.op }, 'provider outcome for an unknown reference ignored');
      return out;
    }
    const label = providerLabel(r.provider);
    if (r.status === 'succeeded' || r.status === 'failed') {
      // A result that contradicts a closed request (paid after we gave up, or reversed after success) is never
      // dropped silently: money may have moved twice or not at all.
      if (outcome.op === 'status' && ((r.status === 'failed' && outcome.status === 'succeeded') || (r.status === 'succeeded' && outcome.status === 'failed'))) {
        await raise(db, 'payments.provider_late_result', 'critical', r.currency_code,
          `${label} now reports ${r.reference} as ${outcome.rawStatus ?? outcome.status} (${outcome.currency ?? ''} ${outcome.amount ?? ''}), but it was closed as ${r.status}. Check the ${label} dashboard and refund or recover the money.`.slice(0, 500),
          { reference: r.reference, kind: r.kind, closedAs: r.status, providerStatus: outcome.rawStatus ?? null });
      }
      return out;
    }
    const ageMinutes = (services.now().getTime() - r.created_at.getTime()) / 60_000;

    if (outcome.op !== 'status') {
      if (outcome.accepted === 'yes') {
        if (outcome.shortPayout) {
          await raise(db, 'payments.provider_fee_mode', 'critical', r.currency_code,
            `${label} took its fee out of payout ${r.reference}, so the member receives less than the withdrawal. Set ${label}'s payout fees to "I pay" now; this payout will go to review.`.slice(0, 500),
            { reference: r.reference });
        }
        await db.query(
          `UPDATE provider_requests SET status = CASE WHEN status IN ('queued', 'sent') THEN 'pending' ELSE status END,
             provider_ref = coalesce($2, provider_ref), network = coalesce($3, network), message = $4, pay_url = coalesce($5, pay_url) WHERE id = $1`,
          [r.id, outcome.providerRef ?? null, outcome.network ?? null, outcome.message?.slice(0, 500) ?? null,
            r.kind === 'collect' ? safePayUrl(outcome.payUrl) ?? null : null],
        );
      } else if (outcome.accepted === 'no' && r.kind === 'collect') {
        out.push(...await fail(db, services, r, outcome, `${label} refused the request: ${outcome.message ?? `HTTP ${outcome.httpStatus ?? '?'}`}`));
      } else if (outcome.accepted === 'no' && outcome.notSent) {
        // Our own client stopped before calling the provider (ObPay: no registered name): nothing can have been
        // paid, but the member's money stays held until staff pay by hand or fail it.
        await review(db, r, outcome.message ?? `Not sent to ${label}.`);
      } else {
        // A payout is never failed on a refusal alone (it may be a retry of one LivePay is paying): a status read decides.
        await db.query(`UPDATE provider_requests SET status = CASE WHEN status = 'queued' THEN 'sent' ELSE status END, message = $2 WHERE id = $1`,
          [r.id, (outcome.message ?? 'No clear answer; the status will be checked.').slice(0, 500)]);
      }
      return out;
    }

    await db.query('UPDATE provider_requests SET provider_status = coalesce($2, provider_status) WHERE id = $1', [r.id, outcome.rawStatus ?? null]);
    switch (outcome.status) {
      case 'pending':
        await db.query(`UPDATE provider_requests SET status = 'pending' WHERE id = $1 AND status IN ('queued', 'sent')`, [r.id]);
        if (ageMinutes > REVIEW_AFTER_HOURS * 60) await review(db, r, `Still pending at ${label} after a day.`);
        break;
      case 'missing':
        // A payout is never failed automatically on "missing": a delayed send could still pay it. Staff check it.
        if (ageMinutes > MISSING_FAIL_MINUTES) {
          if (r.kind === 'collect') out.push(...await fail(db, services, r, outcome, `${label} has no record of this payment.`));
          else await review(db, r, `${label} has no record of this payout. Check the ${label} dashboard before failing or paying it.`);
        }
        break;
      case 'failed':
        out.push(...await fail(db, services, r, outcome, outcome.message ? `${label}: ${outcome.message}` : 'The mobile-money payment failed.'));
        break;
      case 'succeeded':
        out.push(...await succeed(db, services, r, outcome));
        break;
      default:
        // An answer we cannot read: a status word we do not know goes to staff; a failed call is read again later.
        if (outcome.rawStatus) await review(db, r, `${label} answered with an unknown status "${outcome.rawStatus}".`);
        else if (ageMinutes > REVIEW_AFTER_HOURS * 60) await review(db, r, `No usable answer from ${label} after a day.`);
    }
    return out;
  });
  for (const n of notices) await notifyPayment(services, n.event, n.reference, n.note);
}

async function review(db: PoolClient, r: RequestRow, message: string): Promise<void> {
  await db.query(`UPDATE provider_requests SET status = 'review', message = $2 WHERE id = $1`, [r.id, message.slice(0, 500)]);
  await raise(db, 'payments.provider_review', 'warning', r.currency_code, `${providerLabel(r.provider)} ${r.kind === 'collect' ? 'payment' : 'payout'} ${r.reference} needs a staff check: ${message}`.slice(0, 500), { reference: r.reference });
}

// What a member reads (Activate, Deposit and Withdraw pages, and the email) when a provider payment fails, LivePay or
// ObPay. The provider's own wording and codes stay on the request for staff (owner, 2026-12-10 and 2026-12-11).
export function memberFailureNote(outcome: ProviderOutcome, kind: 'collect' | 'payout'): string {
  if (outcome.op !== 'status') {
    return kind === 'collect'
      ? 'The mobile money service was busy at that moment.'
      : 'The mobile money service could not send this payout.';
  }
  if (outcome.status === 'missing') return kind === 'collect' ? 'The payment was not approved on the phone.' : 'The mobile money service has no record of this payout.';
  const said = `${outcome.message ?? ''} ${outcome.rawStatus ?? ''}`;
  if (/balance|insufficient|limit|not.?allowed/i.test(said)) {
    return kind === 'collect'
      ? 'There was not enough money on the paying number, or its limit was reached.'
      : 'The payout was declined by the mobile money network.';
  }
  if (/cancel|declin|reject|timeout|timed.?out|expire|pin/i.test(said)) return 'The payment was cancelled or not approved in time.';
  return kind === 'collect' ? 'The mobile money network did not complete it.' : 'The payout did not go through.';
}

async function fail(db: PoolClient, services: Services, r: RequestRow, outcome: ProviderOutcome, reason: string): Promise<Notice[]> {
  // Members read our own plain sentence for every provider (owner, 2026-12-11).
  const memberNote = memberFailureNote(outcome, r.kind);
  const actor = await systemUser(db, services, PROVIDER_ACTOR);
  await db.query(
    `UPDATE provider_requests SET status = 'failed', completed_at = now(), message = $2, provider_ref = coalesce($3, provider_ref) WHERE id = $1`,
    [r.id, reason.slice(0, 500), outcome.providerRef ?? null],
  );
  if (r.kind === 'collect') {
    const d = await one<{ public_id: string; reference: string; status: string }>(db, 'SELECT public_id, reference, status FROM deposits WHERE id = $1', [r.deposit_id]);
    if (d.status !== 'pending') return [];
    await rejectDeposit(db, actor, d.public_id, memberNote);
    return [{ event: 'deposit_rejected', reference: d.reference, note: memberNote }];
  }
  const w = await one<{ public_id: string; reference: string; status: string }>(db, 'SELECT public_id, reference, status FROM withdrawals WHERE id = $1', [r.withdrawal_id]);
  if (w.status !== 'processing') return [];
  await staffWithdrawalAction(db, w.public_id, { action: 'fail', staffId: actor, roles: ['finance'], note: memberNote });
  return [{ event: 'withdrawal_failed', reference: w.reference, note: memberNote }];
}

async function succeed(db: PoolClient, services: Services, r: RequestRow, outcome: ProviderOutcome): Promise<Notice[]> {
  const exponent = await exponentOf(db, r.currency_code);
  const minor = (value: string | undefined) => providerAmountToMinor(value, exponent);
  const amount = minor(outcome.amount);
  const requested = BigInt(r.amount_minor);
  const charge = minor(outcome.charge) ?? 0n;
  const label = providerLabel(r.provider);
  const obpay = r.provider === 'obpay';
  // A collection paid with the charge on top (LivePay set to charge the customer, owner 2026-11-10) reports the fee
  // plus the charge; the LivePay account then received the whole fee. ObPay always keeps its fee out of a collection.
  const memberPaidOnTop = !obpay && r.kind === 'collect' && charge > 0n && amount === requested + charge;
  // ObPay says which kind of request the reference is; a payout reported for a collection (or the reverse) is wrong.
  const wrongKind = outcome.kind !== undefined && outcome.kind !== r.kind;
  if ((amount !== requested && !memberPaidOnTop) || (outcome.currency ?? '').toUpperCase() !== r.currency_code || wrongKind) {
    await review(db, r, `${label} reports ${wrongKind ? `a ${outcome.kind} of ` : ''}${outcome.currency ?? '?'} ${outcome.amount ?? '?'} but we asked for ${r.kind === 'payout' ? 'a payout of ' : ''}${r.currency_code} ${toDecimalString(BigInt(r.amount_minor), exponent)}.`);
    await raise(db, 'payments.provider_amount_mismatch', 'critical', r.currency_code, `${label} amount does not match ${r.reference}. Nothing was recorded; check it on the ${label} dashboard.`, { reference: r.reference });
    return [];
  }
  const actor = await systemUser(db, services, PROVIDER_ACTOR);
  const txnId = outcome.providerTxnId ? normalizeTxnId(outcome.providerTxnId) : '';
  const payoutTxnId = /^[A-Z0-9.-]{4,40}$/.test(txnId) ? txnId : r.reference;
  // Platform revenue pays the charge only when the provider kept it out of what we asked for (ObPay always does).
  const platformPays = r.kind === 'payout' || obpay || (!memberPaidOnTop && (await getSetting(db, 'livepay.charge_payer')) === 'platform');
  // Money already moved at the provider: if our side refuses (account frozen, ledger short), keep the request for
  // staff instead of losing the result.
  await db.query('SAVEPOINT provider_apply');
  try {
    await db.query(
      `UPDATE provider_requests SET status = 'succeeded', completed_at = now(), provider_txn_id = $2, charge_minor = $3,
         provider_ref = coalesce($4, provider_ref), network = coalesce($5, network), message = $6 WHERE id = $1`,
      [r.id, outcome.providerTxnId ?? null, charge.toString(), outcome.providerRef ?? null, outcome.network ?? null, outcome.message?.slice(0, 500) ?? null],
    );
    let notice: Notice | null = null;
    if (r.kind === 'collect') {
      const d = await one<{ public_id: string; reference: string; status: string }>(db, 'SELECT public_id, reference, status FROM deposits WHERE id = $1', [r.deposit_id]);
      if (d.status === 'pending') {
        await confirmDeposit(db, actor, d.public_id, requested, `Paid with ${label}, transaction ${payoutTxnId}`);
        notice = { event: 'deposit_confirmed', reference: d.reference, note: null };
      } else {
        throw conflict('deposit.not_pending', `${label} collected the fee but deposit ${d.reference} is already ${d.status}; refund it or settle it by hand.`);
      }
    } else {
      const w = await one<{ public_id: string; reference: string; status: string }>(db, 'SELECT public_id, reference, status FROM withdrawals WHERE id = $1', [r.withdrawal_id]);
      const channel = await one<{ code: string }>(db, 'SELECT code FROM payment_channels WHERE id = $1', [r.channel_id]);
      await staffWithdrawalAction(db, w.public_id, {
        action: 'paid', staffId: actor, roles: ['finance'], channel: channel.code, payoutTxnId, note: `Paid with ${label}, transaction ${payoutTxnId}`,
      });
      notice = { event: 'withdrawal_paid', reference: w.reference, note: payoutTxnId };
    }
    if (charge > 0n && platformPays) await postCharge(db, r, charge, actor);
    // Set to "member" yet LivePay reports the fee alone with a charge: until LivePay's reporting is confirmed, staff
    // check that the account received the whole fee (the Overall balance page shows any gap).
    if (charge > 0n && !platformPays && !memberPaidOnTop) {
      await raise(db, 'payments.provider_charge_unclear', 'warning', r.currency_code,
        `LivePay reported the fee alone with a charge of ${toDecimalString(charge, exponent)} on ${r.reference}, and the member is set to pay charges. Check on the LivePay dashboard that the whole fee arrived.`,
        { reference: r.reference });
    }
    await db.query('RELEASE SAVEPOINT provider_apply');
    return [notice];
  } catch (err) {
    if (!(err instanceof AppError) && !(err instanceof InsufficientFundsError)) throw err;
    await db.query('ROLLBACK TO SAVEPOINT provider_apply');
    await review(db, r, `${label} reports success, but it could not be recorded: ${err.message}`);
    await raise(db, 'payments.provider_unrecorded', 'critical', r.currency_code, `${label} moved money for ${r.reference} but the ledger could not record it: ${err.message}`.slice(0, 500), { reference: r.reference });
    return [];
  }
}

// The provider's charge leaves the LivePay account: platform revenue -> the channel's cash. TODO(owner): whether
// members pay it instead.
// If platform revenue cannot cover it, the payment still stands and staff are told to record the charge.
async function postCharge(db: PoolClient, r: RequestRow, charge: bigint, actor: number): Promise<void> {
  const revenue = await accountId(db, { kind: 'platform_revenue', currency: r.currency_code });
  const clearing = await accountId(db, { kind: 'payment_clearing', channelId: Number(r.channel_id), currency: r.currency_code });
  await db.query('SAVEPOINT provider_charge');
  try {
    await post(db, {
      kind: 'provider_charge', memo: `${providerLabel(r.provider)} charge on ${r.reference}`, refType: 'provider_request', refId: r.reference, actorUserId: actor,
      legs: move(revenue, clearing, charge),
    });
    await db.query('RELEASE SAVEPOINT provider_charge');
  } catch (err) {
    if (!(err instanceof InsufficientFundsError)) throw err;
    await db.query('ROLLBACK TO SAVEPOINT provider_charge');
    await raise(db, 'payments.provider_charge_unrecorded', 'warning', r.currency_code,
      `${providerLabel(r.provider)} charged ${charge.toString()} on ${r.reference}, but platform revenue cannot cover it. Record it with a treasury entry.`, { reference: r.reference });
  }
}

// Polling job: reads the status of requests with no answer for a while (lost webhooks, timeouts, AWS handoff),
// oldest first, within the rate budget. Old call records are dropped.
export async function pollProviderRequests(services: Services): Promise<{ checked: number }> {
  if (!services.payments) return { checked: 0 };
  await services.pool.query(`DELETE FROM provider_calls WHERE at < now() - interval '1 day'`);
  // Each read is counted against its own provider's budget in checkRequest.
  const room = 10;
  const due = await rows<{ reference: string }>(
    services.pool,
    `SELECT reference FROM provider_requests
     WHERE status IN ('queued', 'sent', 'pending') AND coalesce(last_checked_at, updated_at) < now() - $1::interval
     ORDER BY coalesce(last_checked_at, created_at) LIMIT $2`,
    [`${RECHECK_MINUTES} minutes`, room],
  );
  let checked = 0;
  for (const { reference } of due) {
    try {
      if (await checkRequest(services, reference)) checked++;
      // Not checkable now (provider not connected here, or its budget spent): move it back in the line so it does
      // not hold up the other provider's requests.
      else await services.pool.query(`UPDATE provider_requests SET last_checked_at = now() WHERE reference = $1 AND status IN ('queued', 'sent', 'pending')`, [reference]);
    } catch (err) {
      services.logger.error({ err, reference }, 'provider status check failed');
    }
  }
  return { checked };
}

// LivePay webhook. Outside the session, CSRF and Origin checks; the signature over the raw body is the only way in.
// It moves no money: it reads the status back from LivePay (checkRequest), which carries the amount.
export function livePayWebhook(services: Services) {
  return async (req: Request, res: Response): Promise<void> => {
    const secret = services.config.livepayWebhookSecret;
    if (!secret || !services.payments) return void res.status(404).json({ error: { code: 'not_found', message: 'Not found.' } });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      if (!payload || typeof payload !== 'object') throw new Error('not an object');
    } catch {
      return void res.status(400).json({ error: { code: 'webhook.body', message: 'Unreadable event.' } });
    }
    const header = req.get('x-webhook-signature') ?? '';
    if (!verifyLivePaySignature(secret, services.config.livepayWebhookUrl, header, payload, services.now())) {
      return void res.status(401).json({ error: { code: 'webhook.signature', message: 'Bad signature.' } });
    }
    const reference = scalar(payload.customer_reference).slice(0, 30);
    const id = sha256(header).toString('hex');
    const fresh = await withTransaction(services.pool, async db =>
      maybeOne(db, 'INSERT INTO provider_webhook_events (id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id', [id]));
    if (fresh && reference) {
      try {
        await checkRequest(services, reference, { force: true });
      } catch (err) {
        // The polling job reads it again; LivePay must still get its 200 within 10 seconds.
        services.logger.error({ err, reference }, 'status read after a LivePay webhook failed');
      }
    }
    res.json({ ok: true });
  };
}

// ObPay webhook (owner, 2026-12-08). The signature is the HMAC of the raw body; it carries no timestamp, so a
// delivery can be replayed. Like LivePay's, it moves no money: it only reads the status back from ObPay.
export function obPayWebhook(services: Services) {
  return async (req: Request, res: Response): Promise<void> => {
    const secret = services.config.obpayWebhookSecret;
    if (!secret || !services.payments) return void res.status(404).json({ error: { code: 'not_found', message: 'Not found.' } });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifyObPaySignature(secret, body, req.get('x-obpay-signature') ?? '')) {
      return void res.status(401).json({ error: { code: 'webhook.signature', message: 'Bad signature.' } });
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      if (!payload || typeof payload !== 'object') throw new Error('not an object');
    } catch {
      return void res.status(400).json({ error: { code: 'webhook.body', message: 'Unreadable event.' } });
    }
    const data = payload.data && typeof payload.data === 'object' ? (payload.data as Record<string, unknown>) : {};
    const reference = scalar(data.reference).slice(0, 40);
    const id = `obpay:${sha256(body).toString('hex')}`;
    const seen = await maybeOne(services.pool, 'SELECT 1 FROM provider_webhook_events WHERE id = $1', [id]);
    if (!seen && reference) {
      try {
        // Marked as handled only once a read went out, so ObPay's retry still counts if the budget was spent.
        if (await checkRequest(services, reference, { force: true })) {
          await services.pool.query('INSERT INTO provider_webhook_events (id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
        }
      } catch (err) {
        // The polling job reads it again; ObPay must still get its 2xx within 8 seconds.
        services.logger.error({ err, reference }, 'status read after an ObPay webhook failed');
      }
    }
    res.json({ ok: true });
  };
}
