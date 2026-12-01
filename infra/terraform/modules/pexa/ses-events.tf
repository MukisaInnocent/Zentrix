# Delivery events from Amazon SES (owner, 2026-12-01): sent, delivered, bounced, reported as spam. SES publishes to the
# topic, the topic writes to the queue, and the jobs function records them (server/src/modules/email/ses-events.ts),
# which blocks addresses that bounce for good or report spam. Nothing arrives while mail_provider is "resend".
locals {
  ses_events = var.ses_identity_enabled ? 1 : 0
}

resource "aws_sns_topic" "mail_events" {
  count = local.ses_events
  name  = "${local.name}-mail-events"
}

resource "aws_sns_topic_policy" "mail_events" {
  count = local.ses_events
  arn   = aws_sns_topic.mail_events[0].arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "SesEvents"
      Effect    = "Allow"
      Principal = { Service = "ses.amazonaws.com" }
      Action    = "sns:Publish"
      Resource  = aws_sns_topic.mail_events[0].arn
      Condition = {
        StringEquals = {
          "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          "aws:SourceArn"     = aws_sesv2_configuration_set.mail[0].arn
        }
      }
    }]
  })
}

resource "aws_sqs_queue" "mail_events_dlq" {
  count                     = local.ses_events
  name                      = "${local.name}-mail-events-dlq"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "mail_events" {
  count                      = local.ses_events
  name                       = "${local.name}-mail-events"
  visibility_timeout_seconds = 720
  message_retention_seconds  = 1209600
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.mail_events_dlq[0].arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue_policy" "mail_events" {
  count     = local.ses_events
  queue_url = aws_sqs_queue.mail_events[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "MailEventsTopic"
      Effect    = "Allow"
      Principal = { Service = "sns.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.mail_events[0].arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_sns_topic.mail_events[0].arn } }
    }]
  })
}

resource "aws_sns_topic_subscription" "mail_events" {
  count                = local.ses_events
  topic_arn            = aws_sns_topic.mail_events[0].arn
  protocol             = "sqs"
  endpoint             = aws_sqs_queue.mail_events[0].arn
  raw_message_delivery = true
  depends_on           = [aws_sqs_queue_policy.mail_events]
}

resource "aws_sesv2_configuration_set_event_destination" "mail_events" {
  count                  = local.ses_events
  configuration_set_name = aws_sesv2_configuration_set.mail[0].configuration_set_name
  event_destination_name = "mail-events"
  event_destination {
    enabled              = true
    matching_event_types = ["SEND", "DELIVERY", "DELIVERY_DELAY", "BOUNCE", "COMPLAINT", "REJECT"]
    sns_destination {
      topic_arn = aws_sns_topic.mail_events[0].arn
    }
  }
  depends_on = [aws_sns_topic_policy.mail_events, aws_sns_topic_subscription.mail_events]
}

resource "aws_iam_role_policy" "jobs_mail_events" {
  count = local.ses_events
  name  = "read-mail-events"
  role  = aws_iam_role.vpc_fn.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
      Resource = aws_sqs_queue.mail_events[0].arn
    }]
  })
}

resource "aws_lambda_event_source_mapping" "mail_events" {
  count                              = local.ses_events
  event_source_arn                   = aws_sqs_queue.mail_events[0].arn
  function_name                      = aws_lambda_function.jobs.arn
  batch_size                         = 50
  maximum_batching_window_in_seconds = 10
  function_response_types            = ["ReportBatchItemFailures"]
  scaling_config {
    maximum_concurrency = 2
  }
  depends_on = [aws_iam_role_policy.jobs_mail_events]
}

resource "aws_cloudwatch_metric_alarm" "mail_events_dlq" {
  count               = local.ses_events
  alarm_name          = "${local.name}-mail-events-dlq"
  alarm_description   = "Pexa ${var.environment}: SES delivery events failed five times (bounces may not be blocked). Check the jobs logs, then redrive the queue."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.mail_events_dlq[0].name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
}
