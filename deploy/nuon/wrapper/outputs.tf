output "reader_role_arn" {
  description = "The role the vendor's status job assumes, with the external id, to read the release stack."
  value       = aws_iam_role.reader.arn
}

output "stack_id" {
  description = "The release stack's id."
  value       = aws_cloudformation_stack.release.id
}

output "stack_outputs" {
  description = "The release stack's outputs, as CloudFormation gives them."
  value       = aws_cloudformation_stack.release.outputs
}
