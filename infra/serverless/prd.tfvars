project_id   = "cloud-pixelwar-prod"
environment  = "prd"
state_bucket = "cloud-pixelwar-eliottmth-prod-tfstate"

# Same application as dev (Discord, web, realtime, far view). Prerequisites, outside
# Terraform: docs/deployment.md, "Ouvrir l'application en prd". Secret versions are "1" by default: each secret of the
# prd project needs its version 1 before the apply.
enable_auth_proxy = true

# /draw path: workers, topics and push delivery, then Gateway routes /discord/interactions
# to the proxy. Never disable the pipeline or delivery afterwards, which would delete
# queued messages. The hello probe stays dev-only.
enable_discord_pipeline = true
enable_discord_delivery = true
use_discord_proxy       = true

# Web path (DRAW-01, SRV-11), Firestore listeners (ADR-0015), far view (DATA-05c).
enable_web_api  = true
enable_realtime = true
enable_overview = true
