# Shared notes as a Terraform module that Nuon runs in the customer's AWS account. It makes the same app as the
# CloudFormation template (../../cloudformation/template.mjs): a page and API in one Lambda function, one DynamoDB
# table, and an HTTP API whose stage throttles requests a second. The team-code secret is not made here: the
# customer's AWS admin typed the code into Nuon's setup stack, which keeps it in their Secrets Manager and hands this
# module its ARN.

locals {
  name = "notes-${var.install_id}"
}

# The notes. On-demand, so an idle table costs only its storage, with a most-per-second cap so a runaway script or a
# flood of requests cannot run up the bill. Point-in-time backups let the AWS admin restore the table as it was at any
# second of the last 35 days. Removing the install deletes the table; DynamoDB then keeps one backup of it in the
# account for 35 days at no charge, and deletes that too.
resource "aws_dynamodb_table" "notes" {
  name         = "${local.name}-notes"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "S"
  }

  on_demand_throughput {
    max_read_request_units  = 25
    max_write_request_units = 5
  }

  point_in_time_recovery {
    enabled                 = true
    recovery_period_in_days = 35
  }

  # Encrypted with the account's AWS managed key for DynamoDB.
  server_side_encryption {
    enabled = true
  }
}

resource "aws_cloudwatch_log_group" "app" {
  name              = "/aws/lambda/${local.name}-app"
  retention_in_days = 7
}

resource "aws_iam_role" "app" {
  name        = "${local.name}-app"
  description = "Shared notes app: its own logs, its own table and its team code"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

# The function may write its own logs, read and write its own table, and read the team code. Nothing else.
resource "aws_iam_role_policy" "app" {
  name = "notes-app"
  role = aws_iam_role.app.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "OwnLogs", Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.app.arn}:*" },
      { Sid = "OwnTable", Effect = "Allow", Action = ["dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"], Resource = aws_dynamodb_table.notes.arn },
      { Sid = "TeamCode", Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = var.team_code_secret_arn },
    ]
  })
}

resource "aws_lambda_function" "app" {
  function_name = "${local.name}-app"
  description   = "Shared notes by Tofu test vendor"
  role          = aws_iam_role.app.arn
  runtime       = "nodejs22.x"
  architectures = ["arm64"]
  handler       = "index.handler"
  # Committed, not made here: Nuon plans and applies in separate jobs, so a zip made during the plan may be gone by
  # the apply. `npm run build` remakes it from ../../../app/, and a test fails if it is out of date.
  filename         = "${path.module}/lambda.zip"
  source_code_hash = filebase64sha256("${path.module}/lambda.zip")
  memory_size      = 256
  timeout          = 10
  # Nothing is reserved: an account allowed only 10 runs at once, as a new one is, refuses a reservation. The API's
  # stage throttle (below) caps the requests instead.

  # The app writes one line per request. Lambda's own start and report lines are left out (WARN keeps only its
  # warnings): they would be most of the log bill, and the app's line already carries the time taken.
  logging_config {
    log_format            = "JSON"
    application_log_level = "INFO"
    system_log_level      = "WARN"
    log_group             = aws_cloudwatch_log_group.app.name
  }

  # AWS_REGION and AWS_LAMBDA_FUNCTION_NAME are not here: Lambda sets them for every function.
  environment {
    variables = {
      APP_VERSION          = var.app_version
      TEAM_NAME            = var.team_name
      TABLE_NAME           = aws_dynamodb_table.notes.name
      TEAM_CODE_SECRET_ARN = var.team_code_secret_arn
    }
  }

  # The log group first, so Lambda never makes one without a retention period.
  depends_on = [aws_cloudwatch_log_group.app, aws_iam_role_policy.app]
}

# The public web address: an HTTP API, API Gateway's cheapest kind, that hands every request to the function as it
# comes (payload format 2.0) and sends back the function's answer. Anyone may call it; the app asks for the team
# code before it shows or changes any note.
resource "aws_apigatewayv2_api" "app" {
  name          = "${local.name}-app"
  description   = "Shared notes by Tofu test vendor: the notes page and its API"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "app" {
  api_id                 = aws_apigatewayv2_api.app.id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = aws_lambda_function.app.invoke_arn
  payload_format_version = "2.0"
}

# One route for every method and path: the app answers 404 or 405 itself.
resource "aws_apigatewayv2_route" "app" {
  api_id             = aws_apigatewayv2_api.app.id
  route_key          = "$default"
  authorization_type = "NONE"
  target             = "integrations/${aws_apigatewayv2_integration.app.id}"
}

# The $default stage serves the API at its own address with no path before the app's, and takes each change at once.
# Its throttle is the cap on requests (max_concurrent_requests): a rate a second, and a burst of as many. API Gateway
# applies it only when the $default route carries it (route_settings): a live test let 20 of 20 requests at once
# through a stage default of 3 alone. The stage default holds the same numbers, so the console shows them there too.
# With 0 both blocks are left out, so the stage has no throttle of its own.
resource "aws_apigatewayv2_stage" "app" {
  api_id      = aws_apigatewayv2_api.app.id
  name        = "$default"
  auto_deploy = true

  dynamic "default_route_settings" {
    for_each = var.max_concurrent_requests == 0 ? [] : [var.max_concurrent_requests]
    content {
      throttling_rate_limit  = default_route_settings.value
      throttling_burst_limit = default_route_settings.value
    }
  }

  dynamic "route_settings" {
    for_each = var.max_concurrent_requests == 0 ? [] : [var.max_concurrent_requests]
    content {
      route_key              = "$default"
      throttling_rate_limit  = route_settings.value
      throttling_burst_limit = route_settings.value
    }
  }

  # The stage's first deployment holds the route, as the template's stage waits for it.
  depends_on = [aws_apigatewayv2_route.app]
}

# API Gateway may call the function, and only for this API: source_arn holds it to the API's own requests.
resource "aws_lambda_permission" "api" {
  statement_id  = "AllowAppApiInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.app.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.app.execution_arn}/*"
}
