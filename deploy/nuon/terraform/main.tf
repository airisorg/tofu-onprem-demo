# Shared notes as a Terraform module that Nuon runs in the customer's AWS account. It makes the same app as the
# CloudFormation template (../../cloudformation/template.mjs): a page and API in one Lambda function, and one
# DynamoDB table. The team-code secret is not made here: the customer's AWS admin typed the code into Nuon's setup
# stack, which keeps it in their Secrets Manager and hands this module its ARN.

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
  # -1 is the provider's "no reservation".
  reserved_concurrent_executions = var.max_concurrent_requests == 0 ? -1 : var.max_concurrent_requests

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

# A public web address: the app asks for the team code before it shows or changes any note. With NONE, the AWS
# provider adds both public permissions AWS has required since October 2025 (lambda:InvokeFunctionUrl, and
# lambda:InvokeFunction only through a Function URL), so they are not declared again here.
resource "aws_lambda_function_url" "app" {
  function_name      = aws_lambda_function.app.function_name
  authorization_type = "NONE"
}
