terraform {
  # Nuon runs the module with the Terraform version its app config names (1.11.4).
  required_version = ">= 1.11.0"

  required_providers {
    aws = {
      source = "hashicorp/aws"
      # The newest release on 2026-11-30 (registry.terraform.io/providers/hashicorp/aws), pinned exactly.
      version = "6.74.0"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      "tofu-demo"       = "nuon-wrapper"
      "tofu-demo-stack" = var.stack_name
    }
  }
}
