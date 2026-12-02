# /draw path (SRV-05, ADR-0018): command-worker → pixel-draw-web → draw-shard-<i>
# (draw-shards.tf) → pixel-processed / pixel-rejected → discord-notifier, which edits the
# deferred Discord response. A Discord pixel refused its quota is answered on pixel-rejected
# by the command-worker itself.
locals {
  pixel_processed_topic = "pixel-processed"
  pixel_rejected_topic  = "pixel-rejected"

  notifier_processed_subscription = "projects/${var.project_id}/subscriptions/discord-notifier-processed"
  notifier_rejected_subscription  = "projects/${var.project_id}/subscriptions/discord-notifier-rejected"
}

module "pixel_processed" {
  source = "./modules/pubsub-topic"
  count  = local.discord_pipeline_enabled ? 1 : 0

  project_id = var.project_id
  name       = local.pixel_processed_topic
  labels     = local.labels
  # Draw shards (ADR-0018): the result of a Discord pixel.
  publishers = { for index, shard in module.draw_shard : "draw_shard_${index}" => shard.service_account_member }
}

module "pixel_rejected" {
  source = "./modules/pubsub-topic"
  count  = local.discord_pipeline_enabled ? 1 : 0

  project_id = var.project_id
  name       = local.pixel_rejected_topic
  labels     = local.labels
  # Draw shards (ADR-0018): the shards refuse a Discord pixel after its quota, the
  # command-worker when the quota-reserver refuses it.
  publishers = merge(
    { for index, shard in module.draw_shard : "draw_shard_${index}" => shard.service_account_member },
    local.draw_shards_enabled ? { command_worker = module.command_worker[0].service_account_member } : {},
  )
}

# BOT-05: edits the deferred Discord response (PATCH @original) with the result.
module "discord_notifier_source" {
  source = "./modules/function-source"
  count  = local.discord_pipeline_enabled ? 1 : 0

  name       = "discord-notifier"
  source_dir = "${path.root}/../../app/dist/functions/discord-notifier"
  bucket     = local.function_build.sources_bucket
}

module "discord_notifier" {
  source = "./modules/function"
  count  = local.discord_pipeline_enabled ? 1 : 0

  project_id            = var.project_id
  region                = var.region
  name                  = "discord-notifier"
  service_type          = "worker"
  source_archive        = module.discord_notifier_source[0].source_archive
  entry_point           = "handleDiscordNotifier"
  build_service_account = local.function_build.service_account
  build_repository      = local.function_build.repository
  labels                = local.labels
  # Network-bound (one Discord PATCH per message), see command-worker.
  concurrency     = 8
  min_instances   = 0
  max_instances   = 2
  timeout_seconds = 30
  environment_variables = {
    APP_ENV                        = var.environment
    GOOGLE_CLOUD_PROJECT           = var.project_id
    DISCORD_PROCESSED_SUBSCRIPTION = local.notifier_processed_subscription
    DISCORD_REJECTED_SUBSCRIPTION  = local.notifier_rejected_subscription
    # Refusals of /admin by the command-worker (admin-path.tf).
    DISCORD_COMMAND_REJECTED_SUBSCRIPTION = local.notifier_command_rejected_subscription
  }
  secrets = {
    DISCORD_APPLICATION_ID = { secret = "discord-application-id", version = var.discord_application_id_version }
  }
}

# Web results are acknowledged without action by the notifier (docs/events.md, 7.1).
module "notifier_processed_subscription" {
  source = "./modules/push-subscription"
  count  = local.discord_delivery_enabled ? 1 : 0

  project_id                    = var.project_id
  name                          = "discord-notifier-processed"
  topic_id                      = module.pixel_processed[0].id
  push_endpoint                 = module.discord_notifier[0].uri
  invoker_service_account_email = module.discord_notifier[0].invoker_service_account_email
  pubsub_agent_member           = local.pubsub_agent_member
  ack_deadline_seconds          = 60
  labels                        = local.labels

  depends_on = [google_service_account_iam_member.push_token_creator]
}

module "notifier_rejected_subscription" {
  source = "./modules/push-subscription"
  count  = local.discord_delivery_enabled ? 1 : 0

  project_id                    = var.project_id
  name                          = "discord-notifier-rejected"
  topic_id                      = module.pixel_rejected[0].id
  push_endpoint                 = module.discord_notifier[0].uri
  invoker_service_account_email = module.discord_notifier[0].invoker_service_account_email
  pubsub_agent_member           = local.pubsub_agent_member
  ack_deadline_seconds          = 60
  labels                        = local.labels

  depends_on = [google_service_account_iam_member.push_token_creator]
}
