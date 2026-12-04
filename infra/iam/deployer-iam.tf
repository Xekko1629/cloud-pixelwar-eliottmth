# Resource-scoped IAM management for the CI deployer. Persistent resources live in
# this stack; the disposable stacks only add bindings on them (secretAccessor for a
# runtime, Workload Identity for External Secrets). These roles are bound on each
# resource. The service account one is also bound on the project, under a condition
# that leaves out the CI identities (ci-identities.tf).
locals {
  deployer_iam_policy_roles = {
    secret = {
      role_id     = "deployerSecretIamPolicy"
      title       = "Deployer secret IAM policy"
      permissions = ["secretmanager.secrets.getIamPolicy", "secretmanager.secrets.setIamPolicy"]
    }
    serviceaccount = {
      role_id     = "deployerServiceAccountIamPolicy"
      title       = "Deployer service account IAM policy"
      permissions = ["iam.serviceAccounts.getIamPolicy", "iam.serviceAccounts.setIamPolicy"]
    }
  }
}

resource "google_project_iam_custom_role" "deployer_iam_policy" {
  for_each = local.deployer_iam_policy_roles

  role_id     = each.value.role_id
  title       = each.value.title
  description = "IAM policy of resources only; bound per resource, or on the project under a condition."
  permissions = each.value.permissions

  depends_on = [google_project_service.apis]
}

# The IAM policies of the buckets, registries, functions, Cloud Run services and Pub/Sub
# resources the CI creates are covered by the matching admin roles of deployer_roles
# (storage.admin, artifactregistry.admin, cloudfunctions.admin, run.admin, pubsub.admin).
# The former project-wide deployerResourceIamPolicy custom role is no longer needed.

# roles/viewer cannot read these policies either, so PR plans of bootstrap and
# serverless would fail to refresh their bindings. Read only.
resource "google_project_iam_custom_role" "planner_resource_iam_read" {
  role_id     = "plannerResourceIamRead"
  title       = "Planner resource IAM read"
  description = "Read the IAM policies roles/viewer does not cover, for read-only PR plans."
  permissions = [
    "storage.buckets.getIamPolicy",
    "pubsub.topics.getIamPolicy",
    "pubsub.subscriptions.getIamPolicy",
    # Bindings on service accounts, e.g. tokenCreator on session-signer (WEB-02a)
    "iam.serviceAccounts.getIamPolicy",
  ]

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "planner_resource_iam_read" {
  project = var.project_id
  role    = google_project_iam_custom_role.planner_resource_iam_read.name
  member  = google_service_account.planner.member
}

# Enabling the managed service API Gateway creates for the API
# (<api>.apigateway.<project>.cloud.goog) requires servicemanagement.services.bind.
# roles/servicemanagement.serviceConsumer holds it but is not grantable on a project
# (400 "not supported for this resource"); servicemanagement.admin would also let the
# deployer create, delete and share services. Without it, the first gateway apply of an
# environment fails with 403 (prd, 01/12/2026); dev was enabled while the deployer had editor.
resource "google_project_iam_custom_role" "deployer_managed_service_bind" {
  role_id     = "deployerManagedServiceBind"
  title       = "Deployer managed service bind"
  description = "Enable the API Gateway managed service in this project."
  permissions = ["servicemanagement.services.bind"]

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "deployer_managed_service_bind" {
  project = var.project_id
  role    = google_project_iam_custom_role.deployer_managed_service_bind.name
  member  = google_service_account.deployer.member
}

# A log-based alert policy (infra/foundation alerting.tf, infra/serverless alerts.tf) makes
# Logging create a notification rule, which requires logging.notificationRules.create.
# Among predefined roles only logging.configWriter and logging.admin hold it, and both also
# create sinks, which export logs to any project: these five permissions only.
resource "google_project_iam_custom_role" "deployer_log_alert_rules" {
  role_id     = "deployerLogAlertRules"
  title       = "Deployer log alert rules"
  description = "Notification rules of log-based alert policies, and nothing else of Logging."
  permissions = [
    "logging.notificationRules.create",
    "logging.notificationRules.delete",
    "logging.notificationRules.get",
    "logging.notificationRules.list",
    "logging.notificationRules.update",
  ]

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "deployer_log_alert_rules" {
  project = var.project_id
  role    = google_project_iam_custom_role.deployer_log_alert_rules.name
  member  = google_service_account.deployer.member
}
