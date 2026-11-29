# Moving Pexerearn to a new AWS account

Status: **plan, waiting for the owner's approval** (2026-11-30). Nothing has been changed in either account.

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

## What exists in the old account today

| Part | Where | How it moves |
|---|---|---|
| Aurora PostgreSQL (all money data) | `pexa-production`, encrypted with the AWS-managed RDS key | Snapshot, re-encrypted with our own KMS key, shared, restored in the new account |
| App secret `pexa-production/app` (CSRF_SECRET, **DATA_ENCRYPTION_KEY**, LivePay keys, RESEND_API_KEY, RESEND_WEBHOOK_SECRET) | Secrets Manager | Copied value for value, by the owner, before the first full apply |
| Database secret | Secrets Manager | New one in the new account (Terraform sets the new password on the restored cluster) |
| Outbox bucket: `paygate/` (LivePay commands, watch markers, balance), `fx/`, `stats/visits/` | S3 | `aws s3 sync` after the freeze |
| Web bucket (pages) | S3 | Uploaded again from git (`web/`) |
| LivePay fixed IP 54.72.104.47 (whitelisted at LivePay) | Elastic IP | **Elastic IP transfer** between accounts (same region), or add the new IP to LivePay's whitelist in advance (fallback) |
| CloudFront (pexerearn.com), API Gateway (api.pexerearn.com), ACM certificates | eu-west-1 and us-east-1 | Built new; the domain name is moved at the switch |
| Countdown / www redirect stack (`envs/launch`) | CloudFront, S3 | Built new in the new account, or www added to the main stack |
| Global stack: GitHub OIDC and deploy roles, CloudTrail, GuardDuty, budget | IAM, etc. | Applied fresh in the new account |
| Terraform state `pexerearn-tfstate-48213` | S3 | New state bucket in the new account (fresh state; old state kept untouched) |
| Lambda package artifacts | S3 | Rebuilt from git |
| CloudWatch logs, CloudTrail history | Old account | Stay there (exported if the owner wants them kept after the old account closes) |

Outside AWS and unchanged: Cloudflare DNS, Resend (domain and DNS), LivePay account and keys, GitHub repository.

## Main risks and how the plan handles them

1. **Writes after the snapshot are lost.** The old stack is frozen (maintenance page, jobs and paygate off, mail
   drained) *before* the final snapshot, and stays frozen for good after the switch.
2. **DATA_ENCRYPTION_KEY not copied** would make every staff authenticator secret unreadable (staff locked out).
   It is copied first and checked by signing in as staff on the new stack before the switch.
3. **Two live stacks** could send the same payout or prompt twice. Only one stack ever has its schedules, paygate
   and LivePay switched on. The new stack is built with them off and switched on only after the old one is frozen
   and verified.
4. **LivePay payments in flight at the freeze.** New prompts and withdrawals stop when the maintenance page goes up;
   we wait until no LivePay request is open (no `processing` withdrawals, no open collection watch markers) before
   the final snapshot. Anything still open is carried over (watch markers copied, the new paygate re-reads status;
   money still moves only on a status read).
5. **LivePay IP whitelist.** Elastic IP transfer keeps 54.72.104.47. If the transfer cannot be done, we add the new
   account's IP to LivePay's whitelist days before (LivePay enforces it, tested 2026-10-30).
6. **AWS-managed RDS key snapshots cannot be shared.** We copy the snapshot with a customer-managed KMS key and share
   that key with the new account.
7. **Domain conflicts.** CloudFront refuses the same name on two distributions: we use CloudFront's "move alternate
   domain name" (a TXT record in Cloudflare, then `associate-alias`), a near-instant switch. API Gateway's
   api.pexerearn.com may need deleting in the old account before it is created in the new one (direct API clients
   only; the site and the LivePay and Resend webhooks use pexerearn.com).
8. **Terraform mistakes.** No `terraform apply` without the owner's approval; every plan is read before applying; the
   old account's state is never touched except to freeze. `deletion_protection` stays on in both accounts.
9. **Connection drops** (seen on 2026-11-11 and 2026-11-20). Large uploads go through S3; each step is restartable
   and has a check; the switch is done only when the owner's connection is stable.

## Work before the move day (no effect on members)

### 1. Small code changes (branch `ops/account-migration`, tested locally, deployed to the old account first)

- **Maintenance mode** (`maintenance_mode` Terraform variable, `MAINTENANCE_MODE` env): the API answers 503 with a
  clear message for everything except `/healthz`, `/readyz` and the LivePay and Resend webhooks (which only record and
  trigger status reads); the pages show a "Planned maintenance" banner. Schedules, the paygate watch and the
  announcement job are switched off by the same variable.
- **Standby mode** (`standby` variable) for the new stack: everything built, but every schedule, the S3-to-paygate
  trigger, the mailer queue trigger and LivePay sending off, so a restored database cannot do anything outward.
- **Restore from a snapshot**: optional `db_snapshot_identifier` and `db_kms_key_id` on the module's
  `aws_rds_cluster` (ignored after creation).
- **Elastic IP import**: let the module use an existing Elastic IP allocation (the transferred one) instead of
  creating a new one.
- **Data fingerprint** (`{"action":"fingerprint"}` on the migrate function, read-only): row counts for every table;
  for the ledger, the count, highest id, sum per currency and an md5 over all entries in id order; every account's
  cached balance; payments and withdrawals by status; the live stamp and go-live sign-offs; latest migration. Run on
  both sides; the two outputs must be byte-for-byte equal.
- Backend and state bucket names parameterised for the new account; docs updated.

### 2. New account, global stack

- Owner: create the new account, enable IAM Identity Center sign-in, add the AWS CLI profile (for example
  `Pexerearn-New`). Region eu-west-1. Ask AWS Support for nothing unless a limit blocks us.
- New Terraform state bucket (versioned, encrypted). Apply `infra/terraform/global` there (GitHub OIDC, deploy roles,
  CloudTrail, GuardDuty, budget). GitHub environment `production`: change `AWS_DEPLOY_ROLE_ARN` only at the switch.

### 3. Rehearsal (full dress rehearsal with a real snapshot, in standby)

1. Old account: take a manual snapshot, copy it with a new customer-managed KMS key, share snapshot and key with the
   new account.
2. New account: copy the app secret values in (owner runs it; values never pass through chat), apply production in
   **standby** with the snapshot, no custom domains (temporary CloudFront address), the Elastic IP not yet moved.
3. Run the fingerprint on the new database and on the old snapshot's source time; check the migrate function says no
   pending migrations; sign in to the staff console on the temporary address as an admin (proves DATA_ENCRYPTION_KEY
   and the live stamp); look at members, balances, ledger, balance check.
4. Time every step. Then destroy the rehearsal database (it holds a copy of real data) and keep the rest of the stack.

Go/no-go for the real day: the rehearsal fingerprint matched, admin sign-in worked, every step took less than planned.

### 4. Elastic IP and LivePay

- Check with AWS whether the Elastic IP can be transferred while associated (the NAT instance uses it); if it must be
  free, the transfer happens inside the maintenance window (LivePay is already stopped then).
- Fallback, done days before: add the new account's Elastic IP to LivePay's whitelist next to the old one.
- Ask LivePay nothing else: same keys, same webhook URL.

### 5. Announcement

- Staff console Announcements, 2 to 3 days before: date and time of the maintenance window (proposal: a weeknight,
  01:00 to 02:00 EAT), "your balance and account are safe", no action needed.

## The move day (maintenance window)

Every step has a check. If a check fails before step 9, we stop and roll back (see "Way back").

1. **T-30 min**: Cloudflare DNS TTL low (or confirm records are proxied); the owner's connection stable; both AWS
   profiles signed in; `git status` clean on the deploy commit.
2. **Freeze the old stack**: apply `maintenance_mode = true` in the old account. Check: the site shows the maintenance
   message, `/api/...` answers 503, schedules disabled in EventBridge.
3. **Drain**: wait until no LivePay request is open, the mail queue (SQS) is empty and the outbox prefix is empty.
   Note the last ledger transaction id.
4. **Final snapshot** of the old cluster; copy it with the KMS key; share it.
5. **Copy S3 data**: `paygate/`, `fx/`, `stats/visits/` from the old outbox bucket to the new one.
6. **Fingerprint the old database** (after the freeze, so nothing can change it any more). Save the output.
7. **Restore in the new account**: apply production in standby from the final snapshot. Fingerprint the new
   database. **Both fingerprints must be identical.** If not: stop, no switch.
8. **Elastic IP**: transfer 54.72.104.47 to the new account and attach it to the new NAT instance (wait about 10
   minutes for its first boot). Or rely on the whitelisted new IP.
9. **Switch the domain**: CloudFront alias move for pexerearn.com (and www), API Gateway domain for
   api.pexerearn.com, Cloudflare records to the new targets. Check: `https://pexerearn.com/readyz` answers from the
   new stack (new CloudFront id in the response headers).
10. **Open the new stack**: apply with standby off and maintenance off in the new account. Check in order: admin sign
    in, a member sign in, balance check job passes, one small LivePay test (owner's own number), an email arrives,
    the LivePay balance file appears.
11. **GitHub**: point `AWS_DEPLOY_ROLE_ARN` at the new account's deploy role.
12. Announcement or note that maintenance is over (optional).

## After the move

- Old account stays **frozen, not deleted**, for at least 30 days: maintenance mode on, schedules off, database
  stopped or paused with deletion protection, final snapshot kept. No apply there except to keep it frozen.
- Watch the new account for 7 days: balance check, alarms, LivePay results, email delivery, costs (two accounts are
  billed during the overlap, a few dollars).
- Update CLAUDE.md, docs/DEPLOYMENT.md, docs/LIVEPAY.md, docs/DOMAIN.md, docs/COSTS.md with the new account details
  (no account secrets in git).
- After 30 days and only with the owner's written OK: export logs if wanted, destroy the old stacks, close the old
  account.

## Way back

- **Before step 9** (domain not moved): delete nothing; set `maintenance_mode = false` in the old account and the
  site is back exactly as it was. The new account stays in standby.
- **After step 9, before step 10** (no member has used the new stack): move the domain back and unfreeze the old stack.
- **After step 10**: the new database is the only true copy; going back would need the same procedure in reverse.
  That is why step 7's fingerprint must match before we get here.

## Questions for the owner

1. "The account remains the same": I read it as *member accounts and the site stay exactly the same* (same domain,
   logins, balances). Is that right, or did you mean something else (for example the same AWS sign-in email)?
2. Do you already have the new AWS account? Is it in an AWS Organization with the old one, and do we keep eu-west-1?
3. Will the old account stay open and usable during the move (it must, for the snapshot, the IP transfer and the
   freeze)? Is there a deadline (for example billing or a suspension notice)?
4. Which maintenance window do you want (proposal: a weeknight 01:00 to 02:00 EAT)?
5. Keep the LivePay IP 54.72.104.47 through a transfer (preferred), or add a new IP to LivePay's whitelist?
6. The countdown stack (`envs/launch`, www.pexerearn.com redirect): move it as it is, or fold the www redirect into
   the main stack (C5)?
7. Cost changes C1 to C6 above: which ones? For C1, single-AZ (about USD 25 a month in all) or Multi-AZ (about USD 41, no loss if a zone fails)?
