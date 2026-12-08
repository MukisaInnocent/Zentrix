# Pexa production in the NEW AWS account (owner, 2026-11-30; docs/MIGRATION.md). Live mode, real money.
#
# Differences from the old account (../../envs/production):
#   - RDS PostgreSQL 17.11 on a fixed-price instance in two zones (Multi-AZ) instead of Aurora Serverless v2;
#   - email through Amazon SES in this account (no Resend);
#   - www.pexerearn.com is served here and redirects to pexerearn.com (the countdown stack is not rebuilt);
#   - built in STANDBY: maintenance_mode = "full" (every schedule off, the API answers 503, jobs and paygate do
#     nothing) until the switch on the move day, so a restored copy of the database can never move money while
#     the old account still runs.
#
# Terraform refuses to run against any account but aws_account_id (terraform.tfvars): the owner's main (management)
# account 886963103011 (owner, 2026-11-30). Never apply without the owner's approval.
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
  backend "s3" {
    bucket       = "pexerearn-tfstate-886963103011"
    key          = "pexa/production/terraform.tfstate"
    region       = "eu-west-1"
    encrypt      = true
    use_lockfile = true
  }
}

variable "aws_account_id" {
  description = "The new AWS account's 12-digit ID."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id)) && var.aws_account_id != "931115508621"
    error_message = "aws_account_id must be the NEW account's 12-digit ID (not the old account 931115508621)."
  }
}

locals {
  tags = {
    Project     = "Pexa"
    Environment = "production"
    AppMode     = "live"
    ManagedBy   = "Terraform"
    Repository  = "MukisaInnocent/Zentrix"
  }
}

provider "aws" {
  region              = "eu-west-1"
  allowed_account_ids = [var.aws_account_id]
  default_tags {
    tags = local.tags
  }
}

# us-east-1, only for the CloudFront certificate (an AWS requirement).
provider "aws" {
  alias               = "us_east_1"
  region              = "us-east-1"
  allowed_account_ids = [var.aws_account_id]
  default_tags {
    tags = local.tags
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

# Live since the move on 2026-11-30 (owner). The old account (931115508621) is frozen for good.
variable "maintenance_mode" {
  description = "off: the live site. api or full only for planned maintenance."
  type        = string
  default     = "off"
}

variable "custom_domain_live" {
  description = "true since the move (2026-11-30): pexerearn.com, www and api.pexerearn.com are served from this account."
  type        = bool
  default     = true
}

variable "ses_sender_role_arns" {
  description = "Roles in other accounts allowed to send with this account's SES (the old account's mailer, until the move; none since)."
  type        = list(string)
  default     = []
}

variable "db_move_helper" {
  description = "Run the temporary database copy helper (rehearsal and move day only)."
  type        = bool
  default     = false
}

variable "rds_instance_class" {
  description = "db.t4g.micro, or db.t4g.small if the rehearsal load test needs it."
  type        = string
  default     = "db.t4g.micro"
}

module "pexa" {
  source = "../../modules/pexa"
  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }
  environment        = "production"
  app_mode           = "live"
  alarm_email        = var.alarm_email
  lambda_package_dir = var.lambda_package_dir
  maintenance_mode   = var.maintenance_mode

  # Owner, 2026-11-30: fixed-price RDS PostgreSQL in two zones (docs/MIGRATION.md, C1).
  database_engine              = "rds"
  rds_instance_class           = var.rds_instance_class
  rds_multi_az                 = true
  deletion_protection          = true
  aurora_backup_retention_days = 7
  reconciliation_schedule      = "cron(10 * * * ? *)"

  site_domain        = "pexerearn.com"
  api_domain         = "api.pexerearn.com"
  custom_domain_live = var.custom_domain_live
  site_www_redirect  = true

  # LivePay with its own fixed IP in this account (whitelisted at LivePay next to the old one before the move),
  # through a t4g.nano NAT instance.
  livepay_enabled  = true
  livepay_fixed_ip = true
  livepay_nat      = true
  livepay_nat_type = "instance"

  # Owner, 2026-12-08: LivePay is off; ObPay is connected beside it and staff switch in Settings (Mobile money
  # provider). Put OBPAY_LIVE_SECRET_KEY and OBPAY_LIVE_WEBHOOK_SECRET in the app secret first
  # (infra/scripts/set-obpay-secret.ps1); the plan refuses without them. ObPay needs no IP whitelist.
  obpay_enabled = true

  # About 400 new members a day (owner, 2026-11-30).
  api_throttle_rate  = 500
  api_throttle_burst = 1000

  # Account move: the private transfer bucket for the database copy (the old account's helper writes to it) and the
  # temporary copy helper (db-move.tf, infra/scripts/db-move.ps1).
  db_move_bucket           = true
  db_move_bucket_name      = "pexa-production-db-move-886963103011"
  db_move_writer_role_arns = ["arn:aws:iam::931115508621:role/pexa-production-db-move"]
  db_move_helper           = var.db_move_helper

  # Email through Amazon SES in this account (owner, 2026-11-30).
  # Owner, 2026-11-30: the move goes ahead before SES production access is granted (denied at first; appeal in
  # case 179600679700308), so the mailer sends with Resend until then. Switch to "ses" once access is granted.
  mail_provider        = "resend"
  ses_identity_enabled = true
  ses_sender_role_arns = var.ses_sender_role_arns
}

# The SES domain was created by hand on 2026-11-30 so production access could be requested at once; Terraform takes
# it over here (its Easy DKIM records are already in Cloudflare and verified).
import {
  to = module.pexa.aws_sesv2_email_identity.domain[0]
  id = "pexerearn.com"
}

output "site_url" {
  value = module.pexa.site_url
}

output "temporary_site_url" {
  value = module.pexa.temporary_site_url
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

output "ses_dkim_records" {
  value = module.pexa.ses_dkim_records
}

output "ses_sender_role_arn" {
  value = module.pexa.ses_sender_role_arn
}
