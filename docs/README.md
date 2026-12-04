# Documentation technique

## Installation et exploitation

- [Outillage et préparation du poste](outillage.md)
- [Installation initiale, déploiement, reprise et suppression](deployment.md)
- [Configuration GCP, quotas et maîtrise des coûts](gcp.md)
- [Accès humains et lecture des secrets Discord dev](../infra/access/README.md)
- [Création, alimentation et rotation des secrets](../infra/iam/SECRETS.md)
- [Déploiement du stack serverless](../infra/serverless/README.md)
- [Gateway, contrat des backends et migration des states](../infra/gateway/README.md)
- [Frontend : image, configuration et service Cloud Run](../infra/frontend/README.md)
- [Grafana : accès par IAP, mise en service et diagnostic](../infra/grafana/README.md)

## Développement et intégration

- [Contribution, signature et releases](gitflow.md)
- [Fonctionnement des workflows CI/CD](ci.md)
- [Tests applicatifs et émulateurs](testing.md)
- [Structure, construction et déploiement des fonctions](functions.md)
- [Enregistrement des commandes Discord](discord-commands.md)
- [Installation, vérification et retrait de la sonde Discord hello](discord-hello.md)
- [Proxy Discord Q2 : contrat et tests locaux](discord-proxy.md)
- [Déploiement dev du parcours `/draw` et checklist de test](deploy-draw-path.md)
- [Déploiement dev du parcours web et checklist de test](deploy-web-path.md)
- [Cahier de test avant soutenance (dev, puis prd)](cahier-de-test.md)
- [Déploiement dev du parcours `/admin` et checklist de test](deploy-admin-path.md)
- [Déploiement dev du parcours `/get` (image de la toile) et checklist de test — BOT-06](deploy-get-path.md)
- [`/snapshot` : image horodatée, fiche de demande et URL signée — BOT-07a, BOT-07b](snapshot.md)
- [Proxy d'écriture web : `POST /api/pixels` — DRAW-01](web-proxy.md)
- [Réservation du quota web : `quota-reserver` — ADR-0017](quota-reserver.md)
- [Lecteur de la grille pour le web : tuiles, métadonnées et état — SRV-11](tile-reader.md)
- [Vue éloignée : pyramide d'images et URL signées — DATA-05c](overview.md)
- [Temps réel du navigateur : listeners Firestore et Security Rules — DRAW-03a](realtime.md)
- [Command worker : routage, autorisation et relivraisons](command-worker.md)
- [Contrat du calcul des quotas utilisateur](rate-limits.md)
- [Écriture transactionnelle et idempotence — DATA-02](drawing-transactions.md)
- [Draw worker (historique, remplacé par les draw-shards, ADR-0018)](draw-worker.md)
- [Mesure du débit du parcours de dessin](draw-throughput.md)
- [Notifier Discord : réponse au dessin, doublons et expiration](discord-notifier.md)
- [Worker d'administration : `/admin`, pause, effacement et quotas — BOT-08, DATA-04](admin-worker.md)
- [Catalogue des événements Pub/Sub](events.md)
- [Instrumentation et validation de l'observabilité](observability.md)

## Architecture et modules

- [Architecture et frontières de sécurité](architecture.md)
- [Identités et rôles IAM](iam.md)
- [Audit IAM du 4 décembre 2026 : moindre privilège](audit-iam.md)
- [Décisions d'architecture et règles de rédaction](adr/README.md)
- [Module Cloud Run function](../infra/serverless/modules/function/README.md)
- [Module API Gateway](../infra/serverless/modules/api-gateway/README.md)
- [Module topic Pub/Sub et droits publisher](../infra/serverless/modules/pubsub-topic/README.md)

Les procédures correspondent au code de la version consultée. Elles ne
constituent pas un inventaire des ressources réellement déployées. Le suivi
d'avancement et les preuves d'exécution appartiennent aux issues, PR, rapports CI
et au [GitHub Project](https://github.com/users/Xekko1629/projects/3).

## Convention de rédaction

Rédiger les titres et la prose en français, sans traduire les noms de produits,
commandes, chemins ou identifiants d'API. Décrire des contrats et prérequis
vérifiables, pas l'avancement d'un ticket ou l'état supposé d'un environnement.
Les procédures distinguent installation vide, mise à jour et migration ; elles
indiquent la cible, les droits requis, les vérifications et les effets de retrait.
Les notes personnelles et la préparation de présentation ne font pas partie de
la documentation technique versionnée.
