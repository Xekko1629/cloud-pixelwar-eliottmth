# The CI identities stay out of the deployer's reach.
#
# roles/iam.serviceAccountAdmin also gives setIamPolicy on every service account of the
# project, the deployer's own included: a validated deploy could let prd-plan, which any
# branch can use, or an outside account act as the deployer, without review.
#
# The deployer now manages service accounts without their policies
# (deployerServiceAccountAdmin), and gets the policies of every account except those
# tagged ci-identity=protected: github-terraform and github-planner. It still needs
# setIamPolicy on the accounts the disposable stacks create (invokers, session-signer,
# signers of their own URLs), so this stack cannot grant it account by account.
#
# IAM Conditions do not support resource.name for service accounts: the tag selects them.
# Tags on service accounts are Pre-GA. Removing a tag takes roles/resourcemanager.tagUser,
# which the deployer does not have and cannot grant itself (deployer_project_iam).

resource "google_project_iam_custom_role" "deployer_service_account_admin" {
  role_id     = "deployerServiceAccountAdmin"
  title       = "Deployer service account admin"
  description = "roles/iam.serviceAccountAdmin without setIamPolicy, tag bindings nor API key bindings."
  permissions = [
    "iam.serviceAccounts.create",
    "iam.serviceAccounts.delete",
    "iam.serviceAccounts.disable",
    "iam.serviceAccounts.enable",
    "iam.serviceAccounts.get",
    "iam.serviceAccounts.getIamPolicy",
    "iam.serviceAccounts.list",
    "iam.serviceAccounts.undelete",
    "iam.serviceAccounts.update",
  ]

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "deployer_service_account_admin" {
  project = var.project_id
  role    = google_project_iam_custom_role.deployer_service_account_admin.name
  member  = google_service_account.deployer.member
}

resource "google_tags_tag_key" "ci_identity" {
  parent      = "projects/${var.project_id}"
  short_name  = "ci-identity"
  description = "Service accounts of the CI: the deployer cannot change their IAM policy."

  depends_on = [google_project_service.apis]
}

resource "google_tags_tag_value" "ci_identity_protected" {
  parent      = google_tags_tag_key.ci_identity.id
  short_name  = "protected"
  description = "Excluded from the deployer's grant on service account IAM policies."
}

resource "google_tags_tag_binding" "ci_identity" {
  for_each = {
    deployer = google_service_account.deployer.unique_id
    planner  = google_service_account.planner.unique_id
  }

  parent    = "//iam.googleapis.com/projects/${var.project_id}/serviceAccounts/${each.value}"
  tag_value = google_tags_tag_value.ci_identity_protected.id
}

resource "google_project_iam_member" "deployer_service_account_iam_policy" {
  project = var.project_id
  role    = google_project_iam_custom_role.deployer_iam_policy["serviceaccount"].name
  member  = google_service_account.deployer.member

  condition {
    title       = "not-ci-identities"
    description = "Every service account except those tagged ci-identity=protected"
    expression  = "!resource.matchTagId('${google_tags_tag_key.ci_identity.id}', '${google_tags_tag_value.ci_identity_protected.id}')"
  }

  # The CI identities carry the tag before the deployer gets the grant
  depends_on = [google_tags_tag_binding.ci_identity]
}
