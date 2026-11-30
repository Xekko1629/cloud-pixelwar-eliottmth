# Activity of the runners (FND-08): listener metrics in Managed Service for Prometheus, and one alert.

resource "helm_release" "arc_metrics" {
  name      = "arc-metrics"
  chart     = "${path.module}/charts/arc-metrics"
  namespace = local.arc_controller_namespace

  depends_on = [helm_release.arc_controller]
}

# A job assigned to a scale set is counted as running once its runner pod picks it up. The gap
# stays open when the pod cannot start: no node left in the pool, quota, image or GitHub App error.
# 10 minutes: a scale up from 0 nodes takes a few minutes and must not alert.
resource "google_monitoring_alert_policy" "runner_jobs_waiting" {
  display_name          = "Jobs en attente d'un runner (${var.environment})"
  combiner              = "OR"
  severity              = "WARNING"
  notification_channels = data.terraform_remote_state.foundation.outputs.alert_notification_channels

  conditions {
    display_name = "Jobs assignés sans runner depuis 10 minutes"

    condition_prometheus_query_language {
      # max: a replaced listener pod reports twice until its old series goes stale
      query               = "max by (name) (gha_assigned_jobs) - max by (name) (gha_running_jobs) > 0"
      duration            = "600s"
      evaluation_interval = "60s"
      # The metrics only exist once the first listener has been scraped
      disable_metric_validation = true
    }
  }

  documentation {
    mime_type = "text/markdown"
    subject   = "Pixel War ${var.environment} : jobs en attente d'un runner"
    content   = <<-EOT
      Des jobs GitHub Actions attendent un runner depuis plus de 10 minutes (scale set : label `name`).

      1. `kubectl get pods -n ${local.arc_runners_namespace}` puis `kubectl describe pod` : un pod `Pending` indique le nœud, le quota ou l'image en cause.
      2. Pool `runners` à son maximum : attendre la fin des jobs en cours, ou voir les quotas dans docs/gcp.md.
      3. Aucun pod : lire les logs du listener et du contrôleur dans `${local.arc_controller_namespace}`.

      En attendant, relancer le workflow avec `runner=ubuntu-latest` (docs/ci.md).
    EOT
  }

  user_labels = {
    environment = var.environment
  }

  depends_on = [helm_release.arc_metrics]
}
