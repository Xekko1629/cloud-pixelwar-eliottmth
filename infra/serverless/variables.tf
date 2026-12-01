variable "project_id" {
  description = "GCP project ID"
  type        = string
}

variable "region" {
  description = "Default GCP region"
  type        = string
  default     = "europe-west1"
}

variable "environment" {
  description = "Deployment environment"
  type        = string

  validation {
    condition     = contains(["dev", "prd"], var.environment)
    error_message = "Environment must be dev or prd."
  }
}

variable "enable_discord_hello" {
  description = "Enable the temporary signed Discord callback probe in dev only; has no effect in prd"
  type        = bool
  default     = false
}

variable "discord_hello_public_key_version" {
  description = "Explicit Secret Manager version of discord-public-key used by the dev probe"
  type        = string
  default     = "1"

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.discord_hello_public_key_version))
    error_message = "Select an explicit numeric secret version, not latest."
  }
}

variable "enable_discord_pipeline" {
  description = "Create the Discord proxy, its workers and Pub/Sub topics (dev and prd); does not route Gateway traffic"
  type        = bool
  default     = false
}

variable "use_discord_proxy" {
  description = "Explicit Gateway backend selection, independent of resource creation; requires pipeline and authenticated delivery"
  type        = bool
  default     = false
}

variable "enable_discord_delivery" {
  description = "Enable authenticated push and forwarding IAM only after the invoker exists and its scoped CI permissions have been applied"
  type        = bool
  default     = false
}

variable "discord_proxy_public_key_version" {
  description = "Explicit numeric Secret Manager version of discord-public-key for the proxy"
  type        = string
  default     = "1"

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.discord_proxy_public_key_version))
    error_message = "Select an explicit numeric secret version, not latest."
  }
}

variable "discord_application_id_version" {
  description = "Explicit numeric Secret Manager version of discord-application-id for the proxy and workers"
  type        = string
  default     = "1"

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.discord_application_id_version))
    error_message = "Select an explicit numeric secret version, not latest."
  }
}

variable "admin_allowlist_version" {
  description = "Explicit numeric Secret Manager version of admin-allowlist ({\"user_ids\": [], \"role_ids\": []}) for the command-worker"
  type        = string
  default     = "1"

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.admin_allowlist_version))
    error_message = "Select an explicit numeric secret version, not latest."
  }
}

variable "enable_web_api" {
  description = "Deploy the web-proxy and tile-reader and export them to the gateway (needs the /draw pipeline and its delivery)"
  type        = bool
  default     = false
}

variable "snapshot_retention_days" {
  description = "Age in days after which /snapshot images are deleted; a V4 signed URL lives 7 days at most"
  type        = number
  default     = 7

  validation {
    condition     = var.snapshot_retention_days >= 1 && var.snapshot_retention_days <= 30 && floor(var.snapshot_retention_days) == var.snapshot_retention_days
    error_message = "Keep snapshots between 1 and 30 whole days."
  }
}

variable "firestore_deletion_protection" {
  description = "Refuse the deletion of the Firestore database (destroy then fails); false keeps destroy fully automatic"
  type        = bool
  default     = false
}

variable "enable_auth_proxy" {
  description = "Deploy the auth-proxy (Discord login and session JWTs) and publish its routes on the gateway"
  type        = bool
  default     = false
}

variable "discord_oauth_client_secret_version" {
  description = "Explicit numeric Secret Manager version of discord-oauth-client-secret for the auth-proxy"
  type        = string
  default     = "1"

  validation {
    condition     = can(regex("^[1-9][0-9]*$", var.discord_oauth_client_secret_version))
    error_message = "Select an explicit numeric secret version, not latest."
  }
}

variable "enable_realtime" {
  description = "Security Rules and browser API key of the Firestore listeners of the frontend (ADR-0015); needs the firebaserules and apikeys APIs of infra/iam"
  type        = bool
  default     = false
}

variable "realtime_extra_referrers" {
  description = "Extra pages allowed to use the browser API key besides the frontend, e.g. a local Vite server in dev"
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for referrer in var.realtime_extra_referrers : can(regex("^(https://[a-z0-9.-]+|http://(localhost|127[.]0[.]0[.]1)(:[0-9]+)?)/[*]$", referrer))])
    error_message = "Each referrer is https://<host>/* or a local http://localhost:<port>/*."
  }
}

variable "enable_overview" {
  description = "Far-view pyramid (DATA-05c): overview-worker, its Cloud Scheduler tick and the signed URLs of the tile-reader; needs the web API and the /draw delivery"
  type        = bool
  default     = false
}

variable "overview_schedule" {
  description = "Cron schedule of the overview-tick job (UTC)"
  type        = string
  default     = "* * * * *"
}

variable "enable_draw_shards" {
  description = "draw-shards experiment (plan of 01/12/2026): topic pixel-draw-web, one draw-shard service and its subscription; dev only, needs the /draw delivery"
  type        = bool
  default     = false
}

variable "draw_shard_count" {
  description = "draw-shards experiment: number of shards N (one service and one filtered subscription each); changing it moves regions between shards and recreates subscriptions"
  type        = number
  default     = 4

  validation {
    condition     = var.draw_shard_count >= 1 && var.draw_shard_count <= 8 && floor(var.draw_shard_count) == var.draw_shard_count
    error_message = "draw_shard_count must be an integer from 1 to 8 (plan of 01/12/2026)."
  }
}

variable "draw_worker_max_instances" {
  description = "Instance ceiling of draw-worker: about 10 pixels per second each (dev, 27/11); cost is per pixel, the ceiling bounds the worst hour"
  type        = number
  default     = 5

  validation {
    condition     = var.draw_worker_max_instances >= 1 && var.draw_worker_max_instances <= 10 && floor(var.draw_worker_max_instances) == var.draw_worker_max_instances
    error_message = "draw_worker_max_instances must be an integer from 1 to 10; above 10, raise the budget first."
  }
}

variable "state_bucket" {
  description = "Environment state bucket, holding the infra/foundation state (alert channels)"
  type        = string
}
