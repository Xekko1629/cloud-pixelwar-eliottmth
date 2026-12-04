mock_provider "google" {
  mock_data "google_project" {
    defaults = { number = "123456789012" }
  }
}
mock_provider "google" {
  alias = "billing"
}
mock_provider "google-beta" {}
mock_provider "github" {}

# The state bucket is imported, and mock providers cannot import
override_resource {
  target = google_storage_bucket.tfstate
}

variables {
  project_id      = "cloud-pixelwar-dev"
  environment     = "dev"
  billing_account = "000000-000000-000000"
  state_bucket    = "pixelwar-test-tfstate"
}

run "apis_in_one_place" {
  command = plan

  assert {
    condition = alltrue([
      for api in ["container.googleapis.com", "secretmanager.googleapis.com", "cloudbilling.googleapis.com", "sts.googleapis.com", "cloudfunctions.googleapis.com", "pubsub.googleapis.com"] :
      contains(keys(google_project_service.apis), api)
    ])
    error_message = "Every API of the project, cluster and application included, is enabled by this stack."
  }

  assert {
    condition     = alltrue([for api in google_project_service.apis : api.disable_on_destroy == false])
    error_message = "Removing an API from this stack must never disable it."
  }
}

run "realtime_of_the_browser" {
  command = plan

  assert {
    condition = (
      contains(keys(google_project_service.apis), "firebaserules.googleapis.com") &&
      contains(keys(google_project_service.apis), "apikeys.googleapis.com") &&
      !contains(keys(google_project_service.apis), "firebase.googleapis.com") &&
      !contains(keys(google_project_service.apis), "identitytoolkit.googleapis.com")
    )
    error_message = "Security Rules and API keys are enabled for the Firestore listeners (ADR-0015), without any Firebase product."
  }

  assert {
    condition = (
      contains([for binding in google_project_iam_member.deployer : binding.role], "roles/firebaserules.admin") &&
      contains([for binding in google_project_iam_member.deployer : binding.role], "roles/serviceusage.apiKeysAdmin") &&
      contains([for binding in google_project_iam_member.planner : binding.role], "roles/firebaserules.viewer") &&
      contains([for binding in google_project_iam_member.planner : binding.role], "roles/serviceusage.apiKeysViewer")
    )
    error_message = "The deployer manages the rules and the browser key of infra/serverless; the planner can read them."
  }
}

run "persistent_application_secrets" {
  command = plan

  assert {
    condition = toset(keys(google_secret_manager_secret.application)) == toset([
      "discord-public-key",
      "discord-bot-token",
      "discord-application-id",
      "discord-oauth-client-secret",
      "admin-allowlist",
    ])
    error_message = "Declare the five application secret containers."
  }

  assert {
    condition     = alltrue([for secret in google_secret_manager_secret.application : secret.deletion_protection && secret.labels["environment"] == "dev"])
    error_message = "Application secrets are the source of truth: protected from deletion."
  }
}

run "deployer_iam_is_resource_scoped" {
  command = plan

  assert {
    condition = (
      toset(google_project_iam_custom_role.deployer_iam_policy["secret"].permissions) == toset(["secretmanager.secrets.getIamPolicy", "secretmanager.secrets.setIamPolicy"]) &&
      toset(google_project_iam_custom_role.deployer_iam_policy["serviceaccount"].permissions) == toset(["iam.serviceAccounts.getIamPolicy", "iam.serviceAccounts.setIamPolicy"])
    )
    error_message = "The deployer may only manage IAM policies, nothing else on these resources."
  }

  assert {
    condition     = length(google_secret_manager_secret_iam_member.deployer_application) == 5
    error_message = "The secret IAM role is bound on each application secret, not on the project."
  }
}

run "state_bucket_is_private_and_kept" {
  command = plan

  assert {
    condition = (
      google_storage_bucket.tfstate.name == "pixelwar-test-tfstate" &&
      google_storage_bucket.tfstate.public_access_prevention == "enforced" &&
      google_storage_bucket.tfstate.uniform_bucket_level_access &&
      !google_storage_bucket.tfstate.force_destroy &&
      google_storage_bucket.tfstate.versioning[0].enabled
    )
    error_message = "The state bucket must stay private, versioned and non-destructible."
  }
}

run "runners_identities_prd" {
  command = plan

  variables {
    project_id     = "cloud-pixelwar-prod"
    environment    = "prd"
    enable_runners = true
  }

  override_resource {
    target          = google_project_iam_custom_role.deployer_iam_policy
    override_during = plan
    values          = { name = "projects/cloud-pixelwar-prod/roles/deployerIamPolicy" }
  }

  assert {
    condition     = google_service_account_iam_member.deployer_manages_external_secrets[0].role == "projects/cloud-pixelwar-prod/roles/deployerIamPolicy"
    error_message = "The deployer must not be able to delete or modify the External Secrets account."
  }
}

run "planner_resource_iam_read_only" {
  command = plan

  assert {
    condition     = alltrue([for permission in google_project_iam_custom_role.planner_resource_iam_read.permissions : endswith(permission, ".getIamPolicy")])
    error_message = "The planner stays read-only."
  }
}

run "deployer_managed_service_bind_only" {
  command = plan

  assert {
    condition     = toset(google_project_iam_custom_role.deployer_managed_service_bind.permissions) == toset(["servicemanagement.services.bind"])
    error_message = "The managed service role only binds services: no create, delete or IAM on services."
  }
}

run "ci_identities_out_of_deployer_reach" {
  command = plan

  override_resource {
    target          = google_tags_tag_key.ci_identity
    override_during = plan
    values          = { id = "tagKeys/111" }
  }

  override_resource {
    target          = google_tags_tag_value.ci_identity_protected
    override_during = plan
    values          = { id = "tagValues/222" }
  }

  assert {
    condition = (
      !contains([for binding in google_project_iam_member.deployer : binding.role], "roles/iam.serviceAccountAdmin") &&
      !contains(google_project_iam_custom_role.deployer_service_account_admin.permissions, "iam.serviceAccounts.setIamPolicy") &&
      alltrue([for permission in google_project_iam_custom_role.deployer_service_account_admin.permissions : startswith(permission, "iam.serviceAccounts.") && !strcontains(permission, "TagBinding")])
    )
    error_message = "The deployer manages service accounts, not their policies, tags or API key bindings."
  }

  assert {
    condition = (
      google_project_iam_member.deployer_service_account_iam_policy.condition[0].expression == "!resource.matchTagId('tagKeys/111', 'tagValues/222')" &&
      toset(keys(google_tags_tag_binding.ci_identity)) == toset(["deployer", "planner"]) &&
      alltrue([for binding in google_tags_tag_binding.ci_identity : binding.tag_value == "tagValues/222"])
    )
    error_message = "The deployer gets service account policies everywhere except on the two tagged CI identities."
  }
}

run "deployer_log_alert_rules_only" {
  command = plan

  assert {
    condition = (
      length(google_project_iam_custom_role.deployer_log_alert_rules.permissions) == 5 &&
      alltrue([for permission in google_project_iam_custom_role.deployer_log_alert_rules.permissions : startswith(permission, "logging.notificationRules.")])
    )
    error_message = "Log-based alert policies need the notification rules of Logging, nothing else of it."
  }

  assert {
    condition = length(setintersection(
      toset([for binding in google_project_iam_member.deployer : binding.role]),
      toset(["roles/logging.configWriter", "roles/logging.admin"])
    )) == 0
    error_message = "logging.configWriter and logging.admin also create sinks, which export logs to any project."
  }
}

run "deployer_least_privilege" {
  command = plan

  assert {
    condition = length(setintersection(
      toset([for binding in google_project_iam_member.deployer : binding.role]),
      toset(["roles/owner", "roles/editor", "roles/resourcemanager.projectIamAdmin", "roles/iam.securityAdmin"])
    )) == 0
    error_message = "The deployer never gets owner, editor or an unconditional IAM admin role."
  }

  assert {
    condition = (
      google_project_iam_member.deployer_project_iam.role == "roles/resourcemanager.projectIamAdmin" &&
      strcontains(google_project_iam_member.deployer_project_iam.condition[0].expression, "modifiedGrantsByRole") &&
      !strcontains(google_project_iam_member.deployer_project_iam.condition[0].expression, "roles/owner") &&
      !strcontains(google_project_iam_member.deployer_project_iam.condition[0].expression, "roles/editor")
    )
    error_message = "Project IAM is delegated with a condition listing only the runtime roles."
  }

  assert {
    # Project grants of the CI stacks: function runtimes, GKE nodes, function-builder (bootstrap)
    condition = alltrue([
      for role in ["roles/logging.logWriter", "roles/monitoring.metricWriter", "roles/cloudtrace.agent", "roles/artifactregistry.reader", "roles/storage.objectViewer"] :
      strcontains(google_project_iam_member.deployer_project_iam.condition[0].expression, role)
    ])
    error_message = "The deployer may grant every project role the bootstrap, foundation and serverless stacks bind."
  }

  assert {
    condition     = !contains([for binding in google_project_iam_member.deployer : binding.role], "roles/container.admin")
    error_message = "Without a cluster (dev), the deployer gets no GKE role."
  }
}

run "deployer_cluster_roles_prd" {
  command = plan

  variables {
    project_id     = "cloud-pixelwar-prod"
    environment    = "prd"
    enable_runners = true
  }

  assert {
    condition     = contains([for binding in google_project_iam_member.deployer : binding.role], "roles/container.admin")
    error_message = "Where the runners cluster exists, the deployer manages it."
  }
}

run "grafana_only_reads_metrics" {
  command = plan

  variables {
    project_id     = "cloud-pixelwar-prod"
    environment    = "prd"
    enable_runners = true
  }

  assert {
    condition     = google_project_iam_member.grafana_monitoring_viewer[0].role == "roles/monitoring.viewer"
    error_message = "Grafana reads metrics and nothing else."
  }

  assert {
    condition     = google_project_service_identity.iap[0].service == "iap.googleapis.com"
    error_message = "The IAP agent exists before infra/grafana makes it the invoker of Grafana."
  }

  assert {
    condition     = contains(keys(google_project_service.apis), "iap.googleapis.com")
    error_message = "The IAP API is enabled where Grafana runs."
  }
}

run "grafana_of_prd_reads_dev" {
  command = plan

  variables {
    grafana_service_account = "grafana@cloud-pixelwar-prod.iam.gserviceaccount.com"
  }

  assert {
    condition = (
      length(google_service_account.grafana) == 0 &&
      google_project_iam_member.grafana_monitoring_viewer[0].project == "cloud-pixelwar-dev" &&
      google_project_iam_member.grafana_monitoring_viewer[0].member == "serviceAccount:grafana@cloud-pixelwar-prod.iam.gserviceaccount.com"
    )
    error_message = "No second Grafana account in dev: the prd one reads its metrics."
  }
}

run "no_grafana_access_by_default" {
  command = plan

  assert {
    condition     = !contains(keys(google_project_service.apis), "iap.googleapis.com") && length(google_project_service_identity.iap) == 0
    error_message = "IAP is not enabled where there is no Grafana (dev)."
  }

  assert {
    condition     = length(google_project_iam_member.grafana_monitoring_viewer) == 0
    error_message = "No Grafana access without an account to grant it to."
  }
}
