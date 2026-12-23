import { Router, type Request } from 'express';
import { z } from 'zod';
import { limiter } from '../../http/rate-limit.js';
import { parse } from '../../http/validate.js';
import { badRequest } from '../../lib/errors.js';
import { MoneyFormatError, toMinor } from '../../lib/money.js';
import type { Services } from '../../services.js';
import { requireActivated, requireAuth } from '../auth/middleware.js';
import { currentCountryConfig } from '../countries/service.js';
import { idempotent, moneyTx } from '../ledger/idempotency.js';
import { BALANCE_SOURCES, getWalletSummary, memberInfo, requireConfig } from '../wallet/service.js';
import { exponentOf, flagActive, listChannels, publicChannel } from './common.js';
import { cancelDeposit, DEPOSIT_SELECT, depositView, listMemberDeposits, memberDepositView, submitDeposit, type DepositRow } from './deposits.js';
import { addMessage, findIssue, ISSUE_CATEGORIES, ISSUE_SELECT, issueView, messagesOf, openIssue, type IssueRow } from './issues.js';
import { chargeBands, listMemberWithdrawals, memberCancelWithdrawal, quoteWithdrawal, requestWithdrawal, WITHDRAWAL_SELECT, withdrawalView, type WithdrawalRow } from './withdrawals.js';
import { maybeOne, rows } from '../../db/sql.js';
import { notifyPayment, notifyStaffOfPayment } from '../notifications/notify.js';
import { autoConfirmDeposit, autoPayWithdrawal, autopilotEnabled, ensureTestChannel } from './autopilot.js';
import { activeProvider, autoPayout, methodOpen, providerNetworks, sendCommand, startCollection } from './provider.js';
import type { ProviderCommand } from '../../providers/livepay.js';

const HOUR = 3_600_000;

// Amounts arrive as decimal strings in major units (D9); numbers are accepted from older pages.
export const AmountInput = z.union([z.string().trim().max(24), z.number().nonnegative()]).transform(String);

export async function amountToMinor(db: Parameters<typeof exponentOf>[0], currency: string, amount: string, field = 'amount'): Promise<bigint> {
  try {
    const minor = toMinor(amount, await exponentOf(db, currency));
    if (minor <= 0n) throw new MoneyFormatError('Enter an amount above zero.');
    return minor;
  } catch (err) {
    if (err instanceof MoneyFormatError) throw badRequest('validation_failed', err.message, { [field]: [err.message] });
    throw err;
  }
}

const Uuid = z.uuid();
const DepositBody = z.strictObject({
  purpose: z.enum(['activation', 'wallet', 'aviator']).default('activation'),
  // Wallet deposits only. The activation amount is always the fee and cannot be sent.
  amount: AmountInput.optional(),
  channel: z.string().trim().min(2).max(40),
  senderPhone: z.string().trim().min(4).max(32),
  // Manual claims carry the number that paid and the amount, no transaction ID (owner, 2026-12-23); one may still be sent.
  providerTxnId: z.string().trim().min(4, { error: 'Enter the transaction ID from your payment message.' }).max(60).optional(),
  note: z.string().trim().max(300).optional(),
});
// Paying through the provider (LivePay): the member approves a prompt on this phone. An activation is the fee; a
// deposit into the deposit balance carries the amount the member entered (owner, 2026-10-31).
const CollectBody = z.strictObject({
  channel: z.string().trim().min(2).max(40),
  phone: z.string().trim().min(4).max(32).optional(),
  // The mobile-money network, for every currency except UGX (owner, 2026-11-11: Ghana).
  network: z.string().trim().toUpperCase().max(20).optional(),
  purpose: z.enum(['activation', 'wallet', 'aviator']).default('activation'),
  amount: AmountInput.optional(),
});
const WithdrawBody = z.strictObject({ source: z.enum(BALANCE_SOURCES).default('main'), amount: AmountInput });
const QuoteQuery = z.object({ amount: z.string().trim().max(24) });
const IssueBody = z.strictObject({
  subjectType: z.enum(['deposit', 'withdrawal', 'other']),
  reference: z.string().trim().max(20).optional(),
  category: z.enum(ISSUE_CATEGORIES),
  message: z.string().trim().min(10, { error: 'Describe the problem in a sentence or two.' }).max(2000),
});
const MessageBody = z.strictObject({ body: z.string().trim().min(1).max(2000) });

function publicId(value: unknown): string {
  const id = Uuid.safeParse(value);
  if (!id.success) throw badRequest('validation_failed', 'Unknown record.');
  return id.data;
}

export function paymentsRouter(services: Services): Router {
  const { pool } = services;
  const router = Router();
  router.use(requireAuth);
  const byUser = (req: Request) => `u${req.auth!.userId}`;
  // Withdrawals open only after the activation fee is confirmed; the activation payment itself must not wait.
  // Aviator is open before activation (owner, 2026-11-11) and its balance is withdrawable (owner, 2026-11-20), so a
  // member who has not activated may still read their withdrawals and charges, withdraw from the Aviator balance and
  // cancel their own request. A withdrawal from the main balance still needs activation.
  const activated = requireActivated(services);
  router.use('/withdrawals', (req, res, next) => {
    const aviatorRequest = req.method === 'POST' && req.path === '/' && (req.body as { source?: unknown } | undefined)?.source === 'aviator';
    const ownCancel = req.method === 'POST' && /^\/[^/]+\/cancel$/.test(req.path);
    if (req.method === 'GET' || aviatorRequest || ownCancel) return next();
    return activated(req, res, next);
  });

  // The activation payment page: the fee, the payment methods for the member's country (USSD and merchant
  // codes), and whether the account is already active.
  router.get('/channels', async (req, res) => {
    const member = await memberInfo(pool, req.auth!.userId);
    const config = await currentCountryConfig(pool, member.countryCode);
    // The activation fee may be in another currency than the account (USD outside the owner's table): methods in
    // either currency are listed, each with its currency, and the pages pick the ones they need.
    const feeCurrency = config?.feeCurrency ?? member.currency;
    await ensureTestChannel(services, member);
    if (feeCurrency !== member.currency) await ensureTestChannel(services, { countryCode: member.countryCode, currency: feeCurrency });
    const active = await activeProvider(pool);
    const [channels, deposits, withdrawals, summary, networks] = await Promise.all([
      listChannels(pool, { country: member.countryCode }).then(list => list.filter(c => c.currency === member.currency || c.currency === feeCurrency)),
      flagActive(pool, 'deposits_paused', member.currency),
      flagActive(pool, 'withdrawals_paused', member.currency),
      getWalletSummary(pool, req.auth!.userId),
      providerNetworks(pool, active, member.currency),
    ]);
    res.json({
      currency: member.currency,
      country: member.countryCode,
      phone: member.phone,
      // The test autopilot pays demo withdrawals to the registered phone without verifying it first.
      payoutPhone: member.phoneVerified || autopilotEnabled(services) ? member.phone : null,
      depositsPaused: deposits.active,
      withdrawalsPaused: withdrawals.active,
      // Test mode with TEST_AUTO_APPROVE: payments pass by themselves, and the page says so.
      autoApprove: services.config.appMode === 'test' && services.config.testAutoApprove,
      // Staging LivePay trial: LivePay prompts take real money although the site is in test mode.
      livepayTrial: services.config.appMode === 'test' && services.config.livepayTrial && services.config.paymentProviders.includes('livepay') && active === 'livepay',
      activation: { active: summary.membershipActive, activatedAt: summary.membershipActivatedAt, feeMinor: summary.membershipFeeMinor, feeCurrency },
      // Networks to pick from for a prompt in the member's currency (LivePay outside Uganda; empty otherwise).
      providerNetworks: (networks ?? []).map(n => ({ code: n.code, label: n.label })),
      // Provider methods show only for the provider staff chose (LivePay or ObPay) while it is connected.
      channels: channels.filter(c => (c.depositsEnabled || c.payoutsEnabled) && methodOpen(services, active, c)).map(publicChannel),
    });
  });

  router.get('/deposits', async (req, res) => {
    res.json({ deposits: await listMemberDeposits(pool, req.auth!.userId) });
  });

  router.post('/deposits', limiter(pool, { name: 'deposit-claim', windowMs: HOUR, limit: 20, key: byUser }), async (req, res) => {
    const input = parse(DepositBody, req.body);
    const result = await idempotent(pool, req, 'deposit.submit', async db => {
      if (input.purpose === 'activation' && input.amount !== undefined) {
        throw badRequest('validation_failed', 'The activation amount is fixed.', { amount: ['The activation amount is fixed.'] });
      }
      const member = await memberInfo(db, req.auth!.userId);
      const amountMinor = input.purpose !== 'activation' ? await amountToMinor(db, member.currency, input.amount ?? '') : undefined;
      const deposit = await submitDeposit(db, req.auth!.userId, {
        purpose: input.purpose, ...(amountMinor === undefined ? {} : { amountMinor }),
        channelCode: input.channel, senderPhone: input.senderPhone, providerTxnId: input.providerTxnId, note: input.note,
      });
      return { status: 201, body: { deposit } };
    });
    if (!result.replayed) {
      const deposit = result.body.deposit as { id: string; reference: string };
      await notifyPayment(services, 'deposit_submitted', deposit.reference);
      if (await autoConfirmDeposit(services, deposit.id)) await notifyPayment(services, 'deposit_confirmed', deposit.reference);
      else await notifyStaffOfPayment(services, 'deposit', deposit.reference);
    }
    res.status(result.status).json(result.body);
  });

  // Pay the activation fee with a mobile-money prompt (LivePay). The deposit waits as pending until LivePay's answer is
  // read back; the page polls GET /deposits. A repeated request (same Idempotency-Key) sends no second prompt.
  router.post('/collections', limiter(pool, { name: 'deposit-collect', windowMs: HOUR, limit: 10, key: byUser }), async (req, res) => {
    const input = parse(CollectBody, req.body);
    let command: ProviderCommand | null = null;
    const result = await idempotent(pool, req, 'deposit.collect', async db => {
      if (input.purpose === 'activation' && input.amount !== undefined) {
        throw badRequest('validation_failed', 'The activation amount is fixed.', { amount: ['The activation amount is fixed.'] });
      }
      const member = await memberInfo(db, req.auth!.userId);
      const amountMinor = input.purpose !== 'activation' ? await amountToMinor(db, member.currency, input.amount ?? '') : undefined;
      const started = await startCollection(db, services, req.auth!.userId, {
        channelCode: input.channel, phone: input.phone, network: input.network, purpose: input.purpose, ...(amountMinor === undefined ? {} : { amountMinor }),
      });
      command = started.command;
      return { status: 201, body: { deposit: started.deposit } };
    });
    if (command) {
      try {
        await sendCommand(services, command);
      } catch (err) {
        services.logger.error({ err, reference: (command as ProviderCommand).reference }, 'provider collection could not be sent now');
      }
    }
    const id = (result.body.deposit as { id: string }).id;
    const now = await maybeOne<DepositRow>(pool, `${DEPOSIT_SELECT} WHERE d.public_id = $1`, [id]);
    res.status(result.status).json(now ? { deposit: memberDepositView(depositView(now)) } : result.body);
  });

  router.post('/deposits/:id/cancel', async (req, res) => {
    const id = publicId(req.params.id);
    const deposit = await moneyTx(pool, db => cancelDeposit(db, req.auth!.userId, id));
    await notifyPayment(services, 'deposit_cancelled', deposit.reference);
    res.json({ deposit });
  });

  router.get('/withdrawals', async (req, res) => {
    res.json({ withdrawals: await listMemberWithdrawals(pool, req.auth!.userId) });
  });

  // Fee and limits previewed by the server (the browser never calculates money).
  router.get('/withdrawals/quote', async (req, res) => {
    const { amount } = parse(QuoteQuery, req.query);
    const member = await memberInfo(pool, req.auth!.userId);
    res.json({ quote: await quoteWithdrawal(pool, req.auth!.userId, await amountToMinor(pool, member.currency, amount)) });
  });

  // The withdrawal charge table and limits for the member's country, shown on the withdraw page.
  router.get('/withdrawals/charges', async (req, res) => {
    const member = await memberInfo(pool, req.auth!.userId);
    const config = await requireConfig(pool, member.countryCode);
    const bands = await chargeBands(pool, member.currency);
    let from = BigInt(config.withdrawalMinMinor);
    res.json({
      currency: member.currency,
      minMinor: config.withdrawalMinMinor,
      maxMinor: config.withdrawalMaxMinor,
      taxBasisPoints: config.withdrawalFeeBp,
      // A percentage charge (3% where there is no table) replaces the bands.
      chargeBasisPoints: config.withdrawalChargeBp,
      bands: (config.withdrawalChargeBp > 0 ? [] : bands).map(b => {
        const band = { fromMinor: from.toString(), upToMinor: b.upToMinor, chargeMinor: b.chargeMinor };
        from = BigInt(b.upToMinor);
        return band;
      }),
    });
  });

  router.post('/withdrawals', limiter(pool, { name: 'withdrawal', windowMs: HOUR, limit: 20, key: byUser }), async (req, res) => {
    const input = parse(WithdrawBody, req.body);
    const result = await idempotent(pool, req, 'withdrawal.request', async db => {
      const member = await memberInfo(db, req.auth!.userId);
      const amountMinor = await amountToMinor(db, member.currency, input.amount);
      const { withdrawal, quote } = await requestWithdrawal(db, req.auth!.userId, { source: input.source, amountMinor }, { skipPhoneCheck: autopilotEnabled(services) });
      return { status: 201, body: { withdrawal, quote } };
    });
    if (result.replayed) return void res.status(result.status).json(result.body);
    const withdrawal = result.body.withdrawal as { id: string; reference: string; currency: string };
    await notifyPayment(services, 'withdrawal_requested', withdrawal.reference);
    if (await autoPayWithdrawal(services, withdrawal.id, withdrawal.currency)) await notifyPayment(services, 'withdrawal_paid', withdrawal.reference, 'test mode');
    else if (await autoPayout(services, withdrawal.id)) {
      // Sent through LivePay without staff. A result that came straight back already emailed the member.
      const now = await maybeOne<{ status: string }>(pool, 'SELECT status FROM withdrawals WHERE public_id = $1', [withdrawal.id]);
      if (now?.status === 'processing') await notifyPayment(services, 'withdrawal_approved', withdrawal.reference);
    } else {
      // Test auto-approve may have approved it and then found no channel holding enough: staff finish it.
      const now = await maybeOne<{ status: string }>(pool, 'SELECT status FROM withdrawals WHERE public_id = $1', [withdrawal.id]);
      if (now && now.status !== 'requested') await notifyPayment(services, 'withdrawal_approved', withdrawal.reference);
      await notifyStaffOfPayment(services, 'withdrawal', withdrawal.reference);
    }
    // The member sees where the request stands now (approved, sent or paid), not only that it was received.
    const latest = await maybeOne<WithdrawalRow>(pool, `${WITHDRAWAL_SELECT} WHERE w.public_id = $1`, [withdrawal.id]);
    res.status(result.status).json(latest ? { ...result.body, withdrawal: withdrawalView(latest) } : result.body);
  });

  router.post('/withdrawals/:id/cancel', async (req, res) => {
    const id = publicId(req.params.id);
    const result = await idempotent(pool, req, `withdrawal.cancel.${id}`, async db => ({ status: 200, body: { withdrawal: await memberCancelWithdrawal(db, req.auth!.userId, id) } }));
    if (!result.replayed) await notifyPayment(services, 'withdrawal_cancelled', (result.body.withdrawal as { reference: string }).reference, 'Cancelled at your request.');
    res.status(result.status).json(result.body);
  });

  router.get('/issues', async (req, res) => {
    const list = await rows<IssueRow>(pool, `${ISSUE_SELECT} WHERE i.user_id = $1 ORDER BY i.id DESC LIMIT 50`, [req.auth!.userId]);
    res.json({ issues: list.map(issueView).map(({ assignedTo: _a, member: _m, ...rest }) => rest) });
  });

  router.post('/issues', limiter(pool, { name: 'issue-open', windowMs: HOUR, limit: 10, key: byUser }), async (req, res) => {
    const input = parse(IssueBody, req.body);
    const issue = await moneyTx(pool, db => openIssue(db, req.auth!.userId, input));
    res.status(201).json({ issue });
  });

  router.get('/issues/:id', async (req, res) => {
    const issue = await findIssue(pool, publicId(req.params.id), req.auth!.userId);
    const messages = (await messagesOf(pool, issue.id)).map(m => ({ ...m, author: m.fromStaff ? 'Pexerearn support' : m.author }));
    const { assignedTo: _a, member: _m, ...view } = issueView(issue);
    res.json({ issue: view, messages });
  });

  router.post('/issues/:id/messages', limiter(pool, { name: 'issue-message', windowMs: HOUR, limit: 30, key: byUser }), async (req, res) => {
    const { body } = parse(MessageBody, req.body);
    const id = publicId(req.params.id);
    await moneyTx(pool, async db => {
      const issue = await findIssue(db, id, req.auth!.userId);
      await addMessage(db, issue, req.auth!.userId, false, body);
    });
    res.status(201).json({ ok: true });
  });

  return router;
}
