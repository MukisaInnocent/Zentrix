# EventBridge Scheduler runs the jobs (no pg_cron). Each run wakes a paused database, so the balance check
# runs hourly in staging instead of the local worker's 5 minutes; set reconciliation_schedule to change it.
data "aws_iam_policy_document" "scheduler_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

locals {
  # Full maintenance (and the new account's standby) disables every schedule, so nothing wakes the functions.
  schedules_state = var.maintenance_mode == "full" ? "DISABLED" : "ENABLED"
}

resource "aws_iam_role" "scheduler" {
  name               = "${local.name}-scheduler"
  assume_role_policy = data.aws_iam_policy_document.scheduler_assume.json
}

resource "aws_iam_role_policy" "scheduler" {
  name = "invoke-jobs"
  role = aws_iam_role.scheduler.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = concat([aws_lambda_function.jobs.arn, aws_lambda_function.fxfetch.arn], aws_lambda_function.paygate[*].arn, aws_lambda_function.visits[*].arn) }]
  })
}

locals {
  schedules = merge({
    reconciliation = var.reconciliation_schedule
    cleanup        = var.cleanup_schedule
    fxrates        = var.fx_rates_schedule
    announcements  = var.announcements_schedule
    },
    # Only with LivePay: the database-side backstop (each run wakes a paused database); paygate_watch does the
    # minute-by-minute checks without it.
  var.livepay_enabled ? { payments = var.payments_schedule } : {})
}

resource "aws_scheduler_schedule" "jobs" {
  for_each                     = local.schedules
  name                         = "${local.name}-${each.key}"
  schedule_expression          = each.value
  schedule_expression_timezone = "UTC"
  state                        = local.schedules_state
  flexible_time_window {
    mode = "OFF"
  }
  target {
    arn      = aws_lambda_function.jobs.arn
    role_arn = aws_iam_role.scheduler.arn
    input    = jsonencode({ job = each.key })
    retry_policy {
      maximum_retry_attempts       = 2
      maximum_event_age_in_seconds = 900
    }
  }
}

# Exchange rates: fxfetch (outside the VPC) checks every 5 minutes; a new snapshot in S3 starts the fxrates job.
resource "aws_scheduler_schedule" "fxfetch" {
  name                         = "${local.name}-fxfetch"
  schedule_expression          = var.fx_fetch_schedule
  schedule_expression_timezone = "UTC"
  state                        = local.schedules_state
  flexible_time_window {
    mode = "OFF"
  }
  target {
    arn      = aws_lambda_function.fxfetch.arn
    role_arn = aws_iam_role.scheduler.arn
    input    = jsonencode({})
    retry_policy {
      maximum_retry_attempts       = 2
      maximum_event_age_in_seconds = 900
    }
  }
}

# Open LivePay requests: paygate reads their status every minute without the database (providers/paywatch.ts) and
# wakes it only when a request is paid, failed or needs staff. With nothing open, a run lists an empty S3 folder.
resource "aws_scheduler_schedule" "paygate_watch" {
  count                        = local.livepay
  name                         = "${local.name}-paygate-watch"
  schedule_expression          = var.paygate_watch_schedule
  schedule_expression_timezone = "UTC"
  state                        = local.schedules_state
  flexible_time_window {
    mode = "OFF"
  }
  target {
    arn      = aws_lambda_function.paygate[0].arn
    role_arn = aws_iam_role.scheduler.arn
    input    = jsonencode({ watch = true })
    retry_policy {
      maximum_retry_attempts       = 0
      maximum_event_age_in_seconds = 60
    }
  }
}
