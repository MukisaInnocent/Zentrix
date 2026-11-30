# Moving Pexerearn to a new AWS account

Status: **done on 2026-11-30.** Production runs in the owner's main account 886963103011; the old account's system is deleted (final snapshot kept). See CLAUDE.md for the record of the night.

## Goal

Move production (pexerearn.com, live mode, real money) from the current AWS account (the **old account**) to a new
AWS account (the **new account**) with:

- **No data lost**: every member, balance, ledger row, payment, withdrawal, Aviator round, email record, setting and
  audit entry arrives exactly as it was. We prove it by comparing a fingerprint of the database before and after
  (step 5.6). If anything differs, we do not switch.
- **Nothing changes for members**: same site address, same usernames, passwords, sessions-by-sign-in, balances,
  referral links, staff 2FA codes. Same LivePay account, same LivePay whitelisted IP, same webhook addresses, same
  Resend sender.
- **No double money movement**: at no moment do the old and the new stack both run payouts, LivePay prompts or jobs.
- A short planned maintenance window (target under 60 minutes, at night East Africa Time), announced in advance.
- A way back at every step until members use the new stack.

## Cost reduction in the new account (owner, 2026-11-30: "seriously reduce the costs")

**Real bill, old account, 14 to 29 November 2026** (Cost Explorer, before tax): USD 43.60 in 16 days, about
**USD 82 a month**, and rising (the database alone went from USD 2.07 a day on 23 November to USD 2.94 on 27 and 28
November, about USD 88 a month).

| Service | 16 days | Per month | What it is |
|---|---|---|---|
| Aurora Serverless v2 compute | 36.25 | about 68 | 259 ACU-hours: about 0.67 ACU on average, **awake almost all the time** |
| Aurora I/O, storage, backups | 1.13 | about 2 | |
| Public IPv4 (LivePay's Elastic IP) | 1.86 | 3.60 | needed |
| NAT instance t4g.nano | 1.70 | 3.20 | needed |
| KMS: 2 customer-managed keys (IAM Identity Center, eu-west-1 and a us-west-2 replica) | 1.02 | 2.00 | created with the sign-in setup on 2026-10-26 |
| Secrets Manager | 0.41 | 0.80 | |
| EBS, S3, API Gateway, CloudWatch, GuardDuty, CloudFront, Lambda | 1.20 | about 2.30 | API Gateway only USD 0.57 a month |

**Why the database never sleeps.** Aurora is billed for every hour it is awake. The Aviator page asks
`/api/aviator/game/state` every 0.4 seconds per open screen, and each request reads the session, the rate limits and
the round from Postgres; with members on the site day and night it never reaches 5 idle minutes. So the
"pause when idle" saving no longer works, and a database billed per hour awake is the wrong kind for this traffic.

RDS PostgreSQL prices, eu-west-1, on demand (AWS Price List API, 2026-11-30); storage gp3 20 GB about USD 2.50 a
month per copy:

| Instance | Single-AZ | Multi-AZ (standby copy in a second zone) |
|---|---|---|
| db.t4g.micro (2 vCPU, 1 GB) | USD 0.017 an hour, about 12.40 a month | USD 0.035, about 25.60 |
| db.t4g.small (2 vCPU, 2 GB) | USD 0.035, about 25.60 | USD 0.069, about 50.40 |

Proposed changes, each needing the owner's yes:

| # | Change | Saves a month | Trade-off |
|---|---|---|---|
| C1 | **Aurora Serverless v2 to RDS PostgreSQL 17 (db.t4g.micro, 20 GB gp3)**, 7-day backups with point-in-time restore, deletion protection | about USD 55 (single-AZ) or 40 (Multi-AZ) | Single-AZ: if its zone fails we restore from backup and up to about 5 minutes of writes could be lost; Multi-AZ avoids that. 1 GB of memory: today's load (0.67 ACU, about 1.3 GB) fits, but the rehearsal must load-test it; db.t4g.small if not. The data moves by dump and restore instead of a snapshot (below) |
| C2 | **1-year reserved instance** (no upfront) for that database after a month running fine | about 30 to 40% of the database | 1-year commitment |
| C3 | No customer-managed KMS key for IAM Identity Center in the new account (the AWS-owned key is free) | USD 2 | None |
| C4 | **New-account credits**: check the Free Tier credit amount in the new account's Billing console | possibly the first months | Choose the normal (paid) plan; the "free plan" stops services when credits run out |
| C5 | The countdown stack (`envs/launch`) is not rebuilt; the www redirect moves into the main CloudFront function | cents, one stack less | None |
| C6 | Aviator polls less (browser draws 1.1^t from the round's start, asks every 1.5 to 2 s) | under USD 1 today | **Not needed for cost** once C1 is in (the database price is fixed); only if load grows or the micro instance struggles |

Kept, already the cheapest that works: the t4g.nano NAT instance and the one Elastic IP (LivePay's whitelist, about
USD 7.40 a month with its disk), CloudFront, S3, SQS, Lambda on ARM, the free CloudTrail trail, GuardDuty (about
USD 0.15 a month here) and 14-day logs (cents).

**Expected in the new account:**

| | Single-AZ micro | Multi-AZ micro |
|---|---|---|
| Database (instance, storage, backups) | about 15 | about 30.50 |
| NAT instance, its disk, Elastic IP | about 7.40 | about 7.40 |
| Secrets, API Gateway, S3, logs, GuardDuty, the rest | about 3 | about 3 |
| **Total a month, before tax** | **about USD 25** (now about 82) | **about USD 41** |
| With the 1-year reservation (C2) | about USD 21 | about USD 32 |

**Effect on the move if C1 is chosen.** An Aurora snapshot cannot be restored into plain RDS. The data moves with
`pg_dump` / `pg_restore` instead (the database is small, a few minutes), run from a temporary small EC2 instance in
each VPC during the freeze, the dump file passed through S3 encrypted. The fingerprint check (step 7) is the same and
just as strict: every table count, every ledger entry's checksum, every balance must match before the switch. The
rehearsal also proves the app runs unchanged on RDS (same PostgreSQL 17; the roles `pexa_owner` and `zentrix_app`
and their grants are recreated by the dump and checked).

**Owner, 2026-11-30: C1 with Multi-AZ (two zones).** Instance size (micro or small) is decided by the rehearsal's
load test below.

## Capacity for about 400 new accounts a day (owner, 2026-11-30)

About 12,000 new members a month. Sign-ups themselves are light (one every 3 to 4 minutes on average). What grows
with members is Aviator: every open Aviator screen makes about 2.5 API requests a second, and each request writes a
rate-limit row and reads the session and the round in Postgres. Found in the code, and true today in the old
account too:

| Limit | Today | Problem | Fix |
|---|---|---|---|
| API Gateway throttle for the whole site | 50 requests a second, burst 100 (`api_throttle_rate`) | About 20 Aviator screens open at once use all of it; then every member gets errors | Raise to about 500 / 1,000 (free; it is only a safety cap) |
| Per-address limit | 300 requests a minute per IP (`api-ip`) | Mobile networks put many members behind one IP; two Aviator screens on one carrier address already reach 300 | Leave the Aviator state read out of the per-address count, or raise it as was done for sign-in |
| New-account Lambda limit | A new AWS account can start with as few as 10 functions running at once | The site would refuse requests at peak | Ask AWS for 1,000 (Service Quotas) days before the move |
| Database work per Aviator screen | about 2.5 writes and reads a second | Grows with every player; decides micro or small | Aviator lighter (C6): the browser draws the climb itself and asks every 1.5 to 2 seconds; the state read does not write a rate-limit row |

Rehearsal load test: simulated sign-ups at 5 times the expected peak and 200 Aviator screens at once, on
db.t4g.micro Multi-AZ; if CPU or connections run short, db.t4g.small Multi-AZ (about USD 50 a month; changing
size later is a few minutes, and Multi-AZ keeps the site up during it).

## Decisions (owner, 2026-11-30)

- New account: the owner's personal AWS account, region eu-west-1. Old account: 931115508621.
- Database: RDS PostgreSQL 17.11, Multi-AZ, db.t4g.micro unless the rehearsal load test needs db.t4g.small.
- Email: Amazon SES; Resend is stopped. **Resend stays on until SES has delivered a real email**: if it stops
  first, messages fail, and their text expires from S3 after 1 day, so those emails are lost.
- Capacity fixes (built): API Gateway 500 a second, Aviator reads out of the per-address limit, lighter Aviator polling.
- LivePay IP: the new account gets its own fixed IP, whitelisted at LivePay **next to** 54.72.104.47 before the move
  (simplest; nothing changes on the day). Elastic IP transfer only as a fallback.
- www: served by the main site and redirected there (the countdown stack is not rebuilt).
- No staging: the rehearsal runs in the new account in standby, as below.

## What was built (branch `ops/account-migration`)

| Piece | Where | Tested |
|---|---|---|
| SES mailer (direct, or through the new account's sender role during the move) | `providers/mail.ts`, `lambda/mailer.ts`, `modules/pexa/ses.tf` | typecheck, lint, Terraform validate |
| Capacity: throttle 500/1000, Aviator reads out of the per-address limit, per-member memory limit, lighter polling | `app.ts`, `http/rate-limit.ts`, `aviator/routes.ts`, `web/js/pages/aviator.js`, `envs/production` | integration test |
| Maintenance switch off / api / full, banner on the pages, schedules disabled in full | `lib/maintenance.ts`, `app.ts`, `lambda/jobs.ts`, `lambda/paygate.ts`, Terraform | integration test |
| `fingerprint` and `check-keys` actions on the migrate function | `ops/fingerprint.ts`, `lambda/migrate.ts` | integration test |
| RDS Multi-AZ option (Aurora kept in place in the old account by `moved` blocks) | `modules/pexa/database.tf` | read-only plan on old production: 0 add, 8 change, 0 destroy |
| www redirect in the main CloudFront function and certificate | `clean-urls.js`, `cdn.tf`, `domain.tf` | unit test |
| New-account stacks, standby by default; every stack refuses the wrong account | `infra/terraform/new-account/*`, `allowed_account_ids` | Terraform validate |

Still to write before the rehearsal: `infra/scripts/db-move.ps1` (the dump and restore below) and the S3 copy step.

## What moves, and how

| Part | How it moves |
|---|---|
| Database (all money data) | `pg_dump -Fc` from a temporary EC2 instance in the old account's egress subnet (it reaches Aurora; the database security group lets it in for the window only), the file encrypted in S3, copied to the new account, `pg_restore` from a temporary instance there. Before the restore: `CREATE ROLE zentrix_app NOLOGIN; GRANT zentrix_app TO pexa_owner;`. Then `migrate` (must report nothing pending), `check-keys`, `fingerprint`. Both instances are terminated after. |
| App secret (CSRF_SECRET, **DATA_ENCRYPTION_KEY**, LivePay keys, RESEND_WEBHOOK_SECRET) | Copied value for value by the owner (`get-secret-value` in the old account, `put-secret-value` in the new), never through chat. `check-keys` proves it. |
| Database secret | A new password in the new account (Terraform). |
| Outbox bucket: `paygate/`, `fx/`, `stats/visits/` | `aws s3 sync` after the full freeze. |
| Pages | Uploaded from git. |
| LivePay | Same keys and webhook URL; the new fixed IP whitelisted in advance. |
| Domain | CloudFront "move alternate domain name" (TXT `_pexerearn.com` and `_www.pexerearn.com` in Cloudflare, then `associate-alias`); api.pexerearn.com deleted in the old account and created in the new. |
| SES | Domain identity made in the console now (production access takes about a day); imported into Terraform later with `terraform import 'module.pexa.aws_sesv2_email_identity.domain[0]' pexerearn.com`. |
| GitHub deploys | `AWS_DEPLOY_ROLE_ARN` changed to the new account's role at the switch. |
| CloudWatch logs, CloudTrail | Stay in the old account. |

## Order of work

### A. Email first (no effect on members)

1. Owner, new account: root MFA; SES domain identity `pexerearn.com` (Easy DKIM, RSA 2048) and its 3 CNAMEs in
   Cloudflare (DNS only); **Request production access**; Lambda concurrent executions quota 1,000; CLI profile
   `Pexerearn-New`.
2. When SES shows the domain verified and production access granted: the state bucket and `new-account/global`,
   then a first `new-account/production` apply **in standby** (it creates the SES sender role).
3. Old account: deploy this branch with `mail_provider = "ses"` and `ses_role_arn` set to the new sender role. Send
   a test email (Forgot password on your own account). Only then stop Resend.

### B. Capacity fixes to the old account (owner approves the plan first)

The read-only plan is already checked: 0 add, 8 change, 0 destroy (functions, API limit, CloudFront function).

### C. Rehearsal in the new account (standby)

Dump and restore a copy taken while the site runs. Because it is not frozen, its fingerprint will differ from the
live database; the rehearsal compares the restored copy with a fingerprint taken from the same dump in a scratch
database. Checks: `migrate` reports nothing pending, `check-keys` opens every secret, the fingerprints match, and a
load test (5 times the expected sign-ups and 200 Aviator screens at once) on db.t4g.micro. Time every step. Then
drop the rehearsal data.

### D. Move day (maintenance window, target under 60 minutes, announced 2 to 3 days before)

1. T-30 min: connection stable, both profiles signed in, branch committed, the new stack in standby and checked.
2. Old account: `maintenance_mode = "api"`. Check the banner and the 503 answers.
3. Drain: no row in `provider_requests` with status queued, sent or pending; the mail queue empty.
4. Old account: `maintenance_mode = "full"`. Check every schedule shows DISABLED.
5. `fingerprint` on the old database. Save it.
6. Dump, copy, restore (db-move.ps1). `migrate`, `check-keys`, `fingerprint` on the new database.
   **The two fingerprints must be identical, or we stop.**
7. Copy the outbox prefixes.
8. Domain: certificates already issued; move the CloudFront names; api.pexerearn.com; Cloudflare records.
9. New account: `maintenance_mode = "off"`. Check: admin and member sign-in, the balance check passes, a small
   LivePay payment from the owner's number, an email arrives.
10. GitHub role ARN. An announcement that maintenance is over.

## Way back

- **Before step 8**: set the old account to `maintenance_mode = "off"`; it is exactly as before (nothing was deleted).
- **After step 8, before step 9**: move the domain names back, then the same.
- **After step 9**: the new database is the only true copy; that is why step 6 must match exactly.

## After the move

- The old account stays frozen (`full`), not deleted, for at least 30 days; its database is kept with deletion
  protection and a final snapshot. Then, only with the owner's written OK, destroy and close it.
- Watch for 7 days: balance check, alarms, LivePay, SES bounces and complaints, costs.
- Update CLAUDE.md, DEPLOYMENT.md, LIVEPAY.md, DOMAIN.md and COSTS.md.

## Still open

1. The maintenance window's date and time (proposal: a weeknight, 01:00 to 02:00 EAT).
2. The new account's 12-digit ID (for the Terraform files).
