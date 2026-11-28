# The Terraform and AWS provider versions for Shared notes' module, and the provider Nuon runs it with in the
# customer's account.

terraform {
  required_version = ">= 1.5.0"

  required_providers {
    aws = {
      source = "hashicorp/aws"
      # A NONE Function URL's second public permission (lambda:InvokeFunction through a Function URL only) arrived in
      # 6.28.0, and DynamoDB's on-demand maximum throughput and backup period are both older; 6.50.0 covers all three.
      version = ">= 6.50.0, < 7.0.0"
    }
  }
}

provider "aws" {
  region = var.region

  # Every resource carries the Nuon install it belongs to, so the customer can find all of it in their account.
  default_tags {
    tags = {
      "install.nuon.co/id" = var.install_id
      "app"                = "shared-notes"
    }
  }
}
