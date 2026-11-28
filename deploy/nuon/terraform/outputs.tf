# What Shared notes' module reports back through Nuon. Nuon keeps outputs where the vendor can read them, so no output
# holds a secret: the team code's address, never the code.

output "app_url" {
  description = "The notes page. The team opens it and enters the team code."
  value       = aws_lambda_function_url.app.function_url
}

output "version" {
  description = "The Shared notes version this install runs."
  value       = var.app_version
}

output "notes_table" {
  description = "The DynamoDB table that holds the notes."
  value       = aws_dynamodb_table.notes.name
}

output "team_code_secret_arn" {
  description = "The Secrets Manager secret that holds the team code."
  value       = var.team_code_secret_arn
}

output "region" {
  description = "The AWS Region this install runs in."
  value       = var.region
}

# What this module runs in the customer's account, named with CloudFormation's type names so Tofu lists both ways of
# shipping the same way. Ids and names only: no secret, no address with a key in it.
output "resources_json" {
  description = "The resources this module runs, as a JSON list of { type, id }."
  value = jsonencode([
    { type = "AWS::DynamoDB::Table", id = aws_dynamodb_table.notes.name },
    { type = "AWS::Logs::LogGroup", id = aws_cloudwatch_log_group.app.name },
    { type = "AWS::IAM::Role", id = aws_iam_role.app.name },
    { type = "AWS::Lambda::Function", id = aws_lambda_function.app.function_name },
    { type = "AWS::Lambda::Url", id = aws_lambda_function_url.app.function_name },
  ])
}
