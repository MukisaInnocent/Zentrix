variable "environment" {
  description = "Environment name: staging or production."
  type        = string
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be staging or production."
  }
}

variable "app_mode" {
  description = "Pexa APP_MODE. Live (owner, 2026-11-01, production) moves real money; the API refuses to start until the go-live checklist is signed on the live database."
  type        = string
  default     = "test"
  validation {
    condition     = contains(["test", "live"], var.app_mode)
    error_message = "app_mode must be test or live."
  }
}

variable "livepay_enabled" {
  description = "Collect activation fees and send payouts through LivePay (docs/PLAN.md D29). Needs live mode: LivePay has no sandbox. Off: test mode uses the simulator."
  type        = bool
  default     = false
}

variable "obpay_enabled" {
  description = "Owner, 2026-12-08: also connect ObPay (obpay.online, docs/OBPAY.md) through paygate. Staff then choose LivePay or ObPay in Settings without a deploy. Live mode only: ObPay has no sandbox. Needs OBPAY_LIVE_SECRET_KEY and OBPAY_LIVE_WEBHOOK_SECRET in the app secret."
  type        = bool
  default     = false
}

variable "livepay_trial" {
  description = "Owner, 2026-10-30: let LivePay run with real keys while the site is in test mode, to try it on staging. LivePay payments then move REAL money."
  type        = bool
  default     = false
  validation {
    condition     = !(var.livepay_trial && var.app_mode == "live")
    error_message = "livepay_trial is for test-mode staging only; live mode loads LivePay's keys by itself."
  }
}

variable "livepay_fixed_ip" {
  description = "Keep a fixed Elastic IP for LivePay's whitelist (about USD 3.60 a month), even while the NAT gateway is off (egress.tf)."
  type        = bool
  default     = false
}

variable "livepay_nat" {
  description = "Run the NAT gateway that gives the paygate function the fixed IP (about USD 35 a month, billed by the hour). Needs livepay_enabled."
  type        = bool
  default     = false
  validation {
    condition     = !var.livepay_nat || var.livepay_enabled
    error_message = "livepay_nat is only useful with livepay_enabled = true."
  }
}

variable "livepay_nat_type" {
  description = "How livepay_nat gives paygate the fixed IP: \"gateway\" (managed NAT gateway, about USD 33 a month plus USD 0.048 per GB) or \"instance\" (one t4g.nano NAT instance, about USD 4 a month; EC2 recovers it on hardware failure and an alarm reboots it if it stops answering). Both use the same Elastic IP."
  type        = string
  default     = "gateway"
  validation {
    condition     = contains(["gateway", "instance"], var.livepay_nat_type)
    error_message = "livepay_nat_type must be gateway or instance."
  }
}

variable "payments_schedule" {
  description = "Backstop: when the payments job reads, from the database, the status of LivePay requests that got no answer (only while livepay_enabled). Each run wakes the database; paygate_watch does the minute-by-minute checks."
  type        = string
  default     = "cron(25 3 * * ? *)"
}

variable "paygate_watch_schedule" {
  description = "How often paygate reads the status of open LivePay requests without the database (only while livepay_enabled)."
  type        = string
  default     = "rate(1 minute)"
}

variable "test_auto_approve" {
  description = "Test mode only: activation payments and withdrawals pass by themselves. Ignored (always off) in live mode."
  type        = bool
  default     = true
}

variable "vpc_cidr" {
  description = "Address range of the private network for the database and the database-facing functions."
  type        = string
  default     = "10.20.0.0/16"
}

variable "site_www_redirect" {
  description = "Also serve www.<site_domain> and redirect it to the site domain with the query kept (owner, 2026-11-30: replaces the countdown stack)."
  type        = bool
  default     = false
}

variable "database_engine" {
  description = "aurora (Aurora Serverless v2, the old account) or rds (RDS PostgreSQL on a fixed-price instance; owner, 2026-11-30)."
  type        = string
  default     = "aurora"
  validation {
    condition     = contains(["aurora", "rds"], var.database_engine)
    error_message = "database_engine must be aurora or rds."
  }
}

variable "rds_engine_version" {
  description = "RDS PostgreSQL version; the same as Aurora's (17.11) so the dump restores without changes."
  type        = string
  default     = "17.11"
}

variable "rds_instance_class" {
  description = "RDS instance class. db.t4g.micro (1 GB) or db.t4g.small (2 GB), decided by the rehearsal load test."
  type        = string
  default     = "db.t4g.micro"
}

variable "rds_multi_az" {
  description = "Keep a standby copy in a second zone (owner, 2026-11-30: yes)."
  type        = bool
  default     = true
}

variable "rds_allocated_storage" {
  description = "RDS storage in GB (gp3; 20 is the minimum)."
  type        = number
  default     = 20
}

variable "rds_max_allocated_storage" {
  description = "RDS grows its storage by itself up to this many GB."
  type        = number
  default     = 100
}

variable "aurora_engine_version" {
  description = "Aurora PostgreSQL version. 17.11 supports scaling to 0 ACU in eu-west-1 (checked 2026-10-26)."
  type        = string
  default     = "17.11"
}

variable "aurora_min_acu" {
  description = "Minimum Aurora Serverless v2 capacity. 0 lets the database pause when idle."
  type        = number
  default     = 0
}

variable "aurora_max_acu" {
  description = "Maximum Aurora Serverless v2 capacity."
  type        = number
  default     = 2
}

variable "aurora_seconds_until_auto_pause" {
  description = "Idle seconds before Aurora pauses (only used when aurora_min_acu is 0)."
  type        = number
  default     = 300
}

variable "aurora_backup_retention_days" {
  description = "Automated backup retention in days."
  type        = number
  default     = 1
}

variable "deletion_protection" {
  description = "Protect the database from deletion."
  type        = bool
  default     = false
}

variable "lambda_package_dir" {
  description = "Folder built by infra/scripts/package-lambda.mjs."
  type        = string
}

variable "lambda_runtime" {
  description = "Lambda Node.js runtime."
  type        = string
  default     = "nodejs22.x"
}

variable "api_memory_mb" {
  description = "Memory for the API function (CPU scales with it)."
  type        = number
  default     = 1024
}

variable "reconciliation_schedule" {
  description = "How often the balance check runs. Each run wakes the database, so a short interval stops it from pausing."
  type        = string
  default     = "rate(1 hour)"
}

variable "cleanup_schedule" {
  description = "When the daily clean-up job runs (UTC)."
  type        = string
  default     = "cron(17 3 * * ? *)"
}

variable "log_retention_days" {
  description = "CloudWatch log retention."
  type        = number
  default     = 14
}

variable "alarm_email" {
  description = "Email address for alarms (confirm the subscription email AWS sends)."
  type        = string
}

variable "mail_from" {
  description = "Sender for outgoing email. The pexerearn.com domain must be verified in Resend (docs/DOMAIN.md)."
  type        = string
  default     = "Pexerearn <info@pexerearn.com>"
}

variable "maintenance_mode" {
  description = "Planned maintenance (account move, docs/MIGRATION.md): off; api (the API answers 503, payments already at LivePay still finish); full (everything stops and every schedule is disabled; also the new account's standby before the switch)."
  type        = string
  default     = "off"
  validation {
    condition     = contains(["off", "api", "full"], var.maintenance_mode)
    error_message = "maintenance_mode must be off, api or full."
  }
}

variable "mail_provider" {
  description = "How the mailer sends: resend (RESEND_API_KEY in the app secret) or ses (Amazon SES; owner, 2026-11-30)."
  type        = string
  default     = "resend"
  validation {
    condition     = contains(["resend", "ses"], var.mail_provider)
    error_message = "mail_provider must be resend or ses."
  }
}

variable "ses_region" {
  description = "Region of the SES identity the mailer sends with (empty: this stack's region)."
  type        = string
  default     = ""
}

variable "ses_role_arn" {
  description = "Optional role in another AWS account the mailer assumes to send with that account's SES (used during the account move)."
  type        = string
  default     = ""
}

variable "ses_identity_enabled" {
  description = "Create the SES domain identity (Easy DKIM) and the configuration set in this account."
  type        = bool
  default     = false
}

variable "ses_domain" {
  description = "Domain verified in SES; MAIL_FROM must use it."
  type        = string
  default     = "pexerearn.com"
}

variable "ses_sender_role_arns" {
  description = "Mailer roles in other AWS accounts allowed to send with this account's SES (the old account during the move)."
  type        = list(string)
  default     = []
}

variable "fx_fetch_schedule" {
  description = "How often fxfetch checks for new exchange rates (owner: every 5 minutes). It calls the provider only after its announced next update and needs no database."
  type        = string
  default     = "rate(5 minutes)"
}

variable "fx_rates_schedule" {
  description = "Backup run of the fxrates job. New rates already start it within 5 minutes (S3 notification); each run wakes the database."
  type        = string
  default     = "cron(20 3 * * ? *)"
}

variable "announcements_schedule" {
  description = "When the announcements job sends waiting announcement emails (owner, 2026-11-11: hourly, so a large announcement goes out within hours)."
  type        = string
  default     = "cron(10 * * * ? *)"
}

variable "cloudfront_price_class" {
  description = "PriceClass_All includes the African edge locations closest to members in Uganda."
  type        = string
  default     = "PriceClass_All"
}

variable "api_throttle_rate" {
  description = "Steady requests per second allowed through the API."
  type        = number
  default     = 50
}

variable "api_throttle_burst" {
  description = "Burst requests allowed through the API."
  type        = number
  default     = 100
}

variable "site_domain" {
  description = "Custom address of the site, for example staging.pexerearn.com. Empty: only the CloudFront link."
  type        = string
  default     = ""
}

variable "api_domain" {
  description = "Custom address of the API for direct clients, for example api-staging.pexerearn.com. Empty: none."
  type        = string
  default     = ""
}

variable "custom_domain_live" {
  description = <<-EOT
    Two-step setup (docs/DOMAIN.md). false: create the certificates only and output the DNS validation records.
    true (after the records are added and the certificates show ISSUED): attach the domains to CloudFront and API
    Gateway and make the site address the app's PUBLIC_ORIGIN.
  EOT
  type        = bool
  default     = false
}

variable "keep_temporary_links" {
  description = "Keep accepting the temporary CloudFront link as a site address after the custom domain is live."
  type        = bool
  default     = true
}

variable "visits_schedule" {
  description = "How often the visits function counts the CloudFront logs for the staff Events page. It reads S3 only and needs no database."
  type        = string
  default     = "rate(1 hour)"
}

variable "access_log_retention_days" {
  description = "Days the raw CloudFront access logs (which hold IP addresses) are kept before S3 deletes them. The daily counts are kept."
  type        = number
  default     = 14
}

variable "visitor_logs_enabled" {
  description = "Count site visitors for the staff Events page from CloudFront logs (visits.tf). Needs the global stack's guardrail to allow CloudFront log delivery in us-east-1 first."
  type        = bool
  default     = false
}
