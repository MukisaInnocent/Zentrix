# Files members sell in the shop (owner, 2026-12-18; server/src/providers/product-files.ts). A private bucket: the
# browser uploads and downloads with short-lived links signed by the API, so files never pass through API Gateway.
# uploads/ holds files on their way in (deleted after a day); files/ holds the checked copies that buyers download.
resource "aws_s3_bucket" "products" {
  bucket        = "${local.name}-shop-files-${data.aws_caller_identity.current.account_id}"
  force_destroy = var.environment != "production"
}

resource "aws_s3_bucket_public_access_block" "products" {
  bucket                  = aws_s3_bucket.products.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "products" {
  bucket = aws_s3_bucket.products.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "products" {
  bucket = aws_s3_bucket.products.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "products" {
  bucket = aws_s3_bucket.products.id
  rule {
    id     = "expire-uploads"
    status = "Enabled"
    filter {
      prefix = "uploads/"
    }
    expiration {
      days = 1
    }
  }
}

# Only the site's own pages may send files to the signed upload links.
resource "aws_s3_bucket_cors_configuration" "products" {
  bucket = aws_s3_bucket.products.id
  cors_rule {
    allowed_methods = ["PUT"]
    allowed_origins = compact([local.public_origin, local.extra_origins])
    allowed_headers = ["content-type"]
    max_age_seconds = 3600
  }
}

resource "aws_s3_bucket_policy" "products" {
  bucket = aws_s3_bucket.products.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "HttpsOnly"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.products.arn, "${aws_s3_bucket.products.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
  depends_on = [aws_s3_bucket_public_access_block.products]
}

resource "aws_iam_role_policy" "vpc_fn_products" {
  name = "shop-files"
  role = aws_iam_role.vpc_fn.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource = ["${aws_s3_bucket.products.arn}/uploads/*", "${aws_s3_bucket.products.arn}/files/*"] },
      # Without ListBucket a missing upload reads as AccessDenied instead of NotFound.
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = aws_s3_bucket.products.arn },
    ]
  })
}
