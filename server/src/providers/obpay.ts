import { createHmac, timingSafeEqual } from 'node:crypto';
import { mapStatus, scalar, type ProviderCommand, type ProviderExecutor, type ProviderOutcome } from './livepay.js';

// ObPay (obpay.online, owner 2026-12-08: replaces LivePay while LivePay is off; docs/OBPAY.md). Same commands and
// outcomes as LivePay, so modules/payments/provider.ts applies them the same way: money moves only on a status read
// (GET /transactions/{reference}) whose amount, currency and kind match. A webhook only triggers that read.
//
// From ObPay's docs: Bearer secret key; amounts in major units as JSON numbers; Uganda numbers local or
// international (we send 256..., without the plus); references up to 40 characters of letters, digits and . _ : -
// (ours are [A-Z0-9-]{4,30}); 202, 409 and duplicate replies mean "look up the reference, do not resend"; a payout
// needs the recipient's registered name (POST /verify-name, Uganda only); collections are credited less ObPay's fee
// (the status read shows the gross amount and fee_amount); a payout's fee is on top only when the ObPay account is
// set to wallet-paid fees ("I pay"), otherwise the recipient gets less, which a status read reports as a mismatch.

export interface ObPayOptions {
  secretKey: string;
  // Our webhook address, sent as each request's callback_url.
  callbackUrl?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const text = (value: unknown, max = 200): string | undefined => scalar(value).slice(0, max) || undefined;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

// Currencies ObPay may collect in for us: Uganda, and Ghana (no network needed there). Payouts: Uganda only, because
// ObPay needs the registered name and checks it for Uganda numbers only.
export const OBPAY_COLLECT_CURRENCIES = ['UGX', 'GHS'] as const;
export const OBPAY_PAYOUT_CURRENCIES = ['UGX'] as const;

export class ObPayClient implements ProviderExecutor {
  private readonly baseUrl: string;
  private readonly fetch: typeof fetch;
  constructor(private readonly opts: ObPayOptions) {
    this.baseUrl = (opts.baseUrl ?? 'https://obpay.online/api/public/v1').replace(/\/+$/, '');
    this.fetch = opts.fetch ?? fetch;
  }

  private async call(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.opts.secretKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 25_000),
    });
    let json: Record<string, unknown> = {};
    try {
      json = record(await res.json());
    } catch {
      // Not JSON (a gateway error page): the status code says enough.
    }
    return { status: res.status, json };
  }

  async execute(command: ProviderCommand): Promise<ProviderOutcome[]> {
    const base = { op: command.op, provider: 'obpay' as const, reference: command.reference, at: new Date().toISOString() };
    try {
      if (command.op === 'status') return [await this.status(command, base)];
      if (command.op === 'collect') return [await this.collect(command, base)];
      return [await this.payout(command, base)];
    } catch (err) {
      // Timeout or network failure: the request may or may not have reached ObPay.
      const message = err instanceof Error ? err.message.slice(0, 200) : 'request failed';
      return [command.op === 'status' ? { ...base, status: 'unknown', message } : { ...base, accepted: 'unsure', message }];
    }
  }

  private phone(command: ProviderCommand): string {
    return (command.phone ?? '').replace(/^\+/, '');
  }

  private async collect(command: ProviderCommand, base: ProviderOutcome): Promise<ProviderOutcome> {
    const { status, json } = await this.call('POST', '/collect', {
      reference: command.reference,
      currency: command.currency,
      amount: Number(command.amount),
      phone_number: this.phone(command),
      customer_name: command.customerName ?? 'Pexerearn member',
      customer_email: '',
      description: command.description ?? command.reference,
      ...(this.opts.callbackUrl ? { callback_url: this.opts.callbackUrl } : {}),
    });
    return this.submitted(base, status, json, 'collect');
  }

  private async payout(command: ProviderCommand, base: ProviderOutcome): Promise<ProviderOutcome> {
    if (!(OBPAY_PAYOUT_CURRENCIES as readonly string[]).includes(command.currency)) {
      return { ...base, accepted: 'no', notSent: true, message: `Not sent: ObPay payouts are set up for Uganda only, not ${command.currency}. Pay this one by hand.` };
    }
    // ObPay needs the name registered on the number; it is never made up.
    const check = await this.call('POST', '/verify-name', { phone_number: this.phone(command) });
    const found = record(check.json.data);
    const name = text(found.customer_name, 100);
    if (check.status !== 200 || check.json.success !== true || found.name_found !== true || !name) {
      const why = check.status === 200 && check.json.success === true
        ? 'the network shares no registered name for this number'
        : text(check.json.error, 200) ?? `the name check answered HTTP ${check.status}`;
      return { ...base, accepted: 'no', notSent: true, httpStatus: check.status, message: `Not sent: ${why}. Check the number with the member, then pay by hand.`.slice(0, 500) };
    }
    const { status, json } = await this.call('POST', '/payouts', {
      reference: command.reference,
      currency: command.currency,
      amount: Number(command.amount),
      phone_number: this.phone(command),
      customer_name: name,
      description: command.description ?? command.reference,
      ...(this.opts.callbackUrl ? { callback_url: this.opts.callbackUrl } : {}),
    });
    const outcome = this.submitted(base, status, json, 'payout');
    const data = record(json.data);
    if (outcome.accepted === 'yes') {
      outcome.network = text(found.network, 30);
      // Set to "Recipient pays", ObPay sends the member less than the withdrawal. The status read flags it; say why now.
      const gets = scalar(data.recipient_gets);
      if (scalar(data.fee_mode) === 'amount' || (gets !== '' && gets !== scalar(Number(command.amount)))) {
        outcome.shortPayout = true;
        outcome.message = `ObPay took its fee out of the amount sent (recipient gets ${gets || '?'}). Set ObPay's payout fees to "I pay".`;
      }
    }
    return outcome;
  }

  // The answer to a collection or payout request.
  private submitted(base: ProviderOutcome, status: number, json: Record<string, unknown>, op: 'collect' | 'payout'): ProviderOutcome {
    const data = record(json.data);
    const message = text(json.error ?? data.message ?? json.message, 500);
    if (status === 200 && json.success === true) {
      // A duplicate reply describes a request ObPay already has: the status read settles it.
      if (data.duplicate === true) return { ...base, accepted: 'unsure', httpStatus: status, message: message ?? 'ObPay already has this reference.' };
      return { ...base, accepted: 'yes', httpStatus: status, ...(message ? { message } : {}) };
    }
    // 202: not confirmed. 409: the reference exists or is being sent. 5xx: no clear answer. A payout answered with
    // 200 and success false is an unconfirmed submission too (ObPay's docs). Never resent with a new reference.
    const unsure = status === 202 || status === 409 || status >= 500 || (op === 'payout' && status === 200);
    return { ...base, accepted: unsure ? 'unsure' : 'no', httpStatus: status, ...(message ? { message } : {}) };
  }

  private async status(command: ProviderCommand, base: ProviderOutcome): Promise<ProviderOutcome> {
    const { status, json } = await this.call('GET', `/transactions/${encodeURIComponent(command.reference)}`);
    if (status === 404) return { ...base, status: 'missing', httpStatus: status };
    if (status !== 200 || json.success !== true) return { ...base, status: 'unknown', httpStatus: status, message: text(json.error ?? json.message) };
    const data = record(json.data);
    // An answer about another reference is no answer (read again later, review after a day).
    if (scalar(data.reference) !== '' && scalar(data.reference) !== command.reference) {
      return { ...base, status: 'unknown', httpStatus: status, message: 'ObPay answered about another reference.' };
    }
    const raw = text(data.status, 60) ?? '';
    const type = scalar(data.type);
    const kind = type === 'collection' ? 'collect' : type === 'payout' ? 'payout' : undefined;
    // Without the kind we cannot tell gross from net: staff check it (an unknown status with a word goes to review).
    if (!kind) return { ...base, status: 'unknown', rawStatus: `${raw || '?'} (no type)`, httpStatus: status, message: 'ObPay did not say whether this is a collection or a payout.' };
    // A payout counts only as what the recipient got (net_amount): without it, or with a fee taken out of it, the
    // amount does not match and the payout goes to review instead of being recorded as paid.
    const amount = kind === 'payout' ? text(data.net_amount, 30) : text(data.amount, 30);
    return {
      ...base, status: mapStatus(raw), rawStatus: raw, httpStatus: status, message: text(data.message ?? data.failure_reason),
      amount, currency: text(data.currency, 3), msisdn: text(data.phone_number, 20), charge: text(data.fee_amount ?? data.fee, 30),
      providerTxnId: text(data.transaction_id ?? data.network_reference ?? data.provider_reference, 100),
      ...(kind ? { kind } : {}),
    };
  }

  async balance(currency: string): Promise<{ balance: string; status: string } | null> {
    const { status, json } = await this.call('GET', `/balance?currency=${encodeURIComponent(currency)}`);
    const data = record(json.data);
    if (status !== 200 || json.success !== true || scalar(data.currency) !== currency) return null;
    const balance = scalar(data.available_balance ?? data.available);
    return balance ? { balance, status: 'available' } : null;
  }
}

// ObPay webhook signature: X-ObPay-Signature is the HMAC-SHA256 hex of the raw body with the webhook signing secret.
// It covers the whole body but carries no timestamp, so a delivery can be replayed: it only triggers a status read.
export function obPaySignature(secret: string, raw: Buffer): string {
  return createHmac('sha256', secret).update(raw).digest('hex');
}

export function verifyObPaySignature(secret: string, raw: Buffer, header: string): boolean {
  const given = header.trim();
  if (!/^[0-9a-f]{64}$/i.test(given)) return false;
  const expected = Buffer.from(obPaySignature(secret, raw), 'hex');
  const actual = Buffer.from(given, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
