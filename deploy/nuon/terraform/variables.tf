# What Nuon passes to Shared notes' module for one customer's install, from the install's inputs. No variable holds a
# secret.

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

variable "admin_email" {
  type        = string
  description = "The AWS admin's work email. They sign in to the notes page with it first, and the team's sign-in codes come from it once they open the link AWS emails it during the first deploy."

  # Three bounded runs and no repeated group, so a long value is checked at once.
  validation {
    condition     = can(regex("^[A-Za-z0-9._%+'-]{1,64}@[A-Za-z0-9.-]{1,189}\\.[A-Za-z]{2,24}$", var.admin_email))
    error_message = "admin_email must be one plain email address, such as it-admin@example.com."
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
