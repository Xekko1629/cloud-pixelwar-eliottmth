# draw-shards experiment, step 2 (plan of 01/12/2026): ONE draw-shard service owns the web
# pixels published on pixel-draw-web, keeps their tiles in memory and writes them in batches
# (app/shared/src/drawing/shard.ts). Only the load tool publishes there at this step: the
# web-proxy still publishes on pixel-draw, so the live path is unchanged. Dev only.
# Turning the flag off deletes the topic, the subscription and its queue: wait for an empty
# backlog first.
locals {
  draw_shards_enabled     = var.enable_draw_shards && var.environment == "dev" && local.discord_delivery_enabled
  pixel_draw_web_topic    = "pixel-draw-web"
  draw_shard_subscription = "projects/${var.project_id}/subscriptions/draw-shard"
  draw_shard_push_invokers = local.draw_shards_enabled ? {
    draw_shard = module.draw_shard[0].invoker_service_account_name
  } : {}
}

# New topic, new contract (pixel-draw + an optional shard attribute): the filter of an existing
# subscription is immutable, and the draw-worker parser refuses any other attribute.
module "pixel_draw_web" {
  source = "./modules/pubsub-topic"
  count  = local.draw_shards_enabled ? 1 : 0

  project_id = var.project_id
  name       = local.pixel_draw_web_topic
  labels     = local.labels
}

module "draw_shard_source" {
  source = "./modules/function-source"
  count  = local.draw_shards_enabled ? 1 : 0

  name       = "draw-shard"
  source_dir = "${path.root}/../../app/dist/functions/draw-shard"
  bucket     = local.function_build.sources_bucket
}

# One instance: the only writer of its tiles, so its cache stays valid (a second one during a
# deployment is caught by the lastUpdateTime preconditions). Each push waits for its batch
# (100 ms window + commit): about 1 000 px/s need about 1 000 open requests, the concurrency.
module "draw_shard" {
  source = "./modules/function"
  count  = local.draw_shards_enabled ? 1 : 0

  project_id            = var.project_id
  region                = var.region
  name                  = "draw-shard"
  service_type          = "worker"
  source_archive        = module.draw_shard_source[0].source_archive
  entry_point           = "handleDrawShard"
  build_service_account = local.function_build.service_account
  build_repository      = local.function_build.repository
  labels                = local.labels
  min_instances         = 0
  max_instances         = 1
  concurrency           = 1000
  # Tile cache: 256 MiB of estimated Firestore bytes (SHARD_CACHE_BYTES), more on the JS heap.
  memory          = "1Gi"
  timeout_seconds = 60
  environment_variables = {
    APP_ENV                     = var.environment
    GOOGLE_CLOUD_PROJECT        = var.project_id
    PIXEL_DRAW_WEB_SUBSCRIPTION = local.draw_shard_subscription
  }
}

# Reads and writes tiles, deltas and config/global (bounds) in batches and short transactions.
resource "google_project_iam_member" "draw_shard_firestore" {
  count = local.draw_shards_enabled ? 1 : 0

  project = var.project_id
  role    = "roles/datastore.user"
  member  = module.draw_shard[0].service_account_member
}

module "draw_shard_subscription" {
  source = "./modules/push-subscription"
  count  = local.draw_shards_enabled ? 1 : 0

  project_id                    = var.project_id
  name                          = "draw-shard"
  topic_id                      = module.pixel_draw_web[0].id
  push_endpoint                 = module.draw_shard[0].uri
  invoker_service_account_email = module.draw_shard[0].invoker_service_account_email
  pubsub_agent_member           = local.pubsub_agent_member
  # A push waits for its batch, about 1 s; above the 60 s timeout of the function.
  ack_deadline_seconds = 90
  # Every 429 counts as a delivery (draw-path.tf): same margin as the draw-worker.
  max_delivery_attempts = 20
  labels                = local.labels

  depends_on = [google_service_account_iam_member.push_token_creator]
}
