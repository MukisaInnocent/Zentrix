import { z } from 'zod';

const base64Key = z
  .string()
  .transform((value, ctx) => {
    const buf = Buffer.from(value, 'base64');
    if (buf.length !== 32) {
      ctx.addIssue({ code: 'custom', message: 'must be 32 bytes, base64-encoded' });
      return z.NEVER;
    }
    return buf;
  });

const EnvSchema = z.object({
  APP_MODE: z.enum(['test', 'live']).default('test'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default('0.0.0.0'),
  PUBLIC_ORIGIN: z.url({ protocol: /^https?$/ }).default('http://localhost:3000'),
  // Other https site addresses that serve the same app and may send state-changing requests, comma-separated
  // (for example the temporary CloudFront link while a custom domain is introduced). PUBLIC_ORIGIN stays the
  // address used in emails.
  EXTRA_ORIGINS: z.string().default(''),
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DATABASE_SSL: z.enum(['disable', 'require', 'verify']).default('disable'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  // How long to wait for a database connection. Aurora Serverless resuming from 0 ACU takes about 15 seconds.
  DATABASE_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  DATABASE_APP_ROLE: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/).optional(),
  CSRF_SECRET: z.string().min(32, 'CSRF_SECRET must be at least 32 characters'),
  DATA_ENCRYPTION_KEY: base64Key,
  COOKIE_SECURE: z.stringbool().optional(),
  SMTP_URL: z.string().optional(),
  // Resend (https://resend.com) email API key. When set, email goes through its HTTP API instead of SMTP.
  RESEND_API_KEY: z.string().optional(),
  // Signing secret of the Resend webhook that reports delivery (whsec_...). Without it the webhook answers 404.
  RESEND_WEBHOOK_SECRET: z.string().regex(/^$|^whsec_[A-Za-z0-9+/=]{16,}$/).optional(),
  MAIL_FROM: z.string().min(3).default('Pexerearn <info@pexerearn.com>'),
  // AWS: the API runs in a VPC without internet access, so it hands each email to this S3 bucket and a mailer
  // function outside the VPC sends it (docs/DEPLOYMENT.md).
  // Empty means off (Terraform passes an empty value when no email service is set up).
  MAIL_S3_BUCKET: z.string().regex(/^$|^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).optional(),
  // Exchange rates for referral rewards paid across currencies: the free open.er-api.com endpoint, or (AWS, no
  // internet in the VPC) the snapshot the fetcher function leaves in FX_S3_BUCKET. 'none' stores no rates.
  FX_PROVIDER: z.enum(['open-er-api', 's3', 'none']).default('open-er-api'),
  FX_S3_BUCKET: z.string().regex(/^$|^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).optional(),
  // AWS: the bucket where the visits function leaves the daily visitor counts for the staff Events page. Empty: none.
  VISITS_S3_BUCKET: z.string().regex(/^$|^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).optional(),
  // AWS: the private bucket for files members sell in the shop. Empty: local disk in test mode, closed in live mode.
  PRODUCTS_S3_BUCKET: z.string().regex(/^$|^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).optional(),
  GEOIP_PROVIDER: z.enum(['none', 'test-header']).default('none'),
  // Mobile-money provider APIs (owner, 2026-10-30: LivePay; 2026-12-08: ObPay beside it, an admin picks which one
  // members use). 'none', 'simulator', or a comma list of real providers ("livepay,obpay"). Default: the simulator in
  // test mode, none in live mode. Neither provider has a sandbox, so their keys carry LIVE in their names and test
  // mode refuses to start with them.
  PAYMENT_PROVIDER: z.string().regex(/^(none|simulator|(livepay|obpay)(,(livepay|obpay))?)$/, 'none, simulator, livepay, obpay or livepay,obpay').optional(),
  LIVEPAY_LIVE_API_KEY: z.string().optional(),
  LIVEPAY_LIVE_WEBHOOK_SECRET: z.string().optional(),
  LIVEPAY_ACCOUNT_NUMBER: z.string().regex(/^$|^[A-Za-z0-9]{4,40}$/).optional(),
  LIVEPAY_BASE_URL: z.url({ protocol: /^https$/ }).default('https://livepay.me/api'),
  // The webhook address registered in the LivePay dashboard; it is part of what LivePay signs.
  LIVEPAY_WEBHOOK_URL: z.url({ protocol: /^https?$/ }).optional(),
  // AWS: the API has no internet, so provider commands go through this bucket to the paygate function.
  // Owner, 2026-10-30: try real LivePay on staging before go-live. Only this switch lets LivePay's keys load in test
  // mode; every LivePay payment then moves REAL money even though the site is in test mode. Refused in live mode.
  LIVEPAY_TRIAL: z.stringbool().default(false),
  // ObPay (obpay.online, docs/OBPAY.md): the secret key (sk_live_...) and the webhook signing secret (whsec_...).
  OBPAY_LIVE_SECRET_KEY: z.string().optional(),
  OBPAY_LIVE_WEBHOOK_SECRET: z.string().optional(),
  OBPAY_BASE_URL: z.url({ protocol: /^https$/ }).default('https://obpay.online/api/public/v1'),
  // Sent with every request as its callback address; ObPay signs the body only.
  OBPAY_WEBHOOK_URL: z.url({ protocol: /^https?$/ }).optional(),
  PAYGATE_S3_BUCKET: z.string().regex(/^$|^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  MIGRATE_ON_START: z.stringbool().default(false),
  SEED_ON_START: z.stringbool().default(false),
  // Test mode only: activation payments and withdrawals pass by themselves (owner, 2026-10-25).
  TEST_AUTO_APPROVE: z.stringbool().default(false),
  // Test mode only: the password of the `superadmin` account, which signs in without the second step.
  // Empty means not set (Terraform blanks it in live mode).
  TEST_SUPERADMIN_PASSWORD: z.union([z.literal(''), z.string().min(12, { error: 'TEST_SUPERADMIN_PASSWORD must be at least 12 characters.' })]).optional(),
  RUN_JOBS_IN_WEB: z.stringbool().default(false),
});

export type AppMode = 'test' | 'live';

export interface Config {
  appMode: AppMode;
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  host: string;
  publicOrigin: string;
  extraOrigins: string[];
  trustProxy: number;
  databaseUrl: string;
  databaseSsl: 'disable' | 'require' | 'verify';
  databasePoolMax: number;
  databaseConnectTimeoutMs: number;
  databaseAppRole: string | null;
  csrfSecret: string;
  dataEncryptionKey: Buffer;
  cookieSecure: boolean;
  smtpUrl: string | null;
  resendApiKey: string | null;
  resendWebhookSecret: string | null;
  mailFrom: string;
  mailS3Bucket: string | null;
  fxProvider: 'open-er-api' | 's3' | 'none';
  fxS3Bucket: string | null;
  visitsS3Bucket: string | null;
  productsS3Bucket: string | null;
  geoipProvider: 'none' | 'test-header';
  // 'live': the real providers in paymentProviders (empty otherwise).
  paymentProvider: 'none' | 'simulator' | 'live';
  paymentProviders: ('livepay' | 'obpay')[];
  obpaySecretKey: string | null;
  obpayWebhookSecret: string | null;
  obpayBaseUrl: string;
  obpayWebhookUrl: string;
  livepayApiKey: string | null;
  livepayWebhookSecret: string | null;
  livepayAccountNumber: string | null;
  livepayBaseUrl: string;
  livepayWebhookUrl: string;
  paygateS3Bucket: string | null;
  livepayTrial: boolean;
  logLevel: string;
  migrateOnStart: boolean;
  seedOnStart: boolean;
  testAutoApprove: boolean;
  testSuperadminPassword: string | null;
  runJobsInWeb: boolean;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

// Live-only secrets follow a naming rule: their variable name contains a LIVE word,
// e.g. PAYMENT_PROVIDER_LIVE_API_KEY. Test mode refuses to start when any is set (section 0).
export function liveOnlyKeys(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter(k => /(^|_)LIVE(_|$)/.test(k) && (env[k] ?? '') !== '');
}

export function isLocalOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '[::1]' ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
      /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
      hostname.endsWith('.local')
    );
  } catch {
    return false;
  }
}

function parseOrigins(raw: string): string[] {
  return raw.split(',').map(s => s.trim()).filter(Boolean).map(value => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new ConfigError(`EXTRA_ORIGINS: "${value}" is not a URL.`);
    }
    if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash) {
      throw new ConfigError(`EXTRA_ORIGINS: "${value}" must be an https origin such as https://example.com.`);
    }
    return url.origin;
  });
}

function providersOf(raw: string): Pick<Config, 'paymentProvider' | 'paymentProviders'> {
  if (raw === 'none' || raw === 'simulator') return { paymentProvider: raw, paymentProviders: [] };
  const list = [...new Set(raw.split(',') as ('livepay' | 'obpay')[])];
  return { paymentProvider: 'live', paymentProviders: list };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(i => `${i.path.join('.') || 'env'}: ${i.message}`);
    throw new ConfigError(`Invalid configuration:\n  ${lines.join('\n  ')}`);
  }
  const e = parsed.data;
  const origin = new URL(e.PUBLIC_ORIGIN).origin;
  const config: Config = {
    appMode: e.APP_MODE,
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    host: e.HOST,
    publicOrigin: origin,
    extraOrigins: parseOrigins(e.EXTRA_ORIGINS),
    trustProxy: e.TRUST_PROXY,
    databaseUrl: e.DATABASE_URL,
    databaseSsl: e.DATABASE_SSL,
    databasePoolMax: e.DATABASE_POOL_MAX,
    databaseConnectTimeoutMs: e.DATABASE_CONNECT_TIMEOUT_MS,
    databaseAppRole: e.DATABASE_APP_ROLE ?? null,
    csrfSecret: e.CSRF_SECRET,
    dataEncryptionKey: e.DATA_ENCRYPTION_KEY,
    cookieSecure: e.COOKIE_SECURE ?? !isLocalOrigin(origin),
    smtpUrl: e.SMTP_URL && e.SMTP_URL.length > 0 ? e.SMTP_URL : null,
    resendApiKey: e.RESEND_API_KEY && e.RESEND_API_KEY.length > 0 ? e.RESEND_API_KEY : null,
    resendWebhookSecret: e.RESEND_WEBHOOK_SECRET && e.RESEND_WEBHOOK_SECRET.length > 0 ? e.RESEND_WEBHOOK_SECRET : null,
    mailFrom: e.MAIL_FROM,
    mailS3Bucket: e.MAIL_S3_BUCKET && e.MAIL_S3_BUCKET.length > 0 ? e.MAIL_S3_BUCKET : null,
    fxProvider: e.FX_PROVIDER,
    fxS3Bucket: e.FX_S3_BUCKET && e.FX_S3_BUCKET.length > 0 ? e.FX_S3_BUCKET : null,
    visitsS3Bucket: e.VISITS_S3_BUCKET && e.VISITS_S3_BUCKET.length > 0 ? e.VISITS_S3_BUCKET : null,
    productsS3Bucket: e.PRODUCTS_S3_BUCKET || null,
    geoipProvider: e.GEOIP_PROVIDER,
    // The simulator activates members without money, so it is not the default on a production deployment (the launch
    // runs in test mode on AWS with manual payments).
    ...providersOf(e.PAYMENT_PROVIDER ?? (e.APP_MODE === 'test' && e.NODE_ENV !== 'production' ? 'simulator' : 'none')),
    obpaySecretKey: e.OBPAY_LIVE_SECRET_KEY || null,
    obpayWebhookSecret: e.OBPAY_LIVE_WEBHOOK_SECRET || null,
    obpayBaseUrl: e.OBPAY_BASE_URL,
    obpayWebhookUrl: e.OBPAY_WEBHOOK_URL ?? `${origin}/api/webhooks/obpay`,
    livepayApiKey: e.LIVEPAY_LIVE_API_KEY || null,
    livepayWebhookSecret: e.LIVEPAY_LIVE_WEBHOOK_SECRET || null,
    livepayAccountNumber: e.LIVEPAY_ACCOUNT_NUMBER || null,
    livepayBaseUrl: e.LIVEPAY_BASE_URL,
    livepayWebhookUrl: e.LIVEPAY_WEBHOOK_URL ?? `${origin}/api/webhooks/livepay`,
    paygateS3Bucket: e.PAYGATE_S3_BUCKET || null,
    livepayTrial: e.LIVEPAY_TRIAL,
    logLevel: e.LOG_LEVEL,
    migrateOnStart: e.MIGRATE_ON_START,
    seedOnStart: e.SEED_ON_START,
    testAutoApprove: e.TEST_AUTO_APPROVE,
    testSuperadminPassword: e.TEST_SUPERADMIN_PASSWORD || null,
    runJobsInWeb: e.RUN_JOBS_IN_WEB,
  };
  assertModeRules(config, env);
  return Object.freeze(config);
}

// Start-up rules that need only the environment. Database-dependent gates live in gates.ts.
export function assertModeRules(config: Config, env: NodeJS.ProcessEnv): void {
  if (!config.cookieSecure && !isLocalOrigin(config.publicOrigin)) {
    throw new ConfigError('COOKIE_SECURE=false is only allowed for a localhost PUBLIC_ORIGIN.');
  }
  const uses = (p: 'livepay' | 'obpay') => config.paymentProviders.includes(p);
  if (uses('obpay')) {
    const missing = [
      !config.obpayWebhookSecret && 'OBPAY_LIVE_WEBHOOK_SECRET',
      // With the S3 handoff (AWS) only the paygate function holds the secret key.
      !config.paygateS3Bucket && !config.obpaySecretKey && 'OBPAY_LIVE_SECRET_KEY',
    ].filter(Boolean);
    if (config.appMode !== 'live') {
      throw new ConfigError('PAYMENT_PROVIDER with obpay moves real money and needs APP_MODE=live (ObPay has no sandbox). Use simulator in test mode.');
    }
    if (missing.length > 0) throw new ConfigError(`PAYMENT_PROVIDER=obpay needs ${missing.join(', ')}.`);
  }
  if (uses('livepay')) {
    const missing = [
      !config.livepayWebhookSecret && 'LIVEPAY_LIVE_WEBHOOK_SECRET',
      // With the S3 handoff (AWS) only the paygate function holds the API key and account number.
      !config.paygateS3Bucket && !config.livepayApiKey && 'LIVEPAY_LIVE_API_KEY',
      !config.paygateS3Bucket && !config.livepayAccountNumber && 'LIVEPAY_ACCOUNT_NUMBER',
    ].filter(Boolean);
    if (config.appMode !== 'live' && !config.livepayTrial) {
      throw new ConfigError('PAYMENT_PROVIDER=livepay moves real money and needs APP_MODE=live (LivePay has no sandbox). Use simulator in test mode, or LIVEPAY_TRIAL=true for a deliberate staging trial.');
    }
    if (missing.length > 0) throw new ConfigError(`PAYMENT_PROVIDER=livepay needs ${missing.join(', ')}.`);
  }
  if (config.appMode === 'test') {
    // The LivePay trial lets only LivePay's own keys through; any other live-only secret still stops test mode.
    const live = liveOnlyKeys(env).filter(k => !(config.livepayTrial && k.startsWith('LIVEPAY_')));
    if (live.length > 0) {
      throw new ConfigError(`Test mode refuses to start while live-only secrets are set: ${live.join(', ')}`);
    }
    return;
  }
  const problems: string[] = [];
  if (config.nodeEnv !== 'production') problems.push('NODE_ENV must be production');
  if (!config.cookieSecure) problems.push('COOKIE_SECURE must be true');
  if (!config.publicOrigin.startsWith('https://')) problems.push('PUBLIC_ORIGIN must use https');
  // On AWS the API hands email to the mailer function through S3 (MAIL_S3_BUCKET); only the mailer holds the Resend key.
  if (!config.smtpUrl && !config.resendApiKey && !config.mailS3Bucket) problems.push('SMTP_URL, RESEND_API_KEY or MAIL_S3_BUCKET must be set');
  if (config.databaseSsl === 'disable') problems.push('DATABASE_SSL must not be disable');
  if (config.geoipProvider === 'test-header') problems.push('GEOIP_PROVIDER=test-header is test-only');
  if (config.seedOnStart) problems.push('SEED_ON_START must be false');
  if (config.testAutoApprove) problems.push('TEST_AUTO_APPROVE must be false');
  if (config.testSuperadminPassword) problems.push('TEST_SUPERADMIN_PASSWORD must not be set');
  if (config.paymentProvider === 'simulator') problems.push('PAYMENT_PROVIDER=simulator is test-only');
  if (config.livepayTrial) problems.push('LIVEPAY_TRIAL is for test-mode staging only');
  if (problems.length > 0) throw new ConfigError(`Live mode refuses to start: ${problems.join('; ')}.`);
}
