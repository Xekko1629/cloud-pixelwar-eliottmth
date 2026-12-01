# Alerts of the application (OBS-04, DRAW-05, BOT-09), where it is deployed. They go to the channels of
# infra/foundation (OBS-01). Expected behaviours do not alert: quota refusals, 429 of a saturated
# worker (Pub/Sub retries them), rejected Discord signatures.
#
# PromQL alerts close by themselves a few minutes after the condition is no longer met. The delay of the
# queues is oldest_unacked_message, at the end of this file.

data "terraform_remote_state" "foundation" {
  backend = "gcs"

  config = {
    bucket = var.state_bucket
    prefix = "foundation"
  }

  # Foundation not applied yet: incidents are only shown in the console
  defaults = {
    alert_notification_channels = []
  }
}

locals {
  run_requests = "monitored_resource=\"cloud_run_revision\""

  application_alerts = {
    # SRV-05 / docs/events.md 7.3. New messages, not "DLQ not empty": messages stay 7 days in the
    # inspection subscription, so that alert stayed open and hid the next losses.
    dead_letters = {
      name     = "Nouveaux messages en DLQ"
      query    = "sum by (subscription_id) (increase(pubsub_googleapis_com:subscription_dead_letter_message_count{monitored_resource=\"pubsub_subscription\"}[5m])) > 0"
      duration = "0s"
      content  = <<-EOT
        Des messages ont épuisé leurs tentatives de livraison : une action (pixel, commande) est perdue si personne ne la rejoue.

        1. Voir l'abonnement de l'incident et l'état du worker correspondant (erreurs, instances, déploiement récent).
        2. Lire `<abonnement>-dlq-inspect` sans l'acquitter : docs/events.md, section 7.
        3. Corriger la cause avant de rejouer. Rejouer des pixels réécrit d'anciens dessins : le décider en équipe.

        La métrique a jusqu'à 4 minutes de retard.
      EOT
    }

    error_rate = {
      name     = "Plus de 5 % d'erreurs 5xx"
      query    = <<-EOT
        sum by (service_name) (rate(run_googleapis_com:request_count{${local.run_requests}, response_code_class="5xx"}[5m]))
          / sum by (service_name) (rate(run_googleapis_com:request_count{${local.run_requests}}[5m])) > 0.05
        and sum by (service_name) (increase(run_googleapis_com:request_count{${local.run_requests}}[5m])) > 20
      EOT
      duration = "120s" # a ratio needs at least two evaluations
      content  = <<-EOT
        Plus de 5 % des réponses d'un service sont des 5xx depuis 2 minutes (au moins 20 requêtes en 5 minutes).

        1. Ouvrir les logs du service de l'incident, `severity>=ERROR`, et suivre un `correlation_id`.
        2. Déploiement récent : revenir à la version précédente par un nouveau tag.
        3. `draw-worker` : vérifier Firestore (contention, quota). Pub/Sub relivre, rien n'est perdu avant la DLQ.
      EOT
    }

    discord_latency = {
      name     = "discord-proxy lent (p95 au-dessus de 2 s)"
      query    = <<-EOT
        histogram_quantile(0.95, sum by (le) (rate(run_googleapis_com:request_latencies_bucket{${local.run_requests}, service_name="discord-proxy"}[10m]))) > 2000
        and sum(increase(run_googleapis_com:request_latencies_count{${local.run_requests}, service_name="discord-proxy"}[10m])) > 10
      EOT
      duration = "120s"
      content  = <<-EOT
        Discord coupe à 3 secondes : au-delà, l'utilisateur voit « L'application ne répond pas ».

        1. Logs de `discord-proxy` : publication Pub/Sub lente, export de télémétrie (`telemetry.flush_slow`).
        2. Instances au maximum : voir `max_instances` et `concurrency` dans infra/serverless/discord-proxy.tf.

        Cette latence ne compte pas le démarrage à froid d'une instance.
      EOT
    }
  }
}

resource "google_monitoring_alert_policy" "application" {
  for_each = local.discord_delivery_enabled ? local.application_alerts : {}

  project               = var.project_id
  display_name          = "${each.value.name} (${var.environment})"
  combiner              = "OR"
  severity              = "WARNING"
  notification_channels = data.terraform_remote_state.foundation.outputs.alert_notification_channels
  user_labels           = local.labels

  conditions {
    display_name = each.value.name

    condition_prometheus_query_language {
      query               = trimspace(each.value.query)
      duration            = each.value.duration
      evaluation_interval = "60s"
      # Some metrics only exist after the first error or dead letter
      disable_metric_validation = true
    }
  }

  documentation {
    mime_type = "text/markdown"
    subject   = "Pixel War ${var.environment} : ${each.value.name}"
    content   = each.value.content
  }
}

moved {
  from = google_monitoring_alert_policy.dlq_not_empty[0]
  to   = google_monitoring_alert_policy.application["dead_letters"]
}

# SRV-05 (#35) / docs/events.md 7.3: a source subscription whose oldest message waits more
# than 60 s is not keeping up (saturated worker, failing pushes being retried). The
# -dlq-inspect subscriptions are excluded: their messages wait on purpose, for a person.
# One incident per subscription; closed by Monitoring once the backlog is gone.
resource "google_monitoring_alert_policy" "oldest_unacked_message" {
  count = local.discord_delivery_enabled ? 1 : 0

  project               = var.project_id
  display_name          = "Message en attente depuis plus de 60 s (${var.environment})"
  combiner              = "OR"
  severity              = "WARNING"
  notification_channels = data.terraform_remote_state.foundation.outputs.alert_notification_channels
  user_labels           = local.labels

  conditions {
    display_name = "Plus vieux message non acquitté de plus de 60 s"
    condition_threshold {
      filter = join(" AND ", [
        "resource.type = \"pubsub_subscription\"",
        "metric.type = \"pubsub.googleapis.com/subscription/oldest_unacked_message_age\"",
        "NOT resource.labels.subscription_id = monitoring.regex.full_match(\".*-dlq-inspect\")",
      ])
      comparison      = "COMPARISON_GT"
      threshold_value = 60
      duration        = "0s"
      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_MAX"
      }
      trigger { count = 1 }
    }
  }

  alert_strategy {
    auto_close = "1800s"
  }

  documentation {
    mime_type = "text/markdown"
    subject   = "Pixelwar ${var.environment} : un worker prend du retard"
    content   = "Le plus vieux message de l'abonnement indiqué par l'incident attend depuis plus de 60 s. Regarder les codes de réponse du worker (429 : instances saturées, 5xx : erreur technique) et ses logs : docs/events.md, section 7.3."
  }
}
