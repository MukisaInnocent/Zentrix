# Aurora Serverless v2 PostgreSQL. All money data (ledger, balances, payments) lives here. With a minimum of
# 0 ACU the database pauses after aurora_seconds_until_auto_pause idle seconds and resumes on the next
# connection (about 15 seconds; the functions wait up to 25).
resource "random_password" "db" {
  length  = 40
  special = false
}

resource "aws_db_subnet_group" "main" {
  name       = local.name
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_rds_cluster" "main" {
  count                           = local.aurora
  cluster_identifier              = local.name
  engine                          = "aurora-postgresql"
  engine_mode                     = "provisioned"
  engine_version                  = var.aurora_engine_version
  database_name                   = "pexa"
  master_username                 = "pexa_owner"
  master_password                 = random_password.db.result
  db_subnet_group_name            = aws_db_subnet_group.main.name
  vpc_security_group_ids          = [aws_security_group.db.id]
  storage_encrypted               = true
  backup_retention_period         = var.aurora_backup_retention_days
  preferred_backup_window         = "01:00-02:00"
  deletion_protection             = var.deletion_protection
  skip_final_snapshot             = !var.deletion_protection
  final_snapshot_identifier       = var.deletion_protection ? "${local.name}-final" : null
  copy_tags_to_snapshot           = true
  enabled_cloudwatch_logs_exports = []

  serverlessv2_scaling_configuration {
    min_capacity             = var.aurora_min_acu
    max_capacity             = var.aurora_max_acu
    seconds_until_auto_pause = var.aurora_min_acu == 0 ? var.aurora_seconds_until_auto_pause : null
  }
}

resource "aws_rds_cluster_instance" "writer" {
  count                        = local.aurora
  identifier                   = "${local.name}-writer"
  cluster_identifier           = aws_rds_cluster.main[0].id
  instance_class               = "db.serverless"
  engine                       = aws_rds_cluster.main[0].engine
  engine_version               = aws_rds_cluster.main[0].engine_version
  db_subnet_group_name         = aws_db_subnet_group.main.name
  performance_insights_enabled = false
  auto_minor_version_upgrade   = true
}

# Owner, 2026-11-30 (new account, costs): RDS PostgreSQL on a fixed-price instance, in two zones (Multi-AZ: every
# write is kept in both before it counts; if a zone fails the standby takes over in about 1 to 2 minutes). Aurora
# was billed for every hour awake and the site keeps it awake all day (about USD 70 a month); this is about USD 30.
resource "aws_db_instance" "main" {
  count                        = local.rds
  identifier                   = local.name
  engine                       = "postgres"
  engine_version               = var.rds_engine_version
  instance_class               = var.rds_instance_class
  multi_az                     = var.rds_multi_az
  storage_type                 = "gp3"
  allocated_storage            = var.rds_allocated_storage
  max_allocated_storage        = var.rds_max_allocated_storage
  storage_encrypted            = true
  db_name                      = "pexa"
  username                     = "pexa_owner"
  password                     = random_password.db.result
  db_subnet_group_name         = aws_db_subnet_group.main.name
  vpc_security_group_ids       = [aws_security_group.db.id]
  publicly_accessible          = false
  backup_retention_period      = var.aurora_backup_retention_days
  backup_window                = "01:00-02:00"
  maintenance_window           = "mon:02:00-mon:03:00"
  deletion_protection          = var.deletion_protection
  skip_final_snapshot          = !var.deletion_protection
  final_snapshot_identifier    = var.deletion_protection ? "${local.name}-final" : null
  copy_tags_to_snapshot        = true
  auto_minor_version_upgrade   = true
  performance_insights_enabled = false
  apply_immediately            = false
}

locals {
  aurora = var.database_engine == "aurora" ? 1 : 0
  rds    = var.database_engine == "rds" ? 1 : 0
  # Host name of the database, whichever kind.
  database_host = var.database_engine == "rds" ? aws_db_instance.main[0].address : aws_rds_cluster.main[0].endpoint
  # The owner connection (migrations); the API and jobs switch to the restricted zentrix_app role on connect.
  database_url = "postgres://pexa_owner:${random_password.db.result}@${local.database_host}:5432/pexa"
}

# The Aurora resources gained a count for the RDS option; these keep the existing database in place (no rebuild).
moved {
  from = aws_rds_cluster.main
  to   = aws_rds_cluster.main[0]
}

moved {
  from = aws_rds_cluster_instance.writer
  to   = aws_rds_cluster_instance.writer[0]
}
