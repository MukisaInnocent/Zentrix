# Pexa AWS costs

Production runs in the owner's main AWS account **886963103011**, region **eu-west-1 (Ireland)**, since the move on
2026-11-30 (docs/MIGRATION.md). Prices are in US dollars, before tax, from the AWS Price List API (checked
2026-11-30) and the old account's real bill. Estimates are approximate; the budget alert (USD 60 a month) warns
before a surprise.

Rule: any resource with a fixed monthly cost is listed here and needs the owner's approval before `terraform apply`.

## Expected monthly cost (December 2026)

| Item | Per month | Note |
| --- | --- | --- |
| RDS PostgreSQL 17.11, db.t4g.micro, Multi-AZ (two zones) | about 25.60 | USD 0.035 an hour; fixed, however busy the site is |
| RDS storage, 20 GB gp3, Multi-AZ | about 5 | grows by itself up to 100 GB; backups free up to the database size (7 days) |
| NAT instance t4g.nano for LivePay, 8 GB disk | about 4.10 | LivePay accepts only whitelisted addresses |
| Fixed IP 63.33.87.40 (Elastic IP) | about 3.65 | the address LivePay whitelists |
| API Gateway and Lambda | about 2 to 5 | grows with traffic, mostly Aviator |
| CloudWatch logs and alarms (about 16 alarms, the first 10 free), Secrets Manager (2), S3, SQS, CloudFront | about 3 | CloudFront and SQS stay in the free tier |
| GuardDuty | 0 in December | 30-day free trial from 2026-11-30, then about 1 to 3 |
| CloudTrail | cents | the first trail is free; only its S3 storage is paid |
| **Total** | **about 44 to 48** | before tax |

The account has **USD 100 of AWS credits** (shown on the Projects page on 2026-11-30). They pay the bill until they
run out, so December and most of January should cost close to nothing. New credits can no longer be earned (advanced
features were activated), but the ones already earned stay until they expire.

The old account (931115508621) keeps only the final database snapshot, the Terraform state bucket, the CloudTrail
bucket and the IAM Identity Center keys: about USD 2 to 3 a month until it is closed (owner's decision).

## Before the move (old account, Aurora)

Cost Explorer, 14 to 29 November 2026: about **USD 82 a month**, 86% Aurora Serverless v2 (about USD 68). Aurora is
billed for every hour it is awake, and the Aviator page reading the game state every 0.4 seconds kept it awake all
day (0.6 to 0.9 ACU on average, peaks at the 4 ACU maximum every hour). A fixed-price RDS instance replaced it
(owner, 2026-11-30, decision C1 in docs/MIGRATION.md).

## Email

About 1,000 emails a month (owner, 2026-11-30). On Amazon SES that is about USD 0.10 a month (USD 0.10 per 1,000).
Until SES production access is granted (appeal in case 179600679700308), email goes through Resend, billed
separately by Resend.

## What could change the bill

- **The database outgrows db.t4g.micro** (1 GB memory, 2 burstable vCPUs). Five alarms (CPU, CPU credits, memory,
  connections, storage) email the owner first. The next size, db.t4g.small Multi-AZ, adds about USD 25 a month; the
  change takes a few minutes and Multi-AZ keeps the site up.
- **Much more Aviator traffic** adds API Gateway (USD 1.11 per million requests) and Lambda.
- **CPU credit surplus**: RDS burstable instances run "unlimited"; long busy stretches above the baseline are billed
  extra. The CPU-credit alarm warns before that matters.

## Ways to lower it

- **1-year reserved instance** for the database after about a month without alarms: about 30 to 40% off the
  database (USD 9 to 12 a month).
- **Close the old account** once the final snapshot is no longer wanted (USD 2 to 3 a month).
- **Single-AZ database** (about USD 15 less) was declined by the owner: with real money, a zone failure must not lose
  writes.

## Not used on purpose

NAT gateway (about USD 35 a month; the NAT instance does the same for LivePay), VPC interface endpoints (USD 8 or more
each), RDS Proxy, Route 53 hosted zone (DNS is at Cloudflare), Aurora.
