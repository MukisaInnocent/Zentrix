import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { z } from 'zod';
import type { Config } from '../config/env.js';
import { LivePayClient } from './livepay.js';
import { ObPayClient } from './obpay.js';

// The providers' real account balances (LivePay, and ObPay since 2026-12-08), for the staff Overall balance page
// (owner, 2026-11-10). On AWS the API has no
// internet, so the paygate function (outside the VPC) reads it every 15 minutes and leaves it in S3 under
// PAYGATE_BALANCE_KEY; the page reads that file and the database is never woken for it. Run directly (local,
// Render) it is read from LivePay on request. Balances are LivePay's own text, in major units ("1250000").

export const PAYGATE_BALANCE_KEY = 'paygate/balance/latest.json';
// The currencies read: Uganda, and Ghana since 2026-11-11 (docs/LIVEPAY.md).
export const PROVIDER_BALANCE_CURRENCIES = ['UGX', 'GHS'] as const;

const SnapshotSchema = z.object({
  readAt: z.string(),
  // provider: absent in files written before ObPay (those are LivePay's).
  balances: z.array(z.object({ provider: z.enum(['livepay', 'obpay']).optional(), currency: z.string().length(3), balance: z.string().max(40) })).max(20),
});
export type ProviderBalanceSnapshot = z.infer<typeof SnapshotSchema>;
export const readSnapshot = (json: string): ProviderBalanceSnapshot => SnapshotSchema.parse(JSON.parse(json));

export interface ProviderBalanceSource {
  latest(): Promise<ProviderBalanceSnapshot | null>;
}

type BalanceReader = { balance(currency: string): Promise<{ balance: string; status: string } | null> };

// Reads every currency's balance from each connected provider; a currency a provider does not answer is left out,
// and one provider failing does not lose the other's balances.
export async function readProviderBalances(clients: Partial<Record<'livepay' | 'obpay', BalanceReader>>, now: Date): Promise<ProviderBalanceSnapshot> {
  const balances: ProviderBalanceSnapshot['balances'] = [];
  for (const provider of ['livepay', 'obpay'] as const) {
    const client = clients[provider];
    if (!client) continue;
    for (const currency of PROVIDER_BALANCE_CURRENCIES) {
      const b = await client.balance(currency).catch(() => null);
      if (b && /^\d+(\.\d+)?$/.test(b.balance.trim())) balances.push({ provider, currency, balance: b.balance.trim() });
    }
  }
  return { readAt: now.toISOString(), balances };
}

// LivePay alone (kept for callers from before ObPay).
export const readLivePayBalances = (client: BalanceReader, now: Date) => readProviderBalances({ livepay: client }, now);

export class S3ProviderBalance implements ProviderBalanceSource {
  private readonly s3 = new S3Client({});
  constructor(private readonly bucket: string) {}
  async latest(): Promise<ProviderBalanceSnapshot | null> {
    try {
      const object = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: PAYGATE_BALANCE_KEY }));
      return readSnapshot(await object.Body!.transformToString());
    } catch (err) {
      if ((err as { name?: string }).name === 'NoSuchKey') return null;
      throw err;
    }
  }
}

export class DirectProviderBalance implements ProviderBalanceSource {
  constructor(private readonly clients: Partial<Record<'livepay' | 'obpay', BalanceReader>>) {}
  latest(): Promise<ProviderBalanceSnapshot | null> {
    return readProviderBalances(this.clients, new Date());
  }
}

// Tests: a fixed snapshot.
export class FixedProviderBalance implements ProviderBalanceSource {
  constructor(private readonly value: ProviderBalanceSnapshot | null) {}
  latest(): Promise<ProviderBalanceSnapshot | null> {
    return Promise.resolve(this.value);
  }
}

// Only where a real provider is used: the simulator has no balance.
export function createProviderBalance(config: Pick<Config, 'paymentProvider' | 'paymentProviders' | 'paygateS3Bucket' | 'livepayApiKey' | 'livepayAccountNumber' | 'livepayBaseUrl' | 'obpaySecretKey' | 'obpayBaseUrl'>): ProviderBalanceSource | null {
  if (config.paymentProvider !== 'live') return null;
  if (config.paygateS3Bucket) return new S3ProviderBalance(config.paygateS3Bucket);
  const clients: Partial<Record<'livepay' | 'obpay', BalanceReader>> = {};
  if (config.paymentProviders.includes('livepay') && config.livepayApiKey && config.livepayAccountNumber) {
    clients.livepay = new LivePayClient({ apiKey: config.livepayApiKey, accountNumber: config.livepayAccountNumber, baseUrl: config.livepayBaseUrl });
  }
  if (config.paymentProviders.includes('obpay') && config.obpaySecretKey) {
    clients.obpay = new ObPayClient({ secretKey: config.obpaySecretKey, baseUrl: config.obpayBaseUrl });
  }
  return Object.keys(clients).length > 0 ? new DirectProviderBalance(clients) : null;
}
