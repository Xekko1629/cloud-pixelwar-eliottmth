mock_provider "google" {
  mock_data "google_service_account" {
    defaults = {
      name  = "projects/pixelwar-test/serviceAccounts/grafana@pixelwar-test.iam.gserviceaccount.com"
      email = "grafana@pixelwar-test.iam.gserviceaccount.com"
    }
  }
  # The helm provider decodes the CA of the cluster
  mock_data "google_container_cluster" {
    defaults = {
      endpoint    = "192.0.2.1"
      master_auth = [{ cluster_ca_certificate = "dGVzdA==" }]
    }
  }
}
mock_provider "helm" {}
mock_provider "github" {}

variables {
  project_id   = "pixelwar-test"
  environment  = "prd"
  state_bucket = "pixelwar-test-tfstate"
}

override_data {
  target = data.terraform_remote_state.foundation
  values = {
    outputs = {
      cluster_name                = "pixelwar-prd"
      cluster_location            = "europe-west1-b"
      alert_notification_channels = ["projects/pixelwar-test/notificationChannels/123"]
    }
  }
}

run "off_by_default" {
  command = plan

  assert {
    condition     = length(helm_release.grafana) == 0 && length(helm_release.grafana_secret) == 0
    error_message = "Grafana waits for its identity and admin secret (enable_grafana)."
  }
}

run "grafana_is_private_and_keyless" {
  command = plan

  variables {
    enable_grafana = true
  }

  assert {
    condition = (
      google_service_account_iam_member.grafana_workload_identity[0].role == "roles/iam.workloadIdentityUser" &&
      google_service_account_iam_member.grafana_workload_identity[0].member == "serviceAccount:pixelwar-test.svc.id.goog[monitoring/grafana]" &&
      yamldecode(helm_release.grafana[0].values[0]).serviceAccount.annotations["iam.gke.io/gcp-service-account"] == "grafana@pixelwar-test.iam.gserviceaccount.com" &&
      yamldecode(helm_release.grafana[0].values[0]).datasources["datasources.yaml"].datasources[0].jsonData.authenticationType == "gce"
    )
    error_message = "Grafana reads Cloud Monitoring with Workload Identity, without a key."
  }

  assert {
    condition = (
      yamldecode(helm_release.grafana[0].values[0]).service.type == "ClusterIP" &&
      !yamldecode(helm_release.grafana[0].values[0])["grafana.ini"]["auth.anonymous"].enabled &&
      yamldecode(helm_release.grafana[0].values[0]).admin.existingSecret == "grafana-admin"
    )
    error_message = "No public address, no anonymous access, admin account from Secret Manager."
  }
}

run "dashboard_is_provisioned" {
  command = plan

  variables {
    enable_grafana = true
  }

  assert {
    condition = length([
      for panel in jsondecode(yamldecode(helm_release.grafana[0].values[1]).dashboards.default.pixelwar.json).panels :
      panel if panel.type != "row"
    ]) == 8
    error_message = "One dashboard, eight panels: keep it short."
  }

  assert {
    condition = alltrue(flatten([
      for panel in jsondecode(yamldecode(helm_release.grafana[0].values[1]).dashboards.default.pixelwar.json).panels : [
        for target in try(panel.targets, []) :
        target.datasource.uid == yamldecode(helm_release.grafana[0].values[0]).datasources["datasources.yaml"].datasources[0].uid &&
        target.promQLQuery.projectName != "" && target.promQLQuery.step != ""
      ]
    ]))
    error_message = "Every query uses the provisioned data source and names its project and step."
  }

  # Plugin 12.6.7, bundled with Grafana 13.3.2, takes a query holding only promQLQuery for a legacy one and
  # panics on it. Its editor always sends timeSeriesList too: keep it until the bundled plugin is fixed.
  assert {
    condition = alltrue(flatten([
      for panel in jsondecode(yamldecode(helm_release.grafana[0].values[1]).dashboards.default.pixelwar.json).panels : [
        for target in try(panel.targets, []) : can(target.timeSeriesList.projectName)
      ]
    ]))
    error_message = "A PromQL query without timeSeriesList crashes the bundled Cloud Monitoring plugin."
  }
}
