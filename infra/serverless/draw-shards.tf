# draw-shards experiment, step 3 (plan of 01/12/2026): N draw-shard services, each the only
# writer of the regions whose drawShardOf (app/shared/src/grid/shard-routing.ts) is its index.
# The web-proxy and the load tool publish every web pixel on pixel-draw-web with the attribute
# `shard`; one filtered subscription per shard delivers it to its owner, which keeps its tiles
# in memory and writes them in batches (app/shared/src/drawing/shard.ts). Discord stays on
# pixel-draw and the draw-worker. Dev only. Turning the flag off (or changing the count)
# deletes subscriptions and their queues: wait for empty backlogs first.
locals {
  draw_shards_enabled  = var.enable_draw_shards && var.environment == "dev" && local.discord_delivery_enabled
  pixel_draw_web_topic = "pixel-draw-web"
  draw_shard_indexes   = local.draw_shards_enabled ? toset([for index in range(var.draw_shard_count) : tostring(index)]) : toset([])
  draw_shard_push_invokers = {
    for index in local.draw_shard_indexes : "draw_shard_${index}" => module.draw_shard[index].invoker_service_account_name
  }
}

# New topic, new contract (pixel-draw + the `shard` attribute): the filter of an existing
# subscription is immutable, and the draw-worker parser refuses any other attribute.
module "pixel_draw_web" {
  source = "./modules/pubsub-topic"
  count  = local.draw_shards_enabled ? 1 : 0

  project_id = var.project_id
  name       = local.pixel_draw_web_topic
  labels     = local.labels
  # The load tool publishes with the identity of the person who runs it (dev only).
  publishers = local.web_api_enabled ? { web_proxy = module.web_proxy[0].service_account_member } : {}
}

module "draw_shard_source" {
  source = "./modules/function-source"
  count  = local.draw_shards_enabled ? 1 : 0

  name       = "draw-shard"
  source_dir = "${path.root}/../../app/dist/functions/draw-shard"
  bucket     = local.function_build.sources_bucket
}

# One instance per shard: the only writer of its tiles, so its cache stays valid (a second one
# during a deployment is caught by the lastUpdateTime preconditions). Each push waits for its
# batch (100 ms window + commit): about 1 000 px/s need about 1 000 open requests, the
# concurrency (dev, 01/12 11:23 UTC: 1 000 reached on one hot zone, then 429s).
module "draw_shard" {
  source   = "./modules/function"
  for_each = local.draw_shard_indexes

  project_id            = var.project_id
  region                = var.region
  name                  = "draw-shard-${each.key}"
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
    PIXEL_DRAW_WEB_SUBSCRIPTION = "projects/${var.project_id}/subscriptions/draw-shard-${each.key}"
    # Checks the routing: a misrouted pixel is logged (draw.shard.misrouted) and still drawn.
    DRAW_SHARDS      = tostring(var.draw_shard_count)
    DRAW_SHARD_INDEX = each.key
  }
}

# Reads and writes tiles, deltas and config/global (bounds) in batches and short transactions.
resource "google_project_iam_member" "draw_shard_firestore" {
  for_each = local.draw_shard_indexes

  project = var.project_id
  role    = "roles/datastore.user"
  member  = module.draw_shard[each.key].service_account_member
}

module "draw_shard_subscription" {
  source   = "./modules/push-subscription"
  for_each = local.draw_shard_indexes

  project_id                    = var.project_id
  name                          = "draw-shard-${each.key}"
  topic_id                      = module.pixel_draw_web[0].id
  filter                        = "attributes.shard = \"${each.key}\""
  push_endpoint                 = module.draw_shard[each.key].uri
  invoker_service_account_email = module.draw_shard[each.key].invoker_service_account_email
  pubsub_agent_member           = local.pubsub_agent_member
  # A push waits for its batch, about 1 s; above the 60 s timeout of the function.
  ack_deadline_seconds = 90
  # Every 429 counts as a delivery (draw-path.tf): same margin as the draw-worker.
  max_delivery_attempts = 20
  labels                = local.labels

  depends_on = [google_service_account_iam_member.push_token_creator]
}
