variable "template_url" {
  type        = string
  description = "The release to install: the address of a CloudFormation template in the vendor's S3 bucket."

  validation {
    condition     = can(regex("^https://[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\\.s3\\.[a-z0-9-]+\\.amazonaws\\.com/[^\\s]+$", var.template_url))
    error_message = "template_url must be an https address of an S3 object: https://<bucket>.s3.<region>.amazonaws.com/<key>."
  }
}

variable "parameters" {
  # A map of strings. Nuon passes every input as text, so a JSON object in a string is accepted too.
  type        = any
  default     = {}
  description = "The release's parameters, as a map of strings (or the same map as JSON text)."

  validation {
    condition = (
      can(keys(try(jsondecode(var.parameters), var.parameters))) &&
      can({ for k, v in try(jsondecode(var.parameters), var.parameters) : k => tostring(v) })
    )
    error_message = "parameters must be a map of strings, or a JSON object whose values are strings."
  }
}

variable "stack_name" {
  type        = string
  description = "The release stack's name in the customer's account. The reader role is named after it."

  validation {
    # The reader role adds "-reader", and IAM allows 64 characters.
    condition     = can(regex("^[A-Za-z][-A-Za-z0-9]{0,56}$", var.stack_name))
    error_message = "stack_name must start with a letter and hold at most 57 letters, digits and hyphens."
  }
}

variable "reader_principal" {
  type        = string
  description = "The vendor's status job role ARN: the only principal the reader role lets in."

  validation {
    condition     = can(regex("^arn:aws[a-z-]*:iam::[0-9]{12}:role/[\\w+=,.@/-]{1,512}$", var.reader_principal))
    error_message = "reader_principal must be an IAM role ARN."
  }
}

variable "external_id" {
  type        = string
  description = "The external id the vendor's status job must present to assume the reader role."

  # Length apart from the pattern: Terraform's regex engine (RE2) refuses a repeat count over 1000, so a pattern with
  # {2,1224} never compiles and can() turns every value away (seen live 12-01, Nuon probe N1).
  validation {
    condition     = length(var.external_id) >= 2 && length(var.external_id) <= 1224 && can(regex("^[\\w+=,.@:/-]+$", var.external_id))
    error_message = "external_id must be 2 to 1224 letters, digits or + = , . @ : / - characters."
  }
}

variable "region" {
  type        = string
  description = "The AWS Region of the release stack."

  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]$", var.region))
    error_message = "region must be an AWS Region code, such as us-east-2."
  }
}
