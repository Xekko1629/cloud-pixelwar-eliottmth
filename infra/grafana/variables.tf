variable "project_id" {
  description = "GCP project of the Grafana service"
  type        = string
}

variable "environment" {
  description = "Environment name; a single Grafana, in prd, reads the metrics of both projects"
  type        = string

  validation {
    condition     = var.environment == "prd"
    error_message = "Grafana only exists in prd."
  }
}

variable "region" {
  description = "Region of the Cloud Run service"
  type        = string
  default     = "europe-west1"
}

variable "image" {
  description = "Official Grafana image, by digest (default: grafana/grafana:13.3.2)"
  type        = string
  default     = "docker.io/grafana/grafana@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101"

  validation {
    condition     = can(regex("^docker[.]io/grafana/grafana@sha256:[a-f0-9]{64}$", var.image))
    error_message = "Reference the official Grafana image by digest (@sha256:...), never by tag."
  }
}
