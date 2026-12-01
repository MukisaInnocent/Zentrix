import { randomUUID } from 'node:crypto';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { DeleteSuppressedDestinationCommand, NotFoundException, SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import type { AwsCredentialIdentity } from '@smithy/types';
import { createTransport, type Transporter } from 'nodemailer';
import type { Config } from '../config/env.js';
import type { Pool } from '../db/pool.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  // Our email_messages id. Resend returns it in delivery webhooks as the `message_id` tag.
  id?: string;
  // Where a reply goes (a contact-form message: the sender). The From address stays ours.
  replyTo?: string;
  // Announcements: lets the reader's mail program unsubscribe them with one click (RFC 8058).
  unsubscribeUrl?: string;
}

const unsubscribeHeaders = (message: MailMessage): Record<string, string> | undefined => message.unsubscribeUrl
  ? { 'List-Unsubscribe': `<${message.unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
  : undefined;

export interface Mailer {
  send(message: MailMessage): Promise<void>;
  // Takes an address off the provider's own block list (Amazon SES), after staff unblocked it here.
  unblock?(address: string): Promise<void>;
}

// What the API leaves in the outbox for the mailer function: an email, or an address to unblock.
export type OutboxItem = MailMessage | { unblock: string };

// Reserved top-level domains (RFC 2606, RFC 6761) used by fake seed and test accounts. Mail to them can never
// be delivered, and bounces hurt the sending domain's reputation, so real mailers skip them.
export function isReservedAddress(to: string): boolean {
  return /[.@](test|example|invalid|localhost)$/i.test(to.trim());
}

export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;
  constructor(url: string, private readonly from: string) {
    this.transport = createTransport(url);
  }
  async send(message: MailMessage): Promise<void> {
    if (isReservedAddress(message.to)) return;
    await this.transport.sendMail({ from: this.from, to: message.to, subject: message.subject, text: message.text, html: message.html, headers: unsubscribeHeaders(message), ...(message.replyTo ? { replyTo: message.replyTo } : {}) });
  }
}

// Resend email API (HTTPS, so it works on hosts that block SMTP ports). Without a verified domain, Resend
// sends only from onboarding@resend.dev and only to the address the Resend account was created with.
export class ResendMailer implements Mailer {
  constructor(private readonly apiKey: string, private readonly from: string) {}
  async send(message: MailMessage): Promise<void> {
    if (isReservedAddress(message.to)) return;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: this.from, to: [message.to], subject: message.subject, text: message.text,
        ...(message.html ? { html: message.html } : {}),
        ...(message.id ? { tags: [{ name: 'message_id', value: message.id }] } : {}),
        ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        ...(message.unsubscribeUrl ? { headers: unsubscribeHeaders(message) } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Resend rejected the email: HTTP ${res.status}`);
  }
}

// Amazon SES (owner, 2026-11-30: replaces Resend). Used by the mailer function outside the VPC. With roleArn the
// mailer sends through SES in another AWS account (during the account move: the old account's mailer sends with the
// new account's verified domain); credentials from that role are cached until shortly before they expire.
// Bounces and complaints are kept off the list by SES's account-level suppression list.
export class SesMailer implements Mailer {
  private readonly client: SESv2Client;
  constructor(private readonly from: string, opts: { region?: string; roleArn?: string; configurationSet?: string } = {}) {
    this.configurationSet = opts.configurationSet;
    this.client = new SESv2Client({
      ...(opts.region ? { region: opts.region } : {}),
      ...(opts.roleArn ? { credentials: assumedRole(opts.roleArn, opts.region) } : {}),
    });
  }
  private readonly configurationSet: string | undefined;
  async send(message: MailMessage): Promise<void> {
    if (isReservedAddress(message.to)) return;
    await this.client.send(new SendEmailCommand({
      FromEmailAddress: this.from,
      Destination: { ToAddresses: [message.to] },
      ...(message.replyTo ? { ReplyToAddresses: [message.replyTo] } : {}),
      ...(this.configurationSet ? { ConfigurationSetName: this.configurationSet } : {}),
      ...(message.id ? { EmailTags: [{ Name: 'message_id', Value: message.id.replace(/[^A-Za-z0-9_-]/g, '_') }] } : {}),
      Content: {
        Simple: {
          Subject: { Data: message.subject, Charset: 'UTF-8' },
          ...(message.unsubscribeUrl ? { Headers: Object.entries(unsubscribeHeaders(message)!).map(([Name, Value]) => ({ Name, Value })) } : {}),
          Body: {
            Text: { Data: message.text, Charset: 'UTF-8' },
            ...(message.html ? { Html: { Data: message.html, Charset: 'UTF-8' } } : {}),
          },
        },
      },
    }));
  }
  async unblock(address: string): Promise<void> {
    try {
      await this.client.send(new DeleteSuppressedDestinationCommand({ EmailAddress: address }));
    } catch (err) {
      if (!(err instanceof NotFoundException)) throw err; // not on the list: nothing to do
    }
  }
}

function assumedRole(roleArn: string, region?: string): () => Promise<AwsCredentialIdentity> {
  const sts = new STSClient(region ? { region } : {});
  let cached: AwsCredentialIdentity | null = null;
  return async () => {
    if (cached?.expiration && cached.expiration.getTime() - Date.now() > 5 * 60_000) return cached;
    const out = await sts.send(new AssumeRoleCommand({ RoleArn: roleArn, RoleSessionName: 'pexa-mailer', DurationSeconds: 3600 }));
    const c = out.Credentials;
    if (!c?.AccessKeyId || !c.SecretAccessKey) throw new Error('AssumeRole returned no credentials for the SES role.');
    cached = { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiration: c.Expiration };
    return cached;
  };
}

// AWS: the API function has no internet access, so it writes each message to S3 (through the VPC's free S3
// gateway endpoint); S3 notifies a queue, and the mailer function outside the VPC sends it with Resend and
// deletes the object (server/src/lambda/mailer.ts). Objects are encrypted at rest and expire after a day.
export class S3HandoffMailer implements Mailer {
  private readonly s3 = new S3Client({});
  constructor(private readonly bucket: string) {}
  async send(message: MailMessage): Promise<void> {
    if (!isReservedAddress(message.to)) await this.put(message);
  }
  async unblock(address: string): Promise<void> {
    await this.put({ unblock: address });
  }
  private async put(item: OutboxItem): Promise<void> {
    await this.s3.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: `outbox/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.json`,
      Body: JSON.stringify(item),
      ContentType: 'application/json',
    }));
  }
}

// Test mode only (decision D18): messages are stored for the admin "Dev outbox" page instead of sent.
export class OutboxMailer implements Mailer {
  constructor(private readonly pool: Pool) {}
  async send(message: MailMessage): Promise<void> {
    await this.pool.query(`INSERT INTO dev_outbox (channel, recipient, subject, body) VALUES ('email', $1, $2, $3)`, [
      message.to,
      message.subject,
      message.text,
    ]);
  }
}

export function createMailer(config: Config, pool: Pool): Mailer {
  if (config.mailS3Bucket) return new S3HandoffMailer(config.mailS3Bucket);
  if (config.resendApiKey) return new ResendMailer(config.resendApiKey, config.mailFrom);
  if (config.smtpUrl) return new SmtpMailer(config.smtpUrl, config.mailFrom);
  if (config.appMode === 'test') return new OutboxMailer(pool);
  throw new Error('SMTP_URL or RESEND_API_KEY is required outside test mode.');
}
