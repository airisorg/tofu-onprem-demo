# Tofu's wrapper for one vendor release: a reader role for the vendor's status job, then the release itself, installed
# byte for byte as one CloudFormation stack. The reader is made first and deleted last, so the vendor can read the
# stack for its whole life.

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

locals {
  reader_name    = "${var.stack_name}-reader"
  vendor_account = split(":", var.reader_principal)[4]
  parameters     = { for k, v in try(jsondecode(var.parameters), var.parameters) : k => tostring(v) }
}

resource "aws_iam_role" "reader" {
  name                 = local.reader_name
  description          = "Lets the vendor's status job read the ${var.stack_name} stack (Tofu demo)."
  max_session_duration = 3600

  # The vendor's account root, narrowed by aws:PrincipalArn, rather than the job role's ARN as the principal: IAM pins
  # a role principal to that role's unique id, so a re-created job role would lose access.
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { AWS = "arn:${data.aws_partition.current.partition}:iam::${local.vendor_account}:root" }
      Condition = {
        StringEquals = { "sts:ExternalId" = var.external_id }
        ArnEquals    = { "aws:PrincipalArn" = var.reader_principal }
      }
    }]
  })
}

resource "aws_iam_role_policy" "reader" {
  name = "read-own-stack"
  role = aws_iam_role.reader.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ReadOwnStack"
        Effect = "Allow"
        Action = [
          "cloudformation:DescribeStacks",
          "cloudformation:DescribeStackEvents",
          "cloudformation:DescribeStackResource",
          "cloudformation:DescribeStackResources",
          "cloudformation:ListStackResources",
        ]
        # The stack and the stacks nested in it, whose names start with its own.
        Resource = "arn:${data.aws_partition.current.partition}:cloudformation:${var.region}:${data.aws_caller_identity.current.account_id}:stack/${var.stack_name}*/*"
      },
      {
        Sid      = "FindAccessPortal"
        Effect   = "Allow"
        Action   = "sso:ListInstances"
        Resource = "*"
      },
    ]
  })
}

resource "aws_cloudformation_stack" "release" {
  name         = var.stack_name
  template_url = var.template_url
  parameters   = local.parameters
  capabilities = ["CAPABILITY_IAM", "CAPABILITY_NAMED_IAM", "CAPABILITY_AUTO_EXPAND"]

  # Each layer gives up before the one above it: CloudFormation at 50 minutes (it then rolls back in its own words),
  # Terraform at 55, Nuon's deploy at 60.
  timeout_in_minutes = 50

  timeouts {
    create = "55m"
    update = "55m"
    delete = "55m"
  }

  depends_on = [aws_iam_role.reader, aws_iam_role_policy.reader]
}
