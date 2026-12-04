mock_provider "google" {
  mock_data "google_service_account" {
    defaults = {
      name  = "projects/pixelwar-test/serviceAccounts/external-secrets@pixelwar-test.iam.gserviceaccount.com"
      email = "external-secrets@pixelwar-test.iam.gserviceaccount.com"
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

run "listener_metrics_are_exposed_and_collected" {
  command = plan

  assert {
    condition = (
      yamldecode(helm_release.arc_controller.values[0]).metrics.listenerAddr == ":8080" &&
      yamldecode(helm_release.arc_controller.values[0]).metrics.controllerManagerAddr == ":8080"
    )
    error_message = "Without the metrics block, the ARC chart disables the metrics of the listeners and of the controller."
  }

  assert {
    condition     = helm_release.arc_metrics.namespace == helm_release.arc_controller.namespace
    error_message = "A PodMonitoring only selects pods of its namespace: the controller and the listeners run there."
  }
}

run "waiting_jobs_alert_reaches_the_channels" {
  command = plan

  assert {
    condition = (
      google_monitoring_alert_policy.runner_jobs_waiting.notification_channels ==
      tolist(["projects/pixelwar-test/notificationChannels/123"])
    )
    error_message = "The alert goes to the channels of infra/foundation (OBS-01)."
  }

  assert {
    condition = (
      google_monitoring_alert_policy.runner_jobs_waiting.conditions[0].condition_prometheus_query_language[0].duration == "600s" &&
      google_monitoring_alert_policy.runner_jobs_waiting.conditions[0].condition_prometheus_query_language[0].disable_metric_validation
    )
    error_message = "Wait longer than a scale up from 0 nodes, and accept metrics that do not exist yet."
  }
}
