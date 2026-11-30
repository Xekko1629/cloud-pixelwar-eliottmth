mock_provider "google" {
  mock_data "google_project" {
    defaults = { number = "123456789012" }
  }
  mock_data "google_service_account" {
    defaults = { email = "grafana@pixelwar-test.iam.gserviceaccount.com" }
  }
}

variables {
  project_id  = "pixelwar-test"
  environment = "prd"
}

run "only_iap_reaches_grafana" {
  command = plan

  assert {
    condition     = google_cloud_run_v2_service.grafana.iap_enabled
    error_message = "Identity-Aware Proxy protects Grafana."
  }

  assert {
    condition = (
      google_cloud_run_v2_service_iam_member.iap.role == "roles/run.invoker" &&
      google_cloud_run_v2_service_iam_member.iap.member == "serviceAccount:service-123456789012@gcp-sa-iap.iam.gserviceaccount.com"
    )
    error_message = "The IAP agent is the only invoker: never allUsers (SEC-01)."
  }
}

run "no_account_behind_iap" {
  command = plan

  assert {
    condition = (
      local.env.GF_AUTH_ANONYMOUS_ORG_ROLE == "Viewer" &&
      local.env.GF_AUTH_DISABLE_LOGIN_FORM == "true" &&
      local.env.GF_AUTH_BASIC_ENABLED == "false" &&
      local.env.GF_SECURITY_DISABLE_INITIAL_ADMIN_CREATION == "true"
    )
    error_message = "Visitors are read-only viewers, and the default admin account does not exist."
  }
}

run "costs_nothing_when_unused" {
  command = plan

  assert {
    condition = (
      google_cloud_run_v2_service.grafana.template[0].scaling[0].min_instance_count == 0 &&
      google_cloud_run_v2_service.grafana.template[0].scaling[0].max_instance_count == 1 &&
      google_cloud_run_v2_service.grafana.template[0].containers[0].resources[0].cpu_idle &&
      local.env.GF_LIVE_MAX_CONNECTIONS == "0"
    )
    error_message = "Scale to zero, CPU only during requests, no WebSocket kept open by Grafana Live."
  }
}

run "own_identity_without_key" {
  command = plan

  assert {
    condition = (
      google_cloud_run_v2_service.grafana.template[0].service_account == "grafana@pixelwar-test.iam.gserviceaccount.com" &&
      yamldecode(local.datasources).datasources[0].jsonData.authenticationType == "gce"
    )
    error_message = "Grafana reads Cloud Monitoring with its own identity, without a key."
  }
}

run "dashboard_is_provisioned" {
  command = plan

  assert {
    condition     = length([for panel in jsondecode(local.env.PIXELWAR_DASHBOARD).panels : panel if panel.type != "row"]) == 8
    error_message = "One dashboard, eight panels: keep it short."
  }

  assert {
    condition     = length(local.env.PIXELWAR_DASHBOARD) < 32000
    error_message = "A Cloud Run environment variable is limited to 32 KiB."
  }

  assert {
    condition = alltrue(flatten([
      for panel in jsondecode(local.env.PIXELWAR_DASHBOARD).panels : [
        for target in try(panel.targets, []) :
        target.datasource.uid == yamldecode(local.datasources).datasources[0].uid &&
        target.promQLQuery.projectName != "" && target.promQLQuery.step != ""
      ]
    ]))
    error_message = "Every query uses the provisioned data source and names its project and step."
  }

  # Plugin 12.6.7, bundled with Grafana 13.3.2, takes a query holding only promQLQuery for a legacy one and
  # panics on it. Its editor always sends timeSeriesList too: keep it until the bundled plugin is fixed.
  assert {
    condition = alltrue(flatten([
      for panel in jsondecode(local.env.PIXELWAR_DASHBOARD).panels : [
        for target in try(panel.targets, []) : can(target.timeSeriesList.projectName)
      ]
    ]))
    error_message = "A PromQL query without timeSeriesList crashes the bundled Cloud Monitoring plugin."
  }
}

run "prd_only" {
  command = plan

  variables {
    environment = "dev"
  }

  expect_failures = [var.environment]
}

run "image_by_digest" {
  command = plan

  variables {
    image = "docker.io/grafana/grafana:latest"
  }

  expect_failures = [var.image]
}
