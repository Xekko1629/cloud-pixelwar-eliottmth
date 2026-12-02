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
      length([for key in keys(google_service_account_iam_member.push_token_creator) : key if startswith(key, "draw_shard")]) == 0
    )
    error_message = "No draw-shards resource without opt-in."
  }
  assert {
    condition     = module.draw_worker_subscription[0].filter == null
    error_message = "The draw-worker subscription keeps receiving every pixel-draw message."
  }
  assert {
    condition = (
      module.web_proxy[0].environment_variables.PIXEL_DRAW_TOPIC == "pixel-draw" &&
      !contains(keys(module.web_proxy[0].environment_variables), "DRAW_SHARDS")
    )
    error_message = "Flag off: the web-proxy publishes on pixel-draw exactly as before."
  }
  assert {
    condition = (
      module.command_worker[0].environment_variables.PIXEL_DRAW_TOPIC == "pixel-draw" &&
      length(setintersection(keys(module.command_worker[0].environment_variables), ["DRAW_SHARDS", "QUOTA_RESERVER_URL", "PIXEL_REJECTED_TOPIC"])) == 0 &&
      length(google_cloud_run_service_iam_member.quota_reserver_command_worker) == 0 &&
      join(",", module.pixel_processed[0].publishers) == "draw_worker" && join(",", module.pixel_rejected[0].publishers) == "draw_worker"
    )
    error_message = "Flag off: Discord pixels go to the draw-worker exactly as before."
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
  assert {
    condition     = module.web_proxy[0].environment_variables.PIXEL_DRAW_TOPIC == "pixel-draw"
    error_message = "In prd, web pixels stay on pixel-draw."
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

run "needs_the_quota_reserver" {
  command = plan
  variables {
    enable_draw_shards = true
    enable_web_api     = false
  }
  assert {
    condition     = length(module.draw_shard) == 0 && module.command_worker[0].environment_variables.PIXEL_DRAW_TOPIC == "pixel-draw"
    error_message = "Discord pixels reserve their quota through the quota-reserver, which comes with the web API."
  }
}

run "refuse_more_than_eight_shards" {
  command = plan
  variables {
    enable_draw_shards = true
    draw_shard_count   = 9
  }
  expect_failures = [var.draw_shard_count]
}

run "four_shards_fed_by_pixel_draw_web" {
  command = apply
  variables { enable_draw_shards = true }

  assert {
    condition = (
      module.pixel_draw_web[0].name == "pixel-draw-web" &&
      length(module.draw_shard) == 4 && length(module.draw_shard_subscription) == 4 &&
      alltrue([for index in ["0", "1", "2", "3"] : (
        module.draw_shard_subscription[index].path == "projects/pixelwar-test/subscriptions/draw-shard-${index}" &&
        module.draw_shard_subscription[index].max_delivery_attempts == 20 &&
        module.draw_shard_subscription[index].filter == "attributes.shard = \"${index}\"" &&
        contains(keys(google_service_account_iam_member.push_token_creator), "draw_shard_${index}")
      )])
    )
    error_message = "One push subscription per shard on the new topic, each with its own token grant."
  }
  assert {
    condition = alltrue([for index in ["0", "1", "2", "3"] : (
      module.draw_shard[index].service_type == "worker" && module.draw_shard[index].max_instances == 1 &&
      module.draw_shard[index].concurrency == 1000 && module.draw_shard[index].memory == "1Gi" &&
      module.draw_shard[index].timeout_seconds == 60 &&
      module.draw_shard[index].environment_variables.PIXEL_DRAW_WEB_SUBSCRIPTION == "projects/pixelwar-test/subscriptions/draw-shard-${index}" &&
      module.draw_shard[index].environment_variables.DRAW_SHARDS == "4" &&
      module.draw_shard[index].environment_variables.DRAW_SHARD_INDEX == index &&
      module.draw_shard[index].environment_variables.PIXEL_PROCESSED_TOPIC == "pixel-processed" &&
      module.draw_shard[index].environment_variables.PIXEL_REJECTED_TOPIC == "pixel-rejected" &&
      google_project_iam_member.draw_shard_firestore[index].role == "roles/datastore.user"
    )])
    error_message = "One private instance per shard, 1 000 pushes waiting for their batch, told its index, N and the result topics."
  }
  assert {
    condition = (
      module.web_proxy[0].environment_variables.PIXEL_DRAW_TOPIC == "pixel-draw-web" &&
      module.web_proxy[0].environment_variables.DRAW_SHARDS == "4" &&
      join(",", module.pixel_draw_web[0].publishers) == "command_worker,web_proxy"
    )
    error_message = "Web pixels go to the shards with N."
  }
  assert {
    condition = (
      module.command_worker[0].environment_variables.PIXEL_DRAW_TOPIC == "pixel-draw-web" &&
      module.command_worker[0].environment_variables.DRAW_SHARDS == "4" &&
      startswith(module.command_worker[0].environment_variables.QUOTA_RESERVER_URL, "https://quota-reserver-") &&
      module.command_worker[0].environment_variables.PIXEL_REJECTED_TOPIC == "pixel-rejected" &&
      google_cloud_run_service_iam_member.quota_reserver_command_worker[0].role == "roles/run.invoker" &&
      google_cloud_run_service_iam_member.quota_reserver_command_worker[0].member == module.command_worker[0].service_account_member
    )
    error_message = "Discord pixels reserve their quota through the quota-reserver, then go to the shards (ADR-0018)."
  }
  assert {
    condition = (
      join(",", module.pixel_processed[0].publishers) == "draw_shard_0,draw_shard_1,draw_shard_2,draw_shard_3,draw_worker" &&
      join(",", module.pixel_rejected[0].publishers) == "command_worker,draw_shard_0,draw_shard_1,draw_shard_2,draw_shard_3,draw_worker"
    )
    error_message = "The shards publish the results of Discord pixels; the command-worker its quota refusals."
  }
}

run "one_shard_receives_its_shard_only" {
  command = plan
  variables {
    enable_draw_shards = true
    draw_shard_count   = 2
  }
  assert {
    condition = (
      length(module.draw_shard) == 2 &&
      module.draw_shard_subscription["1"].path == "projects/pixelwar-test/subscriptions/draw-shard-1"
    )
    error_message = "draw_shard_count sets the number of shards."
  }
}
