mock_provider "google" {}

variables {
  project_id         = "pixelwar-test"
  environment        = "prd"
  vpc_cluster_name   = "pixelwar-test-vpc"
  cidr_cluster_block = "10.0.1.0/24"
  alert_emails       = ["team@example.com"]
  enable_cluster     = true
}

run "managed_prometheus_is_enabled" {
  command = plan

  assert {
    condition     = google_container_cluster.main[0].monitoring_config[0].managed_prometheus[0].enabled
    error_message = "The listener metrics of the runners need Managed Service for Prometheus (FND-08)."
  }
}

run "no_cluster_outside_prd" {
  command = plan

  variables {
    enable_cluster = false
  }

  assert {
    condition     = length(google_container_cluster.main) == 0
    error_message = "No cluster where enable_cluster = false."
  }
}
