# Grafana (OBS-06): one dashboard on Cloud Monitoring and Managed Service for Prometheus, read in PromQL.
# No public address: kubectl port-forward (docs/observability.md). No storage: dashboard and data source
# are code, so a lost pod loses nothing. Alerts stay in Cloud Monitoring, which outlives the cluster.
# Off until the identity and the admin secret of infra/iam exist: see var.enable_grafana.

locals {
  grafana_count     = var.enable_grafana ? 1 : 0
  grafana_namespace = "monitoring"
  grafana_secret    = "grafana-admin"
}

data "google_service_account" "grafana" {
  count = local.grafana_count

  account_id = "grafana"
}

# Workload Identity: the Kubernetes service account of Grafana acts as the grafana GCP account
resource "google_service_account_iam_member" "grafana_workload_identity" {
  count = local.grafana_count

  service_account_id = data.google_service_account.grafana[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "serviceAccount:${var.project_id}.svc.id.goog[${local.grafana_namespace}/grafana]"
}

# Same chart as the GitHub App: SecretStore + ExternalSecret, one key per JSON field
resource "helm_release" "grafana_secret" {
  count = local.grafana_count

  name             = "grafana-secret"
  chart            = "${path.module}/charts/arc-github-secret"
  namespace        = local.grafana_namespace
  create_namespace = true

  values = [yamlencode({
    projectId           = var.project_id
    secretManagerSecret = "grafana-admin"
    kubernetesSecret    = local.grafana_secret
  })]

  depends_on = [helm_release.external_secrets]
}

resource "helm_release" "grafana" {
  count = local.grafana_count

  name       = "grafana"
  repository = "https://grafana-community.github.io/helm-charts"
  chart      = "grafana"
  version    = var.grafana_chart_version
  namespace  = local.grafana_namespace

  values = [
    templatefile("${path.module}/values/grafana-${var.environment}.yaml.tftpl", {
      gcp_service_account = data.google_service_account.grafana[0].email
      admin_secret        = local.grafana_secret
    }),
    yamlencode({ dashboards = { default = { pixelwar = { json = file("${path.module}/dashboards/pixelwar.json") } } } }),
  ]

  depends_on = [helm_release.grafana_secret, google_service_account_iam_member.grafana_workload_identity]
}
