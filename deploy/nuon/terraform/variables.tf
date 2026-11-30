# What Nuon passes to Shared notes' module for one customer's install. No variable holds a secret: the team code
# stays in the customer's Secrets Manager, and the module gets only its ARN.

variable "install_id" {
  type        = string
  description = "Nuon's id for this customer's install. It names everything the module makes."

  validation {
    condition     = can(regex("^[a-z0-9]{1,40}$", var.install_id))
    error_message = "install_id must be 1 to 40 lowercase letters and digits, as Nuon makes them."
  }
}

variable "region" {
  type        = string
  description = "The customer's AWS Region, from Nuon's setup stack."
}

variable "team_name" {
  type        = string
  default     = "Our team"
  description = "Shown at the top of the notes page."

  validation {
    condition     = can(regex("^[A-Za-z0-9 ._-]{1,40}$", var.team_name))
    error_message = "team_name must be 1 to 40 letters, digits, spaces, dots, underscores or hyphens."
  }
}

variable "max_concurrent_requests" {
  type        = number
  default     = 3
  description = "The most requests a second the notes page's API lets through: AWS asks faster ones to wait, and the page tries again. 0 means no throttle of its own: the account's own limits apply. The name is older than the throttle; Nuon's app config and existing installs keep using it."

  validation {
    condition     = var.max_concurrent_requests >= 0 && var.max_concurrent_requests <= 10 && floor(var.max_concurrent_requests) == var.max_concurrent_requests
    error_message = "max_concurrent_requests must be a whole number from 0 to 10."
  }
}

variable "team_code_secret_arn" {
  type        = string
  description = "The Secrets Manager secret holding the team code the customer's AWS admin typed into Nuon's setup stack. The module reads nothing from it; the app does, at run time."

  validation {
    condition     = can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$", var.team_code_secret_arn))
    error_message = "team_code_secret_arn must be one Secrets Manager secret's ARN, ending in its name: never a wildcard, which would let the app read every secret in the Region."
  }
}

variable "app_version" {
  type        = string
  description = "The Shared notes version to run, such as v1 or v2. The page shows it, and search turns on from v2."

  validation {
    condition     = can(regex("^v[0-9]+$", var.app_version))
    error_message = "app_version must look like v1, v2 and so on."
  }
}
