# Grafana (OBS-06) on Cloud Run: one dashboard on Cloud Monitoring and Managed Service for Prometheus,
# read in PromQL. Its own stack and state: it does not depend on the runners cluster.
#
# Access: Identity-Aware Proxy, then nothing. No allUsers (SEC-01): the only invoker is the IAP agent,
# and the people let through are listed in infra/access. Behind IAP everybody is an anonymous Viewer:
# no password, no admin account, no login form.
#
# No storage: dashboard and data source come from this code, so an instance can stop at any time.
# Alerts stay in Cloud Monitoring.

locals {
  labels = {
    project     = "pixelwar"
    environment = var.environment
    managed_by  = "terraform"
  }

  service_name = "grafana"
  port         = 3000
  # Deterministic Cloud Run URL
  url = "https://${local.service_name}-${data.google_project.current.number}.${var.region}.run.app"

  # In memory: the container file system is the only writable place, lost with the instance
  home = "/tmp/grafana"

  datasources = yamlencode({
    apiVersion = 1
    datasources = [{
      name      = "Cloud Monitoring"
      uid       = "cloud-monitoring"
      type      = "stackdriver"
      access    = "proxy"
      isDefault = true
      editable  = false
      # Token of the service identity (metadata server), no key
      jsonData = { authenticationType = "gce", universeDomain = "googleapis.com" }
    }]
  })

  dashboard_providers = yamlencode({
    apiVersion = 1
    providers = [{
      name           = "default"
      type           = "file"
      allowUiUpdates = false
      options        = { path = "${local.home}/dashboards" }
    }]
  })

  # The image reads files, Cloud Run gives variables: write them, then start Grafana as the image does.
  # A change of any of them is a new revision.
  start = <<-EOT
    set -eu
    mkdir -p "$GF_PATHS_DATA" ${local.home}/dashboards
    for kind in datasources dashboards plugins alerting; do mkdir -p "$GF_PATHS_PROVISIONING/$kind"; done
    printf '%s' "$PIXELWAR_DATASOURCES" > "$GF_PATHS_PROVISIONING/datasources/pixelwar.yaml"
    printf '%s' "$PIXELWAR_DASHBOARD_PROVIDERS" > "$GF_PATHS_PROVISIONING/dashboards/pixelwar.yaml"
    printf '%s' "$PIXELWAR_DASHBOARD" > ${local.home}/dashboards/pixelwar.json
    exec /run.sh
  EOT

  env = {
    PIXELWAR_DATASOURCES         = local.datasources
    PIXELWAR_DASHBOARD_PROVIDERS = local.dashboard_providers
    PIXELWAR_DASHBOARD           = jsonencode(jsondecode(file("${path.module}/dashboards/pixelwar.json")))

    GF_PATHS_DATA                  = "${local.home}/data"
    GF_PATHS_PLUGINS               = "${local.home}/plugins"
    GF_PATHS_PROVISIONING          = "${local.home}/provisioning"
    GF_UNIFIED_STORAGE_INDEX_PATH  = "${local.home}/search"
    GF_SERVER_HTTP_PORT            = tostring(local.port)
    GF_SERVER_ROOT_URL             = local.url
    GF_SECURITY_COOKIE_SECURE      = "true"
    GF_PLUGINS_PREINSTALL_DISABLED = "true" # only what the image bundles, nothing downloaded at startup

    # IAP has already identified the visitor
    GF_AUTH_ANONYMOUS_ENABLED                  = "true"
    GF_AUTH_ANONYMOUS_ORG_ROLE                 = "Viewer"
    GF_AUTH_DISABLE_LOGIN_FORM                 = "true"
    GF_AUTH_BASIC_ENABLED                      = "false"
    GF_SECURITY_DISABLE_INITIAL_ADMIN_CREATION = "true"

    # Grafana Live holds a WebSocket per tab, billed by Cloud Run as long as it is open
    GF_LIVE_MAX_CONNECTIONS = "0"
    # CPU only during requests: nothing may run in the background
    GF_UNIFIED_ALERTING_ENABLED           = "false"
    GF_ANALYTICS_REPORTING_ENABLED        = "false"
    GF_ANALYTICS_CHECK_FOR_UPDATES        = "false"
    GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES = "false"
    GF_SNAPSHOTS_EXTERNAL_ENABLED         = "false"
  }
}

data "google_project" "current" {
  project_id = var.project_id
}

# Created by infra/iam with monitoring.viewer on both projects
data "google_service_account" "grafana" {
  account_id = "grafana"
}

resource "google_cloud_run_v2_service" "grafana" {
  project             = var.project_id
  name                = local.service_name
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  iap_enabled         = true
  deletion_protection = false

  template {
    service_account                  = data.google_service_account.grafana.email
    max_instance_request_concurrency = 80
    timeout                          = "60s"

    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }

    containers {
      image   = var.image
      command = ["/bin/sh", "-c"]
      args    = [local.start]

      ports {
        container_port = local.port
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "1Gi" # about 490 MiB once started, files included
        }
        cpu_idle          = true
        startup_cpu_boost = true
      }

      startup_probe {
        http_get {
          path = "/api/health"
        }
        period_seconds    = 2
        timeout_seconds   = 2
        failure_threshold = 60
      }

      dynamic "env" {
        for_each = local.env

        content {
          name  = env.key
          value = env.value
        }
      }
    }
  }
}

# IAP calls the service with its own agent (created by infra/iam), after checking the visitor
resource "google_cloud_run_v2_service_iam_member" "iap" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.grafana.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-iap.iam.gserviceaccount.com"
}

output "grafana_url" {
  description = "HTTPS URL of Grafana, behind Identity-Aware Proxy"
  value       = "${local.url}/d/pixelwar"
}
