project_id           = "cloud-pixelwar-dev"
environment          = "dev"
state_bucket         = "cloud-pixelwar-eliottmth-dev-tfstate"
enable_discord_hello = false # Probe removed on 29/11 (SRV-09): the discord-proxy covers it.
enable_auth_proxy    = true

# /draw path (SRV-05): workers, topics and push delivery, then Gateway routes
# /discord/interactions to the proxy. With the hello probe removed, use_discord_proxy = false
# leaves the route without a backend: no rollback to hello. Never disable the pipeline or
# delivery, which would delete queued messages.
enable_discord_pipeline = true
enable_discord_delivery = true
use_discord_proxy       = true

# Web path (DRAW-01, SRV-11): POST /api/pixels and the grid reads behind the gateway.
enable_web_api = true

# Firestore listeners of the frontend (DRAW-03a, ADR-0015). The local Vite server may use
# the browser key too: the Security Rules still only allow reading deltas and config/global.
enable_realtime          = true
realtime_extra_referrers = ["http://localhost:5173/*"]

# Far-view pyramid (DATA-05c): overview-worker every minute and signed URLs of the tile-reader.
enable_overview = true

# draw-shards experiment (01/12/2026, step 3): web pixels go through pixel-draw-web to 8 shards,
# each the owner of its regions. Turn off after the decision of 04/12, once backlogs are empty.
enable_draw_shards = true
draw_shard_count   = 8
