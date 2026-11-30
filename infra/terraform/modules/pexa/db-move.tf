# Account move (owner, 2026-11-30; docs/MIGRATION.md): the database is copied with pg_dump and pg_restore (an Aurora
# snapshot cannot become an RDS instance). Switched on only for the rehearsal and the move day, then off again:
#
#   db_move_helper = true      a temporary t4g.small (Amazon Linux 2023, PostgreSQL 17 client) in the egress subnet,
#                              Session Manager only (no SSH, no key), allowed to reach this account's database and to
#                              read its database secret. infra/scripts/db-move.ps1 runs the dump or the restore on it.
#   db_move_bucket = true      (new account) a private transfer bucket; the old account's helper may write to it.
#
# The helper reaches the internet (packages, Session Manager, Secrets Manager) through the NAT instance and S3 through
# the gateway endpoint, so it needs livepay_nat.

variable "db_move_helper" {
  description = "Run the temporary database copy helper (account move only)."
  type        = bool
  default     = false
}

variable "db_move_bucket" {
  description = "Create the private transfer bucket for the database copy (new account only)."
  type        = bool
  default     = false
}

variable "db_move_bucket_name" {
  description = "The transfer bucket (in the new account) the helper writes to or reads from."
  type        = string
  default     = ""
}

variable "db_move_writer_role_arns" {
  description = "Helper roles in other accounts allowed to write dumps into this account's transfer bucket."
  type        = list(string)
  default     = []
}

locals {
  db_move        = var.db_move_helper && var.livepay_nat ? 1 : 0
  db_move_bucket = var.db_move_bucket ? 1 : 0
}

# ---- Transfer bucket (new account) ----
resource "aws_s3_bucket" "db_move" {
  count         = local.db_move_bucket
  bucket        = var.db_move_bucket_name
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "db_move" {
  count                   = local.db_move_bucket
  bucket                  = aws_s3_bucket.db_move[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "db_move" {
  count  = local.db_move_bucket
  bucket = aws_s3_bucket.db_move[0].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "db_move" {
  count  = local.db_move_bucket
  bucket = aws_s3_bucket.db_move[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# The dump holds every member's data: it is deleted 3 days after upload at the latest.
resource "aws_s3_bucket_lifecycle_configuration" "db_move" {
  count  = local.db_move_bucket
  bucket = aws_s3_bucket.db_move[0].id
  rule {
    id     = "expire-dumps"
    status = "Enabled"
    filter {}
    expiration {
      days = 3
    }
    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }
}

resource "aws_s3_bucket_policy" "db_move" {
  count  = local.db_move_bucket
  bucket = aws_s3_bucket.db_move[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{
        Sid       = "TlsOnly"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.db_move[0].arn, "${aws_s3_bucket.db_move[0].arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      }],
      length(var.db_move_writer_role_arns) > 0 ? [{
        Sid       = "OldAccountHelperWrites"
        Effect    = "Allow"
        Principal = { AWS = distinct([for a in var.db_move_writer_role_arns : "arn:aws:iam::${split(":", a)[4]}:root"]) }
        Action    = ["s3:PutObject"]
        Resource  = "${aws_s3_bucket.db_move[0].arn}/*"
        Condition = { ArnEquals = { "aws:PrincipalArn" = var.db_move_writer_role_arns } }
      }] : [],
    )
  })
  depends_on = [aws_s3_bucket_public_access_block.db_move]
}

# ---- Helper instance ----
data "aws_ssm_parameter" "db_move_ami" {
  count = local.db_move
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

resource "aws_iam_role" "db_move" {
  count              = local.db_move
  name               = "${local.name}-db-move"
  assume_role_policy = data.aws_iam_policy_document.nat_assume.json
}

resource "aws_iam_role_policy_attachment" "db_move_ssm" {
  count      = local.db_move
  role       = aws_iam_role.db_move[0].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "db_move" {
  count = local.db_move
  name  = "db-move"
  role  = aws_iam_role.db_move[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = aws_secretsmanager_secret.db.arn },
      { Effect = "Allow", Action = ["s3:PutObject", "s3:GetObject"], Resource = "arn:aws:s3:::${var.db_move_bucket_name}/*" },
    ]
  })
}

resource "aws_iam_instance_profile" "db_move" {
  count = local.db_move
  name  = "${local.name}-db-move"
  role  = aws_iam_role.db_move[0].name
}

resource "aws_security_group" "db_move" {
  count       = local.db_move
  name        = "${local.name}-db-move"
  description = "Pexa database copy helper: Postgres to the database, HTTPS out"
  vpc_id      = aws_vpc.main.id
}

resource "aws_vpc_security_group_egress_rule" "db_move_https" {
  count             = local.db_move
  security_group_id = aws_security_group.db_move[0].id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  description       = "Packages, Session Manager, Secrets Manager, S3"
}

resource "aws_vpc_security_group_egress_rule" "db_move_postgres" {
  count                        = local.db_move
  security_group_id            = aws_security_group.db_move[0].id
  referenced_security_group_id = aws_security_group.db.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  description                  = "PostgreSQL to the database"
}

resource "aws_vpc_security_group_ingress_rule" "db_from_db_move" {
  count                        = local.db_move
  security_group_id            = aws_security_group.db.id
  referenced_security_group_id = aws_security_group.db_move[0].id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  description                  = "PostgreSQL from the database copy helper (account move only)"
}

resource "aws_instance" "db_move" {
  count                       = local.db_move
  ami                         = data.aws_ssm_parameter.db_move_ami[0].value
  instance_type               = "t4g.small"
  subnet_id                   = aws_subnet.egress[0].id
  vpc_security_group_ids      = [aws_security_group.db_move[0].id]
  iam_instance_profile        = aws_iam_instance_profile.db_move[0].name
  associate_public_ip_address = false
  metadata_options {
    http_tokens = "required"
  }
  root_block_device {
    volume_type           = "gp3"
    volume_size           = 30
    encrypted             = true
    delete_on_termination = true
  }
  user_data = <<-EOT
    #!/bin/bash
    set -e
    dnf install -y postgresql17 jq
  EOT
  tags      = { Name = "${local.name}-db-move" }
  lifecycle {
    ignore_changes = [ami]
  }
}

output "db_move_instance_id" {
  description = "The database copy helper (Session Manager), or empty."
  value       = local.db_move == 1 ? aws_instance.db_move[0].id : ""
}

output "db_move_role_arn" {
  description = "The helper's role (the new account's transfer bucket lets the old one write)."
  value       = local.db_move == 1 ? aws_iam_role.db_move[0].arn : ""
}
