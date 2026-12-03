# What Shared notes' module reports back through Nuon. Nuon keeps outputs where the vendor can read them, so no output
# holds a secret or a note: ids, names and the page's address only.

output "app_url" {
  description = "The notes page. The AWS admin opens it first and signs in with their email."
  value       = aws_apigatewayv2_api.app.api_endpoint
}

output "version" {
  description = "The Shared notes version this install runs."
  value       = var.app_version
}

output "user_pool_id" {
  description = "The Cognito user pool of who may sign in. The AWS admin adds colleagues to it."
  value       = aws_cognito_user_pool.staff.id
}

output "notes_table" {
  description = "The DynamoDB table that holds the notes."
  value       = aws_dynamodb_table.notes.name
}

output "region" {
  description = "The AWS Region this install runs in."
  value       = var.region
}

# What this module runs in the customer's account, named with CloudFormation's type names, which AWS's console and
# most tools know. Ids and names only: no secret, no address with a key in it.
output "resources_json" {
  description = "The resources this module runs, as a JSON list of { type, id }."
  value = jsonencode([
    { type = "AWS::DynamoDB::Table", id = aws_dynamodb_table.notes.name },
    { type = "AWS::Logs::LogGroup", id = aws_cloudwatch_log_group.app.name },
    { type = "AWS::IAM::ManagedPolicy", id = aws_iam_policy.boundary.name },
    { type = "AWS::IAM::Role", id = aws_iam_role.app.name },
    { type = "AWS::Lambda::Function", id = aws_lambda_function.app.function_name },
    { type = "AWS::SES::EmailIdentity", id = aws_sesv2_email_identity.sender.email_identity },
    { type = "AWS::Logs::LogGroup", id = aws_cloudwatch_log_group.sender_wait.name },
    { type = "AWS::IAM::Role", id = aws_iam_role.sender_wait.name },
    { type = "AWS::Lambda::Function", id = aws_lambda_function.sender_wait.function_name },
    { type = "AWS::Cognito::UserPool", id = aws_cognito_user_pool.staff.id },
    { type = "AWS::Cognito::UserPoolClient", id = aws_cognito_user_pool_client.page.id },
    { type = "AWS::ApiGatewayV2::Api", id = aws_apigatewayv2_api.app.id },
  ])
}
