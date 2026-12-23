import { z } from 'zod';
import type { Db } from '../../db/sql.js';
import { maybeOne, one, rows } from '../../db/sql.js';
import { parse } from '../../http/validate.js';

// Every global setting has a schema and a fallback. Values are versioned rows in `settings`; the newest
// valid version applies. Fallbacks marked TODO(owner) are placeholders until the owner confirms them.
export const SETTING_DEFS = {
  'legal.terms_version': {
    schema: z.string().min(1).max(40),
    fallback: '2026-10-v1',
    description: 'Version of the Terms members accept at sign-up when the country has no config.',
  },
  'legal.privacy_version': {
    schema: z.string().min(1).max(40),
    fallback: '2026-10-v1',
    description: 'Version of the Privacy notice members accept at sign-up when the country has no config.',
  },
  'support.contact': {
    // WhatsApp is optional (owner, 2026-11-01: contact details edited by admins, shown on the Contact page and the home page).
    schema: z.strictObject({ email: z.email(), phone: z.string().min(5).max(30), whatsapp: z.string().min(5).max(30).optional(), hours: z.string().min(1).max(80) }),
    fallback: { email: 'info@pexerearn.com', phone: '+256 700 000 000', hours: 'Mon to Fri, 09:00 to 17:00 EAT' },
    description: 'Support contact shown on the Contact page and the home page. TODO(owner): real details.',
  },
  // Referral rewards for levels 1 to 3 (owner's amounts as the fallback), in Uganda shillings, for every country,
  // converted into each receiver's currency (owner, 2026-11-10). Together they stay within the UGX 19,000 fee, so a reward can
  // never cost more than the activation it pays for.
  'referral.tier_amounts_ugx': {
    schema: z.strictObject({
      level1: z.int().min(0).max(19_000),
      level2: z.int().min(0).max(19_000),
      level3: z.int().min(0).max(19_000),
    }).refine(t => t.level1 + t.level2 + t.level3 <= 19_000, { error: 'The three rewards together must not exceed the UGX 19,000 activation fee.' }),
    fallback: { level1: 10_000, level2: 5_000, level3: 2_000 },
    description: 'Referral rewards in UGX for levels 1, 2 and 3, paid when the invited member activates, in every country: each receiver gets them converted into their own currency at the latest rate.',
  },
  // Voucher value choices, as multiples of the buyer's activation fee (never below the fee).
  'voucher.value_multiples': {
    schema: z.array(z.int().min(1).max(20)).min(1).max(8)
      .refine(list => list.every((v, i) => i === 0 || v > list[i - 1]!), { error: 'List the multiples from smallest to largest, without repeats.' }),
    fallback: [1, 2, 3, 5],
    description: 'Voucher values members can buy, as multiples of the activation fee (1 = exactly the fee).',
  },
  // The email provider's allowance (Resend free plan: 100 a day, 3,000 a month). Announcements use only what is
  // left after keeping `reserved` of each day free for members' own emails (sign-up, payments, rewards).
  'email.allowance': {
    schema: z.strictObject({
      daily: z.int().min(1).max(1_000_000),
      monthly: z.int().min(1).max(10_000_000),
      reserved: z.int().min(0).max(1_000_000),
    }).refine(a => a.reserved < a.daily, { error: 'Keep the reserved number below the daily allowance.' }),
    fallback: { daily: 100, monthly: 3_000, reserved: 40 },
    description: 'Emails the provider allows per day and per month, and how many of each day stay free for the emails members need (sign-up, payments, rewards). Announcements use the rest.',
  },
  // Chat with foreigners reward (owner, 2026-11-06; daily since 2026-11-08): virtual money (not withdrawable), claimed
  // once a day after opening the live chat link. Only amountUgx is used now. Converted into the member's currency.
  'chat.foreign_reward': {
    schema: z.strictObject({
      amountUgx: z.int().min(0).max(100_000),
      minMessages: z.int().min(1).max(100),
      dailyLimit: z.int().min(0).max(1_000),
    }),
    fallback: { amountUgx: 200, minMessages: 3, dailyLimit: 5 },
    description: "Chat with foreigners daily reward: UGX amount a member claims once a day after opening the live chat link (converted to each member's currency, not withdrawable; 0 turns it off). The message and per-day fields belong to the older per-chat reward and are no longer used. TODO(owner): amount.",
  },
  // Who bears LivePay's charge on a collection (owner, 2026-11-10). 'platform': LivePay keeps its charge out of the
  // fee, and the charge is recorded from platform revenue. 'member': the member's prompt includes the charge, so
  // the LivePay account receives the full fee. A status read showing the fee plus the charge always counts as paid
  // by the member. Payouts are not affected.
  // Owner, 2026-12-08: LivePay is off and ObPay takes over; when LivePay is back an admin switches here, with no
  // deploy. Members see only this provider's payment methods, and automatic and staff payouts go through it. Payments
  // already started finish with the provider that started them. The fallback keeps today's behaviour.
  // Owner, 2026-12-21: 'manual' switches both providers off for now: members see only the manual methods (send money
  // straight to the account shown, then enter the transaction ID), no prompt is sent and no payout goes through an
  // API. Staff confirm deposits and pay withdrawals by hand. Payments already started still finish with their provider.
  'payments.active_provider': {
    schema: z.enum(['livepay', 'obpay', 'manual']),
    fallback: 'livepay',
    description: 'The mobile money provider members pay through and payouts are sent with: LivePay, ObPay, or manual only (no provider: members send money directly and staff confirm it).',
  },
  'livepay.charge_payer': {
    schema: z.enum(['platform', 'member']),
    fallback: 'platform',
    description: "Who pays LivePay's charge on activation fees and deposits: the platform (LivePay keeps it out of the fee) or the member (added to the member's prompt). Match it to the setting in the LivePay dashboard.",
  },
  // LivePay needs the mobile-money network for every currency except UGX (owner, 2026-11-11: Ghana). Per currency, the
  // networks members can pick for a payment prompt, with the code sent to LivePay; a payout takes the network whose
  // prefixes (the digits after the country code) match the registered number. TODO(owner): confirm LivePay's codes.
  'livepay.networks': {
    schema: z.record(
      z.string().regex(/^[A-Z]{3}$/),
      z.array(z.strictObject({
        code: z.string().trim().regex(/^[A-Z0-9_-]{2,20}$/),
        label: z.string().trim().min(2).max(40),
        prefixes: z.array(z.string().regex(/^\d{1,4}$/)).max(30),
      })).min(1).max(8),
    ),
    fallback: {
      GHS: [
        { code: 'MTN', label: 'MTN MoMo', prefixes: ['24', '25', '53', '54', '55', '59'] },
        { code: 'TELECEL', label: 'Telecel Cash', prefixes: ['20', '50'] },
        { code: 'AIRTELTIGO', label: 'AirtelTigo Money', prefixes: ['26', '27', '56', '57'] },
      ],
    },
    description: "Mobile-money networks LivePay needs for each currency except UGX: the code sent to LivePay, the name members see, and the number prefixes (digits after the country code) used to pick the network for payouts. TODO(owner): confirm LivePay's codes.",
  },
  // The shop (owner, 2026-12-18): 10% commission, sellers paid 7 days after a sale. Each order keeps the terms it was
  // bought under.
  'shop.terms': {
    schema: z.strictObject({ commissionBp: z.int().min(0).max(5_000), holdDays: z.int().min(1).max(60) }),
    fallback: { commissionBp: 1_000, holdDays: 7 },
    description: "The shop: the platform's commission on each sale, and how many days a sale is held before the seller can withdraw it. Applies to new sales.",
  },
  // The business named on every receipt PDF (owner, 2026-12-21: receipts for members and the Uganda Revenue
  // Authority). Printed as it is when a receipt is downloaded, so a correction here shows on every receipt.
  // TODO(owner): the registered company name, TIN and address.
  'receipts.issuer': {
    schema: z.strictObject({
      name: z.string().trim().min(2).max(100),
      tin: z.string().trim().max(30),
      address: z.string().trim().max(200),
      phone: z.string().trim().max(40),
      email: z.string().trim().max(100),
    }),
    fallback: { name: 'Pexerearn', tin: '', address: '', phone: '', email: 'info@pexerearn.com' },
    description: 'The business shown at the top of every receipt: registered name, TIN, address, phone and email. TODO(owner): fill in the real details.',
  },
  // A hidden copy (Bcc) of the site's emails (owner, 2026-12-23). Security emails (sign-in and reset codes, address
  // changes), sign-in alerts and announcements are never copied: a copy of a code would let the copy's reader into
  // the account, and announcements would send one copy per member.
  'email.copy_to': {
    schema: z.email().max(254).nullable(),
    fallback: null,
    description: 'Address that gets a hidden copy of every email the site sends, except security codes and announcements. Empty for none.',
  },
  'community.url': {
    schema: z.url({ protocol: /^https$/ }).nullable(),
    fallback: null,
    description: 'Optional community channel link shown on the dashboard. TODO(owner).',
  },
} as const;

export type SettingKey = keyof typeof SETTING_DEFS;
export type SettingValue<K extends SettingKey> = z.output<(typeof SETTING_DEFS)[K]['schema']>;
export const isSettingKey = (key: string): key is SettingKey => Object.hasOwn(SETTING_DEFS, key);

export async function getSetting<K extends SettingKey>(db: Db, key: K): Promise<SettingValue<K>> {
  const def = SETTING_DEFS[key];
  const row = await maybeOne<{ value: unknown }>(db, 'SELECT value FROM current_settings WHERE key = $1', [key]);
  if (!row) return def.fallback as SettingValue<K>;
  const parsed = def.schema.safeParse(row.value);
  return (parsed.success ? parsed.data : def.fallback) as SettingValue<K>;
}

export async function setSetting<K extends SettingKey>(
  db: Db, key: K, value: unknown, actorUserId: number | null, note: string | null,
): Promise<{ version: number; value: SettingValue<K> }> {
  // parse() reads a missing body as {}, which would refuse null for the settings that allow "none".
  const valid = (value === null && SETTING_DEFS[key].schema.safeParse(null).success ? null : parse(SETTING_DEFS[key].schema, value)) as SettingValue<K>;
  const row = await one<{ version: number }>(
    db,
    `INSERT INTO settings (key, value, version, note, created_by)
     SELECT $1, $2, coalesce(max(version), 0) + 1, $3, $4 FROM settings WHERE key = $1
     RETURNING version`,
    [key, JSON.stringify(valid), note, actorUserId],
  );
  return { version: row.version, value: valid };
}

export async function listSettings(db: Db) {
  const current = new Map(
    (await rows<{ key: string; value: unknown; version: number; created_at: Date }>(db, 'SELECT key, value, version, created_at FROM current_settings')).map(r => [r.key, r]),
  );
  return (Object.keys(SETTING_DEFS) as SettingKey[]).map(key => {
    const row = current.get(key);
    return {
      key,
      description: SETTING_DEFS[key].description,
      value: row ? row.value : SETTING_DEFS[key].fallback,
      version: row?.version ?? 0,
      isFallback: !row,
      updatedAt: row?.created_at ?? null,
    };
  });
}
