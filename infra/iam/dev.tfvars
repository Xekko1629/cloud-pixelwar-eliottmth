project_id                 = "cloud-pixelwar-dev"
environment                = "dev"
billing_account            = "0111A1-F02A73-B2E667"
state_bucket               = "cloud-pixelwar-eliottmth-dev-tfstate"
import_application_secrets = true

# Grafana of prd (OBS-06) shows the application, deployed in dev: apply iam prd first
grafana_service_account = "grafana@cloud-pixelwar-prod.iam.gserviceaccount.com"
