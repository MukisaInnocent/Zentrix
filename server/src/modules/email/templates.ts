import { z } from 'zod';
import type { Db } from '../../db/sql.js';
import { maybeOne, one } from '../../db/sql.js';
import { parse } from '../../http/validate.js';
import { badRequest } from '../../lib/errors.js';
import type { Services } from '../../services.js';
import { sendEmail, type EmailCategory, type SendOutcome } from './send.js';

// The wording of every automatic email (owner, 2026-10-29: admins edit it in the staff console). Each kind has
// built-in wording; an admin's version, stored in email_templates, replaces it. Fill-ins such as {username} are
// replaced when the email is sent. The body is plain text: a blank line starts a new paragraph, and a paragraph
// is left out when one of its fill-ins has no value (for example "Reason: {reason}" without a reason). Links,
// codes and the security notes stay in code, so an edit can never break a sign-in or a reset.

export interface TemplateContent {
  subject: string;
  heading: string;
  body: string;
  buttonLabel?: string;
}

interface TemplateDef {
  title: string;
  group: 'Sign-up and security' | 'Activation and referrals' | 'Payments' | 'Support' | 'Staff alerts';
  when: string;
  category: EmailCategory;
  /** Fill-in name -> what it holds, with a sample value for previews. */
  vars: Record<string, { about: string; sample: string }>;
  /** Fill-ins the wording must keep (a sign-in code email without the code is useless). */
  required?: string[];
  /** Whether the email has a button; its link is set by the site. */
  button: boolean;
  /** A fixed line under the button (security notes, a reset code), not editable; fill-ins are replaced. */
  note?: string;
  defaults: TemplateContent;
}

const USER = { username: { about: "The member's username", sample: 'jane' } };
const MONEY = { amount: { about: 'The amount with its currency', sample: 'UGX 19,000' }, reference: { about: 'The payment reference', sample: 'DP-7K2M9Q4X' } };
const REASON = { reason: { about: 'The reason staff gave (paragraph left out without one)', sample: 'The transaction ID was not found on our statement.' } };
const NEXT_STEPS = 'Here is what you can do now:\n- Invite people with your username as the referral code; see Referrals for your link.\n- Use Pay For Client or vouchers to help someone else activate.\n- See your balance and history on the dashboard.';

// The referral reward email, one per level so admins word each level on its own (owner, 2026-10-31). {amount} is
// the reward in the invited member's currency (a Kenyan's activation pays a Ugandan inviter "KES 300"); {credited}
// is what reached the inviter's balance in their own currency, only when it was converted.
function rewardTemplate(level: 1 | 2 | 3, who: string, sample: string): TemplateDef {
  return {
    title: `Referral reward earned: level ${level}`, group: 'Activation and referrals',
    when: `To the level ${level} inviter (${who}) when the invited member activates. Members can turn it off.`, category: 'referral',
    vars: {
      ...USER, member: { about: 'Username of the member who activated', sample: 'peter' }, country: { about: "The activated member's country", sample: 'Kenya' },
      amount: { about: "The reward in the activated member's currency", sample },
      credited: { about: 'What reached the balance in your currency, only when converted (paragraph left out otherwise)', sample: 'UGX 8,604' },
      level: { about: 'The referral level', sample: String(level) },
    },
    button: true,
    defaults: {
      subject: 'Pexerearn: you earned {amount}', heading: `You earned a level ${level} referral reward`,
      body: 'Hello @{username},\n\n@{member} ({country}) activated their account. Your level {level} referral reward is {amount}.\n\nIt was added to your balance as {credited}, converted into your currency at the latest exchange rate.',
      buttonLabel: 'See your referrals',
    },
  };
}

export const TEMPLATES = {
  sign_in_code: {
    title: 'Sign-in code', group: 'Sign-up and security', when: 'When a member with a second sign-in step signs in.', category: 'security',
    vars: { ...USER, code: { about: 'The 6-digit code', sample: '482913' } }, required: ['code'], button: false,
    defaults: { subject: 'Your Pexerearn sign-in code', heading: 'Your sign-in code', body: 'Your Pexerearn sign-in code is {code}.\n\nIt expires in 5 minutes and works once. If you did not just sign in, change your password now.' },
  },
  password_reset: {
    title: 'Password reset link and code', group: 'Sign-up and security', when: 'When someone asks to reset the password on the Forgot password page.', category: 'security',
    vars: { ...USER, code: { about: 'The 6-digit reset code (always shown under the button)', sample: '482913' } }, button: true,
    note: 'Or type this code on the Forgot password page: {code}. The code and the link work for 30 minutes. If you did not ask for this, ignore this email; your password stays the same.',
    defaults: { subject: 'Reset your Pexerearn password', heading: 'Reset your password', body: 'Someone asked to reset the password for this Pexerearn account. To choose a new password, use the button below.', buttonLabel: 'Choose a new password' },
  },
  password_changed: {
    title: 'Password changed', group: 'Sign-up and security', when: 'After a password is reset or changed.', category: 'security',
    vars: { ...USER }, button: true,
    defaults: { subject: 'Your Pexerearn password was changed', heading: 'Your password was changed', body: 'The password for your Pexerearn account was just changed and other devices were signed out.\n\nIf this was not you, reset your password now and contact support.', buttonLabel: 'Reset your password' },
  },
  email_changed: {
    title: 'Email address changed (old address)', group: 'Sign-up and security', when: 'To the old address, after a member changes their email.', category: 'security',
    vars: { ...USER, newEmail: { about: 'The new email address', sample: 'jane.new@example.com' } }, button: false,
    defaults: { subject: 'Your Pexerearn email address was changed', heading: 'Your email address was changed', body: 'The email address on your Pexerearn account (@{username}) was changed to {newEmail}. If this was not you, contact support now.' },
  },
  email_updated: {
    title: 'Email address changed (new address)', group: 'Sign-up and security', when: 'To the new address, after a member changes their email.', category: 'security',
    vars: { ...USER }, button: false,
    defaults: { subject: 'Your Pexerearn email address was updated', heading: 'Your email address was updated', body: 'This address is now the email for the Pexerearn account @{username}.' },
  },
  phone_changed: {
    title: 'Phone number changed', group: 'Sign-up and security', when: 'After a member or an admin changes the phone number.', category: 'security',
    vars: { ...USER }, button: false,
    defaults: { subject: 'Your Pexerearn phone number was changed', heading: 'Your phone number was changed', body: 'The phone number on your Pexerearn account (@{username}) was changed. Withdrawals are locked for 48 hours. If this was not you, contact support now.' },
  },
  payment_deposit_submitted: {
    title: 'Activation payment received', group: 'Activation and referrals', when: 'When a member submits their activation payment.', category: 'payment',
    vars: { ...USER, ...MONEY }, button: false,
    defaults: { subject: 'Pexerearn: Activation payment {reference} received', heading: 'We received your activation payment', body: 'Hello @{username},\n\nWe received your activation payment of {amount} (reference {reference}). Our team is checking it against our statement and will activate your account as soon as it is found.' },
  },
  payment_deposit_confirmed: {
    title: 'Welcome: account activated', group: 'Activation and referrals', when: 'When the activation payment is confirmed.', category: 'payment',
    vars: { ...USER, ...MONEY }, button: true,
    defaults: { subject: 'Pexerearn: Welcome! Your account is active', heading: 'Welcome to Pexerearn', body: `Hello @{username},\n\nYour activation payment of {amount} (reference {reference}) is confirmed and your account is now active.\n\n${NEXT_STEPS}`, buttonLabel: 'Open your dashboard' },
  },
  payment_deposit_rejected: {
    title: 'Activation payment not confirmed', group: 'Activation and referrals', when: 'When staff reject an activation payment.', category: 'payment',
    vars: { ...USER, ...MONEY, ...REASON }, button: true,
    defaults: { subject: 'Pexerearn: Activation payment {reference} not confirmed', heading: 'We could not confirm your payment', body: 'Hello @{username},\n\nWe could not confirm your activation payment {reference}.\n\nReason: {reason}\n\nOpen the Activate page to submit it again, or contact support if you think this is a mistake.', buttonLabel: 'Open the Activate page' },
  },
  payment_deposit_cancelled: {
    title: 'Activation payment cancelled', group: 'Activation and referrals', when: 'When a member cancels their activation payment claim.', category: 'payment',
    vars: { ...USER, ...MONEY }, button: true,
    defaults: { subject: 'Pexerearn: Activation payment {reference} cancelled', heading: 'Activation payment cancelled', body: 'Hello @{username},\n\nYou cancelled your activation payment claim {reference} ({amount}). Your account is not active yet.\n\nWhen you are ready, open the Activate page to submit your payment again.', buttonLabel: 'Open the Activate page' },
  },
  activated_by: {
    title: 'Welcome: activated by someone else', group: 'Activation and referrals', when: 'When another member activates this account with a voucher or Pay For Client.', category: 'account',
    vars: { ...USER, how: { about: 'How it was activated', sample: 'a payment from @john' } }, button: true,
    defaults: { subject: 'Pexerearn: Welcome! Your account is active', heading: 'Welcome to Pexerearn', body: `Hello @{username},\n\nYour account was activated with {how}. You can now use every part of Pexerearn.\n\n${NEXT_STEPS}`, buttonLabel: 'Open your dashboard' },
  },
  referral_reward_level_one: rewardTemplate(1, 'invited directly', 'KES 300.00'),
  referral_reward_level_two: rewardTemplate(2, 'invited by someone you invited', 'KES 150.00'),
  referral_reward_level_three: rewardTemplate(3, 'two steps below you', 'KES 50.00'),
  // Owner, 2026-11-08: so the reward emails and the balance always agree.
  referral_reward_reversed: {
    title: 'Referral reward taken back', group: 'Activation and referrals',
    when: 'To a member whose referral reward was taken back because an admin reversed an activation made by mistake.', category: 'account',
    vars: {
      ...USER, member: { about: 'Username of the member the reward was for', sample: 'peter' },
      amount: { about: 'The reward taken back, in your currency', sample: 'UGX 10,000' },
      level: { about: 'The referral level', sample: '1' },
      debt: { about: 'The part you had already used, now owed (paragraph left out when nothing is owed)', sample: 'UGX 4,000' },
    },
    button: true,
    defaults: {
      subject: 'Pexerearn: a referral reward of {amount} was taken back',
      heading: 'A referral reward was taken back',
      body: 'Hello @{username},\n\nThe activation of @{member} was made by mistake and has been reversed, so your level {level} referral reward of {amount} for @{member} was taken back from your balance. If @{member} activates again, you receive the reward again.\n\nYou had already used {debt} of it, so your balance shows that amount below zero until your next referral earnings repay it.',
      buttonLabel: 'See your referrals',
    },
  },
  referral_reward_moved: {
    title: 'Referral reward moved', group: 'Activation and referrals',
    when: "To a member whose referral reward was taken back because an admin changed someone's inviter.", category: 'account',
    vars: {
      ...USER, member: { about: 'Username of the member the reward was for', sample: 'peter' },
      amount: { about: 'The reward taken back, in your currency', sample: 'UGX 10,000' },
      level: { about: 'The referral level', sample: '1' },
      debt: { about: 'The part you had already used, now owed (paragraph left out when nothing is owed)', sample: 'UGX 4,000' },
    },
    button: true,
    defaults: {
      subject: 'Pexerearn: a referral reward of {amount} was moved',
      heading: 'A referral reward was moved',
      body: 'Hello @{username},\n\nAn admin changed who invited @{member}, so your level {level} referral reward of {amount} for @{member} now goes to their new invite line. It was taken back from your balance.\n\nYou had already used {debt} of it, so your balance shows that amount below zero until your next referral earnings repay it.',
      buttonLabel: 'See your referrals',
    },
  },
  payment_wallet_deposit_confirmed: {
    title: 'Deposit credited', group: 'Payments', when: 'When staff confirm a deposit.', category: 'payment',
    vars: { ...USER, ...MONEY }, button: true,
    defaults: { subject: 'Pexerearn: Deposit {reference} credited', heading: 'Deposit credited', body: 'Hello @{username},\n\n{amount} has been credited to your balance (deposit {reference}).', buttonLabel: 'Open your dashboard' },
  },
  payment_wallet_deposit_rejected: {
    title: 'Deposit not credited', group: 'Payments', when: 'When staff reject a deposit.', category: 'payment',
    vars: { ...USER, ...MONEY, ...REASON }, button: false,
    defaults: { subject: 'Pexerearn: Deposit {reference} not credited', heading: 'We could not credit your deposit', body: 'Hello @{username},\n\nWe could not credit your deposit {reference}.\n\nReason: {reason}\n\nContact support if you think this is a mistake.' },
  },
  payment_wallet_deposit_cancelled: {
    title: 'Deposit cancelled', group: 'Payments', when: 'When a member cancels a deposit claim.', category: 'payment',
    vars: { ...USER, ...MONEY }, button: false,
    defaults: { subject: 'Pexerearn: Deposit {reference} cancelled', heading: 'Deposit cancelled', body: 'Hello @{username},\n\nYou cancelled your deposit claim {reference} ({amount}). Nothing was credited.' },
  },
  payment_withdrawal_requested: {
    title: 'Withdrawal requested', group: 'Payments', when: 'When a member asks for a withdrawal.', category: 'payment',
    vars: { ...USER, ...MONEY }, button: false,
    defaults: { subject: 'Pexerearn: Withdrawal {reference} requested', heading: 'Withdrawal requested', body: 'Hello @{username},\n\nYour withdrawal of {amount} (reference {reference}) is waiting for approval. The amount and fee are on hold until it is paid.' },
  },
  payment_withdrawal_approved: {
    title: 'Withdrawal approved', group: 'Payments', when: 'When staff approve a withdrawal.', category: 'payment',
    vars: { ...USER, ...MONEY }, button: false,
    defaults: { subject: 'Pexerearn: Withdrawal {reference} approved', heading: 'Withdrawal approved', body: 'Hello @{username},\n\nYour withdrawal of {amount} (reference {reference}) is approved and will be sent to your verified phone soon.' },
  },
  payment_withdrawal_paid: {
    title: 'Withdrawal paid', group: 'Payments', when: 'When staff record the payout.', category: 'payment',
    vars: { ...USER, ...MONEY, payout: { about: 'The payout transaction ID (paragraph left out without one)', sample: 'MP2610290815' } }, button: true,
    defaults: { subject: 'Pexerearn: Withdrawal {reference} paid', heading: 'Withdrawal paid', body: 'Hello @{username},\n\n{amount} has been sent to your verified phone (withdrawal {reference}).\n\nPayout transaction: {payout}\n\nIf it has not arrived, open the Withdraw page and use Report a problem, or contact support.', buttonLabel: 'Open the Withdraw page' },
  },
  // Owner, 2026-12-21: a receipt for every activation fee, digital product purchase and paid withdrawal.
  payment_receipt: {
    title: 'Receipt', group: 'Payments', when: 'After an activation fee is confirmed, a digital product is bought or a withdrawal is paid.', category: 'payment',
    vars: {
      ...USER,
      receipt: { about: 'The receipt number', sample: 'RC-2026-0000123' },
      what: { about: 'What the receipt is for', sample: 'Account activation fee' },
      amount: { about: 'The receipt total with its currency', sample: 'UGX 19,000' },
      date: { about: 'The payment date', sample: '21 Dec 2026' },
    },
    button: true,
    defaults: {
      subject: 'Pexerearn: your receipt {receipt}',
      heading: 'Your receipt',
      body: 'Hello @{username},\n\nThank you. Here is your receipt {receipt} for {what}: {amount} on {date}.\n\nYou can download it as a PDF at any time from the Receipts page in your account.',
      buttonLabel: 'Download your receipt',
    },
  },
  payment_withdrawal_failed: {
    title: 'Withdrawal failed', group: 'Payments', when: 'When a payout fails.', category: 'payment',
    vars: { ...USER, ...MONEY, ...REASON }, button: false,
    defaults: { subject: 'Pexerearn: Withdrawal {reference} failed', heading: 'Withdrawal failed', body: 'Hello @{username},\n\nWe could not send your withdrawal {reference}. The full amount and fee are back in your balance.\n\nReason: {reason}' },
  },
  payment_withdrawal_cancelled: {
    title: 'Withdrawal cancelled', group: 'Payments', when: 'When a withdrawal is cancelled by the member or staff.', category: 'payment',
    vars: { ...USER, ...MONEY, ...REASON }, button: false,
    defaults: { subject: 'Pexerearn: Withdrawal {reference} cancelled', heading: 'Withdrawal cancelled', body: 'Hello @{username},\n\nYour withdrawal {reference} was cancelled. The full amount and fee are back in your balance.\n\nReason: {reason}' },
  },
  support_message: {
    title: 'Contact form message', group: 'Support', when: 'To the support address in Settings, when someone sends the Contact page form. Reply to it to answer them.', category: 'account',
    vars: {
      from: { about: 'Who sent it: the username, or "a visitor"', sample: '@jane' },
      email: { about: 'Their email address (replies go there)', sample: 'jane@gmail.com' },
      subject: { about: 'The subject they wrote', sample: 'Question about withdrawal' },
      message: { about: 'Their message', sample: 'My withdrawal has been waiting since this morning.' },
    },
    required: ['message', 'email'], button: false,
    defaults: { subject: 'Contact form: {subject}', heading: 'New message from the Contact page', body: 'From {from} ({email}).\n\nSubject: {subject}\n\n{message}\n\nReply to this email to answer them.' },
  },
  issue_reply: {
    title: 'Reply to a payment report', group: 'Support', when: 'When staff answer a payment report.', category: 'payment',
    vars: { ...USER, reply: { about: "The staff member's reply", sample: 'We found your payment and confirmed it. Thank you for your patience.' } }, required: ['reply'], button: false,
    defaults: { subject: 'Pexerearn: reply to your payment report', heading: 'Reply to your payment report', body: 'Hello @{username},\n\nOur payments team replied to your report:\n\n{reply}\n\nTo answer, use Report a problem again or contact support.' },
  },
  staff_new_deposit: {
    title: 'New payment to check', group: 'Staff alerts', when: 'To finance staff and admins when a member submits an activation payment or deposit (not when test auto-approve handles it).', category: 'payment',
    vars: { staff: { about: "The staff member's username", sample: 'finance_jo' }, member: { about: "The member's username", sample: 'jane' }, country: { about: "The member's country", sample: 'Uganda' }, amount: { about: 'The amount with its currency', sample: 'UGX 19,000' }, reference: { about: 'The payment reference', sample: 'DP-7K2M9Q4X' }, purpose: { about: 'Activation payment or deposit', sample: 'activation payment' } }, button: true,
    defaults: { subject: 'Pexerearn staff: new {purpose} {reference} to check', heading: 'A payment is waiting for review', body: 'Hello @{staff},\n\n@{member} ({country}) submitted a {purpose} of {amount} (reference {reference}). Check it against the channel statement, then confirm or reject it.', buttonLabel: 'Open the payment' },
  },
  staff_new_withdrawal: {
    title: 'New withdrawal to approve', group: 'Staff alerts', when: 'To finance staff and admins when a member asks for a withdrawal (not when test auto-approve pays it).', category: 'payment',
    vars: { staff: { about: "The staff member's username", sample: 'finance_jo' }, member: { about: "The member's username", sample: 'jane' }, country: { about: "The member's country", sample: 'Uganda' }, amount: { about: 'The amount with its currency', sample: 'UGX 19,000' }, reference: { about: 'The payment reference', sample: 'DP-7K2M9Q4X' } }, button: true,
    defaults: { subject: 'Pexerearn staff: withdrawal {reference} to approve', heading: 'A withdrawal is waiting', body: 'Hello @{staff},\n\n@{member} ({country}) asked to withdraw {amount} (reference {reference}). Review it, then approve, send and record the payout.', buttonLabel: 'Open the withdrawal' },
  },
} satisfies Record<string, TemplateDef>;

export type TemplateKind = keyof typeof TEMPLATES;
export const isTemplateKind = (kind: string): kind is TemplateKind => Object.hasOwn(TEMPLATES, kind);
const def = (kind: TemplateKind): TemplateDef => TEMPLATES[kind];

const FILL_IN = /\{([A-Za-z]+)\}/g;
const fillIns = (text: string) => [...text.matchAll(FILL_IN)].map(m => m[1]!);

export const ContentSchema = z.strictObject({
  subject: z.string().trim().min(3).max(150),
  heading: z.string().trim().min(1).max(150),
  body: z.string().trim().min(1).max(5000),
  buttonLabel: z.string().trim().min(1).max(40).optional(),
});

// Checks an admin's wording against the kind: only its fill-ins, the required ones kept, a button label when
// the email has a button.
export function validateContent(kind: TemplateKind, raw: unknown): TemplateContent {
  const content = parse(ContentSchema, raw);
  const d = def(kind);
  const errors: Record<string, string[]> = {};
  for (const field of ['subject', 'heading', 'body'] as const) {
    const unknown = fillIns(content[field]).filter(n => !Object.hasOwn(d.vars, n));
    if (unknown.length) errors[field] = [`Unknown fill-in ${unknown.map(n => `{${n}}`).join(', ')}. This email can use ${Object.keys(d.vars).map(n => `{${n}}`).join(', ') || 'none'}.`];
  }
  const all = fillIns(`${content.subject} ${content.heading} ${content.body}`);
  const missing = (d.required ?? []).filter(n => !all.includes(n));
  if (missing.length) errors.body = [...(errors.body ?? []), `Keep ${missing.map(n => `{${n}}`).join(', ')}: this email is useless without it.`];
  if (d.button && !content.buttonLabel) errors.buttonLabel = ['This email has a button. Give it a label.'];
  if (Object.keys(errors).length) throw badRequest('validation_failed', 'Check the email wording.', errors);
  return d.button ? content : { subject: content.subject, heading: content.heading, body: content.body };
}

export async function currentContent(db: Db, kind: TemplateKind): Promise<{ content: TemplateContent; version: number; custom: boolean }> {
  const row = await maybeOne<{ content: TemplateContent | null; version: number }>(db, 'SELECT content, version FROM current_email_templates WHERE kind = $1', [kind]);
  return row?.content ? { content: row.content, version: row.version, custom: true } : { content: def(kind).defaults, version: row?.version ?? 0, custom: false };
}

// Saves a new version (null goes back to the built-in wording).
export async function saveContent(db: Db, kind: TemplateKind, content: TemplateContent | null, actorUserId: number, note: string): Promise<number> {
  const row = await one<{ version: number }>(
    db,
    `INSERT INTO email_templates (kind, version, content, note, created_by)
     SELECT $1, coalesce(max(version), 0) + 1, $2, $3, $4 FROM email_templates WHERE kind = $1 RETURNING version`,
    [kind, content === null ? null : JSON.stringify(content), note, actorUserId],
  );
  return row.version;
}

export interface FilledEmail {
  subject: string;
  heading: string;
  paragraphs: string[];
  buttonLabel?: string;
  note?: string;
}

// Puts the values into the wording. A paragraph with a fill-in that has no value is left out.
export function fill(kind: TemplateKind, content: TemplateContent, values: Record<string, string | null | undefined>): FilledEmail {
  const put = (text: string) => text.replace(FILL_IN, (_m, name: string) => values[name] ?? '');
  const paragraphs = content.body.split(/\n\s*\n/)
    .filter(p => fillIns(p).every(n => (values[n] ?? '').trim() !== ''))
    .map(p => put(p).trim())
    .filter(Boolean);
  const d = def(kind);
  return {
    subject: put(content.subject).replace(/\s+/g, ' ').trim().slice(0, 200),
    heading: put(content.heading),
    paragraphs,
    ...(d.button && content.buttonLabel ? { buttonLabel: put(content.buttonLabel) } : {}),
    ...(d.note ? { note: put(d.note) } : {}),
  };
}

export const sampleValues = (kind: TemplateKind) => Object.fromEntries(Object.entries(def(kind).vars).map(([n, v]) => [n, v.sample]));

export interface TemplatedEmail {
  kind: TemplateKind;
  to: string;
  userId?: number | null;
  ref?: string;
  values: Record<string, string | null | undefined>;
  /** Where the button goes; required for kinds with a button. */
  buttonUrl?: string;
  replyTo?: string;
}

// Sends an automatic email in the current wording. Never throws (sendEmail logs and records failures).
export async function sendTemplated(services: Services, email: TemplatedEmail): Promise<SendOutcome> {
  let filled: FilledEmail;
  try {
    filled = fill(email.kind, (await currentContent(services.pool, email.kind)).content, email.values);
  } catch (err) {
    services.logger.error({ err, kind: email.kind }, 'email template unreadable; using the built-in wording');
    filled = fill(email.kind, def(email.kind).defaults, email.values);
  }
  return sendEmail(services, {
    to: email.to, userId: email.userId ?? null, kind: email.kind, category: def(email.kind).category, ...(email.ref ? { ref: email.ref } : {}),
    ...(email.replyTo ? { replyTo: email.replyTo } : {}),
    subject: filled.subject, heading: filled.heading, paragraphs: filled.paragraphs,
    ...(filled.buttonLabel && email.buttonUrl ? { button: { label: filled.buttonLabel, url: email.buttonUrl } } : {}),
    ...(filled.note ? { note: filled.note } : {}),
  });
}

export function templateCatalogue() {
  return (Object.keys(TEMPLATES) as TemplateKind[]).map(kind => {
    const d = def(kind);
    return {
      kind, title: d.title, group: d.group, when: d.when, category: d.category, button: d.button, note: d.note ?? null,
      fillIns: Object.entries(d.vars).map(([name, v]) => ({ name, about: v.about, sample: v.sample })),
      required: d.required ?? [], defaults: d.defaults,
    };
  });
}
