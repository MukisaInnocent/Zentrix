# Alarms go to an SNS topic with an email subscription (confirm the email AWS sends).
resource "aws_sns_topic" "alarms" {
  name = "${local.name}-alarms"
}

resource "aws_sns_topic_subscription" "alarm_email" {
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  for_each            = merge({ api = aws_lambda_function.api, jobs = aws_lambda_function.jobs, migrate = aws_lambda_function.migrate, mailer = aws_lambda_function.mailer, fxfetch = aws_lambda_function.fxfetch }, { for f in aws_lambda_function.visits : "visits" => f })
  alarm_name          = "${local.name}-${each.key}-errors"
  alarm_description   = "Pexa ${var.environment}: the ${each.key} function reported errors."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = each.value.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

resource "aws_cloudwatch_metric_alarm" "mail_dlq" {
  alarm_name          = "${local.name}-mail-dlq"
  alarm_description   = "Pexa ${var.environment}: emails failed five times and are waiting in the dead-letter queue."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.mail_dlq.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
}

resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  alarm_name          = "${local.name}-api-5xx"
  alarm_description   = "Pexa ${var.environment}: the API returned server errors."
  namespace           = "AWS/ApiGateway"
  metric_name         = "5xx"
  dimensions          = { ApiId = aws_apigatewayv2_api.main.id, Stage = "$default" }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
}

# RDS (owner, 2026-11-30: fixed-price instance in the new account). Warnings before the instance runs short, so it is
# resized (db.t4g.micro to small: a few minutes, Multi-AZ keeps the site up) before members notice.
locals {
  rds_alarms = var.database_engine == "rds" ? {
    cpu = {
      metric = "CPUUtilization", stat = "Average", period = 300, periods = 3, threshold = 70, op = "GreaterThanThreshold"
      text   = "the database CPU stayed above 70% for 15 minutes; consider the next instance size (rds_instance_class)."
    }
    cpu_credits = {
      metric = "CPUCreditBalance", stat = "Minimum", period = 300, periods = 3, threshold = 20, op = "LessThanThreshold"
      text   = "the database has almost no CPU credits left (it is busy for long stretches); move to the next instance size."
    }
    memory = {
      metric = "FreeableMemory", stat = "Minimum", period = 300, periods = 3, threshold = 100 * 1024 * 1024, op = "LessThanThreshold"
      text   = "the database has less than 100 MB of free memory; move to the next instance size."
    }
    connections = {
      metric = "DatabaseConnections", stat = "Maximum", period = 300, periods = 2, threshold = 60, op = "GreaterThanThreshold"
      text   = "more than 60 database connections; the small instances allow about 80 to 170."
    }
    storage = {
      metric = "FreeStorageSpace", stat = "Minimum", period = 300, periods = 2, threshold = 4 * 1024 * 1024 * 1024, op = "LessThanThreshold"
      text   = "the database has less than 4 GB of free storage (it grows by itself up to rds_max_allocated_storage)."
    }
  } : {}
}

resource "aws_cloudwatch_metric_alarm" "rds" {
  for_each            = local.rds_alarms
  alarm_name          = "${local.name}-db-${each.key}"
  alarm_description   = "Pexa ${var.environment}: ${each.value.text}"
  namespace           = "AWS/RDS"
  metric_name         = each.value.metric
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main[0].identifier }
  statistic           = each.value.stat
  period              = each.value.period
  evaluation_periods  = each.value.periods
  threshold           = each.value.threshold
  comparison_operator = each.value.op
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}
