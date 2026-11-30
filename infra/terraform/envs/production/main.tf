# Pexa production, live mode (owner, 2026-11-01): real money. The API refuses to start until the go-live checklist is
# signed on this database (infra/scripts/golive.ps1). Run with $env:AWS_PROFILE = "Pexerearn" (docs/DEPLOYMENT.md, "Going live").
terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.4"
    }
  }
  # State in the existing versioned bucket; use_lockfile is S3-native state locking (no DynamoDB table).
  backend "s3" {
    bucket       = "pexerearn-tfstate-48213"
    key          = "pexa/production/terraform.tfstate"
    region       = "eu-west-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region = "eu-west-1"
  # Owner, 2026-11-30 (account move): this stack belongs to the OLD account only; Terraform refuses any other.
  allowed_account_ids = ["931115508621"]
  default_tags {
    tags = {
      Project     = "Pexa"
      Environment = "production"
      AppMode     = "live"
      ManagedBy   = "Terraform"
      Repository  = "MukisaInnocent/Zentrix"
    }
  }
}

# us-east-1, only for the CloudFront certificate (an AWS requirement). Everything else stays in eu-west-1.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
  # Owner, 2026-11-30 (account move): this stack belongs to the OLD account only; Terraform refuses any other.
  allowed_account_ids = ["931115508621"]
  default_tags {
    tags = {
      Project     = "Pexa"
      Environment = "production"
      AppMode     = "live"
      ManagedBy   = "Terraform"
      Repository  = "MukisaInnocent/Zentrix"
    }
  }
}

variable "alarm_email" {
  description = "Where alarm emails go."
  type        = string
}

variable "lambda_package_dir" {
  description = "Folder built by infra/scripts/package-lambda.mjs."
  type        = string
  default     = "../../../../.lambda/package"
}

module "pexa" {
  source = "../../modules/pexa"
  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }
  environment                  = "production"
  app_mode                     = "live"
  alarm_email                  = var.alarm_email
  lambda_package_dir           = var.lambda_package_dir
  aurora_min_acu               = 0
  aurora_max_acu               = 4
  # Owner, 2026-11-30: the old system is deleted after the move; the final copy is the manual snapshot
  # pexa-production-final-before-delete-20261130 (kept).
  deletion_protection          = false
  aurora_backup_retention_days = 7
  # Owner, 2026-11-01: hourly, so the database sleeps between transactions. Owner, 2026-11-13 (costs): at minute 10,
  # the same minute as the announcements job, so the two wake the database once an hour instead of twice.
  reconciliation_schedule = "cron(10 * * * ? *)"

  # pexerearn.com (docs/DOMAIN.md). Step 1: false (certificates only). The launch countdown holds the name until
  # 2 November 2026 00:00 EAT; take it off there first, then set true here and apply again.
  site_domain        = "pexerearn.com"
  api_domain         = "api.pexerearn.com"
  # Account move (owner, 2026-11-30): the names moved to the new account (886963103011). This old account no longer
  # holds pexerearn.com or api.pexerearn.com.
  custom_domain_live = false

  # LivePay (docs/LIVEPAY.md) with the fixed IP LivePay whitelists; the NAT gateway (about USD 35 a month) must run
  # for payments to go through.
  livepay_enabled  = true
  livepay_fixed_ip = true
  livepay_nat      = true
  # Owner, 2026-11-13 (costs): a t4g.nano NAT instance (about USD 4 a month) instead of the NAT gateway (about USD 35),
  # with the same Elastic IP, so LivePay's whitelist is unchanged (modules/pexa/nat-instance.tf).
  livepay_nat_type = "instance"
  # Owner, 2026-11-01: open LivePay payments are checked every minute by paygate (paygate_watch_schedule) without
  # waking the database; the database wakes for a transaction only.

  # Owner, 2026-11-30 (about 400 new members a day): the site-wide API Gateway cap was 50 requests a second, which
  # about 20 open Aviator screens used up. It is only a safety cap; requests cost the same.
  api_throttle_rate  = 500
  api_throttle_burst = 1000

  # Owner, 2026-11-30: email moves from Resend to Amazon SES. Until the move, this account's mailer sends with the
  # new account's SES through its sender role (docs/MIGRATION.md, "Email"). Switch only after SES production access
  # is granted there and a test email has arrived.
  mail_provider = var.mail_provider
  ses_role_arn  = var.ses_role_arn
  ses_region    = "eu-west-1"

  # Account move (docs/MIGRATION.md): the temporary database copy helper, on only for the rehearsal and the move.
  maintenance_mode    = var.maintenance_mode
  db_move_helper      = var.db_move_helper
  db_move_bucket_name = "pexa-production-db-move-886963103011"
}

# Account move (owner, 2026-11-30): this OLD account is frozen for good after the move; the site runs in the new
# account (886963103011). Never set this back to "off" here: two live copies would move money twice.
variable "maintenance_mode" {
  description = "full: frozen for good (the site moved to the new account on 2026-11-30)."
  type        = string
  default     = "full"
}

variable "db_move_helper" {
  description = "Run the temporary database copy helper (rehearsal and move day only)."
  type        = bool
  default     = false
}

variable "mail_provider" {
  description = "resend until SES is ready in the new account, then ses."
  type        = string
  default     = "resend"
}

variable "ses_role_arn" {
  description = "The new account's SES sender role (output ses_sender_role_arn there)."
  type        = string
  default     = ""
}

output "mailer_role_arn" {
  value = module.pexa.mailer_role_arn
}

output "site_url" {
  value = module.pexa.site_url
}

output "cloudfront_distribution_id" {
  value = module.pexa.cloudfront_distribution_id
}

output "web_bucket" {
  value = module.pexa.web_bucket
}

output "migrate_function" {
  value = module.pexa.migrate_function
}

output "app_secret_name" {
  value = module.pexa.app_secret_name
}

output "email_delivery" {
  value = module.pexa.email_delivery
}

output "temporary_site_url" {
  value = module.pexa.temporary_site_url
}

output "livepay_fixed_ip" {
  value = module.pexa.livepay_fixed_ip
}

output "api_url" {
  value = module.pexa.api_url
}

output "certificate_status" {
  value = module.pexa.certificate_status
}

output "cloudflare_dns_records" {
  value = module.pexa.cloudflare_dns_records
}
