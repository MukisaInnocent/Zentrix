# Amazon SES (owner, 2026-11-30: email moves from Resend to SES). The domain identity uses Easy DKIM: add the three
# CNAME records from the ses_dkim_records output in Cloudflare (DNS only). SES's account-level suppression list
# keeps addresses that bounced for good or complained off every later send. Sending to the public needs SES
# production access, requested once per account in the SES console.

resource "aws_sesv2_configuration_set" "mail" {
  count                  = var.ses_identity_enabled ? 1 : 0
  configuration_set_name = "${local.name}-mail"
  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }
  reputation_options {
    reputation_metrics_enabled = true
  }
  # SES fills in a default delivery block (max_delivery_seconds = 0) that Terraform would otherwise remove each run.
  lifecycle {
    ignore_changes = [delivery_options]
  }
}

resource "aws_sesv2_email_identity" "domain" {
  count                  = var.ses_identity_enabled ? 1 : 0
  email_identity         = var.ses_domain
  configuration_set_name = aws_sesv2_configuration_set.mail[0].configuration_set_name
  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

# During the move: the old account's mailer assumes this role to send with this account's SES.
data "aws_iam_policy_document" "ses_sender_assume" {
  count = length(var.ses_sender_role_arns) > 0 ? 1 : 0
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = var.ses_sender_role_arns
    }
  }
}

resource "aws_iam_role" "ses_sender" {
  count              = length(var.ses_sender_role_arns) > 0 ? 1 : 0
  name               = "${local.name}-ses-sender"
  assume_role_policy = data.aws_iam_policy_document.ses_sender_assume[0].json
}

resource "aws_iam_role_policy" "ses_sender" {
  count = length(var.ses_sender_role_arns) > 0 ? 1 : 0
  name  = "send-with-ses"
  role  = aws_iam_role.ses_sender[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = ["ses:SendEmail"]
      Resource  = "*"
      Condition = { StringLike = { "ses:FromAddress" = "*@${var.ses_domain}" } }
    }]
  })
}
