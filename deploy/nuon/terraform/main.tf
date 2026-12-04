# Shared notes as a Terraform module that Nuon runs in the customer's AWS account: a page and API in one Lambda
# function, one DynamoDB table, an HTTP API whose stage throttles requests a second, and a Cognito user pool that signs
# staff in with a code it emails them through SES. Everything is named for the Nuon install, and every role the module
# makes is held to one permissions boundary that only the install's first deploy may create.

locals {
  name = "notes-${var.install_id}"
  # The function's own parts, by name, so the boundary below can name them before they exist.
  arn       = "arn:${data.aws_partition.current.partition}"
  where     = "${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}"
  log_group = "/aws/lambda/${local.name}-app"
  wait_logs = "/aws/lambda/${local.name}-sender-wait"
  # The address the sign-in codes come from. The install's setup stack makes it (deploy/nuon/cloudformation), so this
  # module names it by its address and never makes or deletes it.
  sender     = var.admin_email
  sender_arn = "${local.arn}:ses:${local.where}:identity/${var.admin_email}"
}

data "aws_partition" "current" {}
data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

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
  name              = local.log_group
  retention_in_days = 7
}

# ---- The roles' boundary ------------------------------------------------------------------------------------------

# The most any role this module makes may do: the app's logs, table and access-portal lookup, and the setup wait's
# logs and its read of the sign-in sender. Each role's own policy below grants a part of this; IAM grants only what both
# allow. Nuon's provision role may create this policy and its deprovision role may delete it, but no role may write a
# new version of it, and the module's roles may be made or changed only with it as their boundary
# (deploy/nuon/permissions/). So a later release cannot widen what the app may do: the change fails instead.
resource "aws_iam_policy" "boundary" {
  name        = "${local.name}-app-boundary"
  description = "Shared notes: the most the app's roles may do in this account"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "OwnLogs", Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = ["${local.arn}:logs:${local.where}:log-group:${local.log_group}:*", "${local.arn}:logs:${local.where}:log-group:${local.wait_logs}:*"] },
      { Sid = "OwnTable", Effect = "Allow", Action = ["dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"], Resource = "${local.arn}:dynamodb:${local.where}:table/${local.name}-notes" },
      { Sid = "AccessPortal", Effect = "Allow", Action = "sso:ListInstances", Resource = "*" },
      { Sid = "SenderStatus", Effect = "Allow", Action = "ses:GetEmailIdentity", Resource = "${local.arn}:ses:${local.where}:identity/*" },
    ]
  })
}

# ---- The app ------------------------------------------------------------------------------------------------------

resource "aws_iam_role" "app" {
  name                 = "${local.name}-app"
  description          = "Shared notes app: its own logs and its own table, and the AWS access portal its links go through"
  permissions_boundary = aws_iam_policy.boundary.arn
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

# The function may write its own logs, read and write its own table, and list the IAM Identity Center instances the
# account can see, to find the AWS access portal its console links go through. Nothing else: Cognito's sign-in calls
# take no AWS permission. ListInstances has no resource type, so AWS takes it only with Resource "*".
resource "aws_iam_role_policy" "app" {
  name = "notes-app"
  role = aws_iam_role.app.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "OwnLogs", Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.app.arn}:*" },
      { Sid = "OwnTable", Effect = "Allow", Action = ["dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"], Resource = aws_dynamodb_table.notes.arn },
      { Sid = "AccessPortal", Effect = "Allow", Action = "sso:ListInstances", Resource = "*" },
    ]
  })
}

resource "aws_lambda_function" "app" {
  function_name = "${local.name}-app"
  description   = "Shared notes"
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
      APP_VERSION         = var.app_version
      TEAM_NAME           = var.team_name
      TABLE_NAME          = aws_dynamodb_table.notes.name
      USER_POOL_ID        = aws_cognito_user_pool.staff.id
      USER_POOL_CLIENT_ID = aws_cognito_user_pool_client.page.id
    }
  }

  # The log group first, so Lambda never makes one without a retention period.
  depends_on = [aws_cloudwatch_log_group.app, aws_iam_role_policy.app]
}

# ---- Staff sign-in ------------------------------------------------------------------------------------------------

# The address SES sends the sign-in codes from is the AWS admin's. The setup stack makes it, which has AWS email that
# address a link while the admin is still in the AWS console; SES sends nothing from it until someone opens that link.
# Deleting the setup stack deletes it.
#
# The wait for that link. Cognito refuses to make a pool that would send from an unconfirmed address, so the pool waits
# for a function that checks the sender every 10 seconds. One run lasts at most Lambda's 15 minutes, so the module runs
# it three times in a row, about 43 minutes in all, inside Nuon's hour for a deploy. Each run returns at once when the
# address is confirmed, as it usually is by now; the last one fails with a plain reason if it never is. It runs only on
# the first deploy.
resource "aws_cloudwatch_log_group" "sender_wait" {
  name              = local.wait_logs
  retention_in_days = 7
}

resource "aws_iam_role" "sender_wait" {
  name                 = "${local.name}-sender-wait"
  description          = "Shared notes setup: checks that the sign-in sender is confirmed, and writes its own logs"
  permissions_boundary = aws_iam_policy.boundary.arn
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "sender_wait" {
  name = "sender-wait"
  role = aws_iam_role.sender_wait.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "OwnLogs", Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.sender_wait.arn}:*" },
      { Sid = "OwnSender", Effect = "Allow", Action = "ses:GetEmailIdentity", Resource = local.sender_arn },
    ]
  })
}

resource "aws_lambda_function" "sender_wait" {
  function_name    = "${local.name}-sender-wait"
  description      = "Shared notes setup: waits until the sign-in sender is confirmed"
  role             = aws_iam_role.sender_wait.arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  filename         = "${path.module}/sender-wait.zip"
  source_code_hash = filebase64sha256("${path.module}/sender-wait.zip")
  memory_size      = 128
  timeout          = 900

  logging_config {
    log_format            = "JSON"
    application_log_level = "INFO"
    system_log_level      = "WARN"
    log_group             = aws_cloudwatch_log_group.sender_wait.name
  }

  depends_on = [aws_cloudwatch_log_group.sender_wait, aws_iam_role_policy.sender_wait]
}

resource "aws_lambda_invocation" "sender_wait_1" {
  function_name = aws_lambda_function.sender_wait.function_name
  input         = jsonencode({ identity = local.sender, last = false })
}

resource "aws_lambda_invocation" "sender_wait_2" {
  function_name = aws_lambda_function.sender_wait.function_name
  input         = jsonencode({ identity = local.sender, last = false })
  depends_on    = [aws_lambda_invocation.sender_wait_1]
}

resource "aws_lambda_invocation" "sender_wait_3" {
  function_name = aws_lambda_function.sender_wait.function_name
  input         = jsonencode({ identity = local.sender, last = true })
  depends_on    = [aws_lambda_invocation.sender_wait_2]
}

# Who may sign in: a Cognito user pool on the Essentials plan, which choice-based sign-in needs. Staff sign in with a
# code Cognito emails them (EMAIL_OTP). PASSWORD stays in the list, as Cognito's choice-based sign-in keeps it, but
# nobody is given a password, and only an admin can reset one. Only an admin adds people: nobody signs themselves up.
# Removing the install deletes the pool and everyone in it.
resource "aws_cognito_user_pool" "staff" {
  name                     = "${local.name}-staff"
  user_pool_tier           = "ESSENTIALS"
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]
  deletion_protection      = "INACTIVE"

  username_configuration {
    case_sensitive = false
  }

  user_attribute_update_settings {
    attributes_require_verification_before_update = ["email"]
  }

  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "admin_only"
      priority = 1
    }
  }

  sign_in_policy {
    allowed_first_auth_factors = ["PASSWORD", "EMAIL_OTP"]
  }

  # Emailed codes need SES: Cognito's own sender cannot send them. Cognito sends through SES in this account, from the
  # admin's confirmed address, and makes its own service-linked role in the account to do so. While the account is in
  # SES's sandbox, SES sends only to confirmed addresses, until AWS gives the account production access.
  email_configuration {
    email_sending_account = "DEVELOPER"
    source_arn            = local.sender_arn
    from_email_address    = "Shared notes <${var.admin_email}>"
  }

  # Only once the AWS admin has opened the link AWS emailed them.
  depends_on = [aws_lambda_invocation.sender_wait_3]
}

# The notes page's own client of the pool. The function signs people in with it by emailed code (USER_AUTH) and renews
# their access (REFRESH_TOKEN_AUTH); nothing else. It keeps no secret: there would be nowhere to keep one but the
# function's settings. It answers an address with no sign-in as it answers a wrong one, revokes a refresh token on
# sign-out, keeps a sign-in open 10 minutes for its code, and its access tokens last an hour.
resource "aws_cognito_user_pool_client" "page" {
  name                          = "notes-page"
  user_pool_id                  = aws_cognito_user_pool.staff.id
  generate_secret               = false
  explicit_auth_flows           = ["ALLOW_USER_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]
  prevent_user_existence_errors = "ENABLED"
  enable_token_revocation       = true
  auth_session_validity         = 10
  access_token_validity         = 60
  id_token_validity             = 60
  refresh_token_validity        = 30

  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }
}

# The AWS admin, made ahead with their address already confirmed, so they can sign in at once with an emailed code.
# Cognito sends them no invitation and gives them no password.
resource "aws_cognito_user" "admin" {
  user_pool_id   = aws_cognito_user_pool.staff.id
  username       = var.admin_email
  message_action = "SUPPRESS"
  attributes = {
    email          = var.admin_email
    email_verified = "true"
  }
}

# ---- The web address ----------------------------------------------------------------------------------------------

# An HTTP API, API Gateway's cheapest kind, that hands every request to the function as it comes (payload format 2.0)
# and sends back the function's answer. Anyone may call it; the app asks for a Cognito sign-in before it shows or
# changes any note.
resource "aws_apigatewayv2_api" "app" {
  name          = "${local.name}-app"
  description   = "Shared notes: the notes page and its API"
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

  # The stage's first deployment holds the route.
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
