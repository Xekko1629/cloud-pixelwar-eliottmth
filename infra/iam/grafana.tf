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

# Left over from Grafana on GKE (v2.2.0): the secret, its reader and the binding below are needed until
# infra/runners has removed that Grafana. To delete in a later change.
# Admin account of Grafana, as JSON: {"admin-user": "...", "admin-password": "..."}. Value added by hand.
resource "google_secret_manager_secret" "grafana_admin" {
  count = local.runners_count

  secret_id = "grafana-admin"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_iam_member" "external_secrets_grafana" {
  count = local.runners_count

  secret_id = google_secret_manager_secret.grafana_admin[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.external_secrets[0].member
}

# Lets the runners stack add the Workload Identity binding of Grafana, and nothing else
resource "google_service_account_iam_member" "deployer_manages_grafana" {
  count = local.runners_count

  service_account_id = google_service_account.grafana[0].name
  role               = google_project_iam_custom_role.deployer_iam_policy["serviceaccount"].name
  member             = google_service_account.deployer.member
}
