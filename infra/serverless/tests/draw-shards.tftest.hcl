# All applies below use mocks exclusively: no credentials, cloud or remote state.
mock_provider "google" {
  mock_resource "google_storage_bucket_object" {
    defaults = { generation = 1 }
  }
  mock_resource "google_cloudfunctions2_function" {
    defaults = { service_config = { uri = "https://function-test-ew.a.run.app" } }
  }
  mock_resource "google_service_account" {
    defaults = {
      email  = "test-runtime@pixelwar-test.iam.gserviceaccount.com"
      member = "serviceAccount:test-runtime@pixelwar-test.iam.gserviceaccount.com"
      name   = "projects/pixelwar-test/serviceAccounts/test-runtime@pixelwar-test.iam.gserviceaccount.com"
    }
  }
  mock_data "google_project" {
    defaults = { number = "123456789" }
  }
}
mock_provider "google-beta" {
  mock_resource "google_project_service_identity" {
    defaults = { email = "service-123456789@gcp-sa-pubsub.iam.gserviceaccount.com" }
  }
}
mock_provider "archive" {
  mock_data "archive_file" {
    defaults = { output_sha256 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
  }
}

variables {
  project_id              = "pixelwar-test"
  state_bucket            = "pixelwar-test-tfstate"
  environment             = "dev"
  enable_discord_pipeline = true
  enable_discord_delivery = true
  enable_web_api          = true
}

# alerts.tf (OBS-04) reads the notification channels of the foundation stack.
override_data {
  target = data.terraform_remote_state.foundation
  values = {
    outputs = { alert_notification_channels = ["projects/pixelwar-test/notificationChannels/123"] }
  }
}

run "disabled_by_default" {
  command = plan

  assert {
    condition = (
      length(module.pixel_draw_web) == 0 && length(module.draw_shard) == 0 && length(module.draw_shard_source) == 0 &&
      length(module.draw_shard_subscription) == 0 && length(google_project_iam_member.draw_shard_firestore) == 0 &&
      !contains(keys(google_service_account_iam_member.push_token_creator), "draw_shard")
    )
    error_message = "No draw-shards resource without opt-in: the live draw path is unchanged."
  }
}

run "dev_only" {
  command = plan
  variables {
    enable_draw_shards = true
    environment        = "prd"
  }
  assert {
    condition     = length(module.draw_shard) == 0 && length(module.pixel_draw_web) == 0
    error_message = "The experiment never reaches prd, even with the flag."
  }
}

run "needs_the_draw_delivery" {
  command = plan
  variables {
    enable_draw_shards      = true
    enable_discord_delivery = false
    enable_web_api          = false # Itself requires the delivery (gateway-backends.tf).
  }
  assert {
    condition     = length(module.draw_shard) == 0
    error_message = "draw-shard reuses the Pub/Sub agent and push grants of the /draw delivery."
  }
}

run "one_shard_fed_by_pixel_draw_web" {
  command = apply
  variables { enable_draw_shards = true }

  assert {
    condition = (
      module.pixel_draw_web[0].name == "pixel-draw-web" &&
      module.draw_shard_subscription[0].path == "projects/pixelwar-test/subscriptions/draw-shard" &&
      module.draw_shard_subscription[0].max_delivery_attempts == 20 &&
      contains(keys(google_service_account_iam_member.push_token_creator), "draw_shard")
    )
    error_message = "One push subscription without filter on the new topic, with its own token grant."
  }
  assert {
    condition = (
      module.draw_shard[0].service_type == "worker" && module.draw_shard[0].max_instances == 1 &&
      module.draw_shard[0].concurrency == 1000 && module.draw_shard[0].memory == "1Gi" &&
      module.draw_shard[0].timeout_seconds == 60 &&
      module.draw_shard[0].environment_variables.PIXEL_DRAW_WEB_SUBSCRIPTION == "projects/pixelwar-test/subscriptions/draw-shard" &&
      module.draw_shard[0].environment_variables.APP_ENV == "dev"
    )
    error_message = "One private instance, 1 000 pushes waiting for their batch."
  }
  assert {
    condition     = google_project_iam_member.draw_shard_firestore[0].role == "roles/datastore.user"
    error_message = "draw-shard reads and writes tiles, deltas and config/global."
  }
  assert {
    condition = (
      module.web_proxy[0].environment_variables.PIXEL_DRAW_TOPIC == "pixel-draw" &&
      length(module.draw_worker_subscription) == 1 && module.draw_worker[0].max_instances == 5
    )
    error_message = "Step 2 leaves the web-proxy on pixel-draw and the draw-worker as it is."
  }
}
