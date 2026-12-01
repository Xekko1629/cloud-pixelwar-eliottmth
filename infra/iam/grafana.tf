# Grafana (OBS-06) runs on Cloud Run in prd (infra/grafana) and only reads metrics, in prd and in dev.

# IAP protects the Grafana service. Its agent must exist before infra/grafana makes it the only invoker.
resource "google_project_service_identity" "iap" {
  provider = google-beta
  count    = local.runners_count

  project = var.project_id
  service = google_project_service.apis["iap.googleapis.com"].service
}

locals {
  # Its own account in prd, the prd account elsewhere (var.grafana_service_account)
  grafana_member = (
    var.enable_runners ? one(google_service_account.grafana[*].member) :
    var.grafana_service_account == null ? null : "serviceAccount:${var.grafana_service_account}"
  )
}

resource "google_service_account" "grafana" {
  count = local.runners_count

  account_id   = "grafana"
  display_name = "Grafana, reads Cloud Monitoring"

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "grafana_monitoring_viewer" {
  count = var.enable_runners || var.grafana_service_account != null ? 1 : 0

  project = var.project_id
  role    = "roles/monitoring.viewer"
  member  = local.grafana_member
}
