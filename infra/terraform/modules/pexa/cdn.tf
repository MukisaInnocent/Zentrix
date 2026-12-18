# CloudFront: HTTPS only. Static pages come from the private web bucket; /api/*, the staff pages (/admin/*, which
# the API serves so it can check the staff session first) and the health checks go to API Gateway.
data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_except_host" {
  name = "Managed-AllViewerExceptHostHeader"
}

resource "aws_cloudfront_origin_access_control" "web" {
  name                              = "${local.name}-web"
  description                       = "Pexa ${var.environment} static site"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# The same headers the app sets with helmet (server/src/http/basics.ts), for the static pages.
# connect-src also allows the shop's file bucket: the browser uploads products straight to it (shop-files.tf).
resource "aws_cloudfront_response_headers_policy" "security" {
  name = "${local.name}-security"
  security_headers_config {
    content_security_policy {
      content_security_policy = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' https://${aws_s3_bucket.products.bucket_regional_domain_name}; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src https://www.youtube-nocookie.com https://www.tiktok.com; frame-ancestors 'none'; upgrade-insecure-requests"
      override                = true
    }
    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = true
      override                   = true
    }
    content_type_options {
      override = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }
  }
  custom_headers_config {
    items {
      header   = "Permissions-Policy"
      value    = "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
      override = true
    }
  }
}

locals {
  api_origin_id = "api"
  web_origin_id = "web"
  api_paths     = ["/api/*", "/admin", "/admin/*", "/healthz", "/readyz"]
}

# Clean page addresses (owner, 2026-11-08): /register serves register.html and old .html links move to the clean
# address with their query kept. Runs at the edge on the static pages only; /api and /admin are untouched.
resource "aws_cloudfront_function" "clean_urls" {
  name    = "${local.name}-clean-urls"
  runtime = "cloudfront-js-2.0"
  comment = "Clean page addresses"
  publish = true
  code    = file("${path.module}/clean-urls.js")
}

resource "aws_cloudfront_distribution" "main" {
  enabled             = true
  comment             = "Pexa ${var.environment}"
  default_root_object = "index.html"
  price_class         = var.cloudfront_price_class
  http_version        = "http2and3"
  is_ipv6_enabled     = true

  origin {
    origin_id                = local.web_origin_id
    domain_name              = aws_s3_bucket.web.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.web.id
  }

  origin {
    origin_id   = local.api_origin_id
    domain_name = replace(aws_apigatewayv2_api.main.api_endpoint, "https://", "")
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
      origin_read_timeout    = 30
    }
  }

  default_cache_behavior {
    target_origin_id           = local.web_origin_id
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.security.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.clean_urls.arn
    }
  }

  dynamic "ordered_cache_behavior" {
    for_each = local.api_paths
    content {
      path_pattern             = ordered_cache_behavior.value
      target_origin_id         = local.api_origin_id
      viewer_protocol_policy   = "https-only"
      allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
      cached_methods           = ["GET", "HEAD"]
      compress                 = true
      cache_policy_id          = data.aws_cloudfront_cache_policy.disabled.id
      origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  # The custom site domain (step 2 of domain.tf) with its us-east-1 certificate and TLS 1.2 or newer; until then
  # the *.cloudfront.net certificate. The *.cloudfront.net link keeps working either way.
  aliases = local.site_live ? concat([var.site_domain], var.site_www_redirect ? ["www.${var.site_domain}"] : []) : []

  viewer_certificate {
    cloudfront_default_certificate = !local.site_live
    acm_certificate_arn            = local.site_live ? aws_acm_certificate_validation.site[0].certificate_arn : null
    ssl_support_method             = local.site_live ? "sni-only" : null
    minimum_protocol_version       = local.site_live ? "TLSv1.2_2021" : null
  }
}
