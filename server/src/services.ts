import type { Config } from './config/env.js';
import { createPool, type Pool } from './db/pool.js';
import type { Logger } from './lib/logger.js';
import { createFxSource, type FxSource } from './providers/fx.js';
import { createGeoIp, type GeoIp } from './providers/geoip.js';
import { createGateways, type PaymentGateways } from './providers/gateways.js';
import { createMailer, type Mailer } from './providers/mail.js';
import { createProductFiles, type ProductFiles } from './providers/product-files.js';
import { createSmsSender, type SmsSender } from './providers/sms.js';
import { createProviderBalance, type ProviderBalanceSource } from './providers/provider-balance.js';
import { createVisitsSource, type VisitsSource } from './providers/visits.js';

// Everything a request handler or job needs, created once per process and passed explicitly.
export interface Services {
  config: Config;
  logger: Logger;
  pool: Pool;
  mailer: Mailer;
  sms: SmsSender;
  geoip: GeoIp;
  fx: FxSource | null;
  // Mobile-money providers (LivePay, ObPay, or the simulator for both); null when payments are manual only.
  payments: PaymentGateways | null;
  // Daily site visitor counts (AWS only); null elsewhere.
  visits: VisitsSource | null;
  // The providers' real balances for the Overall balance page; null without a real provider.
  providerBalance: ProviderBalanceSource | null;
  // Files sold in the shop; null in live mode until the bucket exists.
  productFiles: ProductFiles | null;
  now: () => Date;
}

export function createServices(config: Config, logger: Logger, overrides: Partial<Services> = {}): Services {
  const pool =
    overrides.pool ??
    createPool({
      url: config.databaseUrl,
      ssl: config.databaseSsl,
      max: config.databasePoolMax,
      appRole: config.databaseAppRole,
      logger,
      connectTimeoutMs: config.databaseConnectTimeoutMs,
    });
  return {
    config,
    logger,
    pool,
    mailer: overrides.mailer ?? createMailer(config, pool),
    sms: overrides.sms ?? createSmsSender(config, pool),
    geoip: overrides.geoip ?? createGeoIp(config),
    fx: overrides.fx !== undefined ? overrides.fx : createFxSource(config),
    payments: overrides.payments !== undefined ? overrides.payments : createGateways(config),
    visits: overrides.visits !== undefined ? overrides.visits : createVisitsSource(config),
    providerBalance: overrides.providerBalance !== undefined ? overrides.providerBalance : createProviderBalance(config),
    productFiles: overrides.productFiles !== undefined ? overrides.productFiles : createProductFiles(config),
    now: overrides.now ?? (() => new Date()),
  };
}
