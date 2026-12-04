# Identités et rôles IAM

Inventaire des identités du projet (SEC-01) : qui a quel rôle, sur quelle
ressource, et pourquoi. Il décrit le contrat du code Terraform de cette version.
La vérification de l'état réel passe par les plans, les tests `infra/iam` et le
contrôle [« rien de public »](ci.md#contrôle--rien-de-public--sec-01). Le
dernier audit du moindre privilège, comparé à l'état réel des deux projets, est
dans [audit-iam.md](audit-iam.md).

Règles générales :

- aucune identité de service n'a `roles/owner` ni `roles/editor` ;
- aucun composant n'utilise le compte de service Compute par défaut : chaque
  fonction, service Cloud Run et pool GKE a son propre compte ;
- un rôle est accordé sur la ressource concernée quand c'est possible, et au
  niveau projet seulement quand la ressource n'existe pas encore ou que le rôle
  n'existe qu'à ce niveau (écriture de logs, métriques, traces) ;
- l'identité de build n'a aucun droit runtime, et une identité runtime n'a aucun
  droit de build.

## CI (GitHub Actions)

Les deux identités sont créées par `infra/iam` et utilisées par Workload Identity
Federation, sans clé. L'environnement GitHub sélectionne l'identité :

| Identité | Rôles | Ressource | Justification |
|---|---|---|---|
| `github-terraform` (deployer), environnement `<env>` | `storage.admin`, `artifactregistry.admin`, rôle personnalisé `deployerServiceAccountAdmin` (`iam.serviceAccountAdmin` sans `setIamPolicy`, liaisons de tags ni de clés d'API), `iam.serviceAccountUser`, `cloudfunctions.admin`, `run.admin`, `pubsub.admin`, `datastore.owner`, `firebaserules.admin`, `serviceusage.apiKeysAdmin`, `cloudscheduler.admin`, `apigateway.admin`, `serviceusage.serviceUsageAdmin`, rôle personnalisé `deployerManagedServiceBind` (`servicemanagement.services.bind` seul, pour activer le service géré de la gateway), `monitoring.editor`, rôle personnalisé `deployerLogAlertRules` (`logging.notificationRules.*` seul, pour les alertes basées sur les logs, sans les sinks de `logging.configWriter`), `compute.networkAdmin` | Projet | Un rôle par type de ressource que la CI crée (`deployer_roles`). Les rôles admin couvrent aussi les policies IAM de ces ressources. |
| | `container.admin` | Projet, prd seulement | Cluster des runners, CRD et RBAC des charts Helm (`deployer_cluster_roles`). |
| | `resourcemanager.projectIamAdmin` **sous condition** `modifiedGrantsByRole` | Projet | Ne peut accorder ou retirer que les rôles de `deployer_grantable_roles` : `logging.logWriter`, `monitoring.metricWriter`, `cloudtrace.agent`, `telemetry.tracesWriter`, `datastore.user`, `datastore.viewer`, `artifactregistry.reader`, `storage.objectViewer`. Jamais owner, editor ou un rôle d'admin IAM. |
| | `deployerSecretIamPolicy` (personnalisé) | Chaque secret applicatif | Donner `secretAccessor` au runtime d'une fonction sur son secret. |
| | `deployerServiceAccountIamPolicy` (personnalisé), `iam.serviceAccountUser` | `external-secrets` (prd) | Bindings ajoutés par les stacks jetables sur des comptes persistants. |
| | `deployerServiceAccountIamPolicy` **sous condition** `!resource.matchTagId(ci-identity, protected)` | Projet | Policies des comptes créés par serverless (invokers, `session-signer`, signataires d'URL). Le tag `ci-identity=protected` est posé sur `github-terraform` et `github-planner` : le deployer ne peut pas modifier leur policy, donc ni ouvrir son accès à un autre environnement ni à un compte externe (`ci-identities.tf`). |
| | `secretmanager.secretAccessor` | Secret `arc-github-app` (prd) | Jeton GitHub App de courte durée pour gérer les variables des runners. |
| `github-planner` (planner), environnement `<env>-plan` | `viewer`, `firebaserules.viewer`, `serviceusage.apiKeysViewer` | Projet | Plans de PR en lecture seule. Les deux derniers rafraîchissent les Security Rules et la clé d'API du temps réel (ADR-0015), que `viewer` ne lit pas entièrement. |
| | `plannerResourceIamRead` (personnalisé) : `storage.buckets`, `pubsub.topics`, `pubsub.subscriptions`, `iam.serviceAccounts` `.getIamPolicy` | Projet | Lire les policies que `viewer` ne couvre pas, pour rafraîchir les bindings pendant un plan. |
| | `storage.objectViewer` | Bucket des sources de fonctions | Comparer les archives pendant un plan serverless. |

## Build des fonctions

| Identité | Rôles | Ressource | Justification |
|---|---|---|---|
| `function-builder` | `artifactregistry.writer` | Dépôt `pixelwar` | Pousser l'image construite par Cloud Build. |
| | `storage.objectViewer` | Bucket des sources de fonctions | Lire l'archive soumise. |
| | `storage.objectViewer` **sous condition** | Projet, objets `gcf-v2-sources-<numéro>-<région>/` seulement | Lire la copie que Cloud Functions dépose dans son propre bucket, qui peut ne pas exister au premier bootstrap. |
| | `logging.logWriter` | Projet | Logs de build. |

Le deployer reçoit `iam.serviceAccountUser` au niveau projet pour attacher
`function-builder` et les identités runtime aux fonctions.

## Fonctions et services applicatifs

Chaque fonction (`infra/serverless/modules/function`) a une identité runtime
portant son nom :

| Identité | Rôles | Ressource | Justification |
|---|---|---|---|
| `<fonction>` (runtime de chaque fonction) | `logging.logWriter`, `monitoring.metricWriter`, `cloudtrace.agent`, `telemetry.tracesWriter` | Projet | Logs JSON, métriques et traces. Ces rôles n'existent qu'au niveau projet. |
| | `secretmanager.secretAccessor` | Les secrets de la fonction uniquement | `discord-hello` : `discord-public-key`. `discord-proxy` : `discord-public-key`, `discord-application-id`. `command-worker`, `admin-worker` : `discord-application-id`, `admin-allowlist`. `draw-shard-<i>`, `discord-notifier` : `discord-application-id`. `auth-proxy` : `discord-application-id`, `discord-oauth-client-secret`. |
| `discord-proxy` | `pubsub.publisher` | Topic `discord-command` | Publier les commandes vérifiées. |
| `command-worker` | `pubsub.publisher` | Topics `pixel-draw-web`, `pixel-rejected`, `admin-requested`, `command-rejected` | Publier un `/draw` (avec son `shard`), le refus de quota d'un `/draw`, un `/admin` autorisé ou un refus (ADR-0018). |
| | `run.invoker` | Service `quota-reserver` | Réserver le quota d'un pixel Discord (ADR-0018). |
| `admin-worker` | `datastore.user` | Projet | Écrire `config/global`, `ratelimit_overrides`, `admin_events`, et purger les anciennes tuiles. |
| `draw-shard-<i>` | `datastore.user` | Projet | Lots de tuiles et deltas, `config/global` (bornes), `users/{uid}.last_rejection` d'un refus (ADR-0018). Rôle Firestore disponible seulement au niveau projet. |
| | `pubsub.publisher` | Topics `pixel-processed`, `pixel-rejected` | Publier le résultat d'un pixel Discord. |
| `web-proxy` | `pubsub.publisher` | Topic `pixel-draw-web` | Publier un événement par pixel dessiné sur le web, avec son `shard` (ADR-0014, ADR-0018). |
| `tile-reader` | `datastore.viewer` | Projet | Lire tuiles, métadonnées, `config/global` et le document de l'appelant. Jamais d'écriture. |
| `auth-proxy` | `iam.serviceAccountTokenCreator` | `session-signer` seulement | Signer les JWT de session avec `signJwt` (ADR-0012). |
| `invoke-<hash>` (un par worker) | `run.invoker` | Le service du worker | Identité OIDC de l'abonnement push Pub/Sub. Les workers sont en ingress interne. |
| `pixelwar-gateway` | `run.invoker` | Chaque backend routé par la gateway | Seule identité qui appelle les proxys. Les proxys sont en ingress `ALLOW_ALL`, mais protégés par IAM. |
| `session-signer` | aucun | — | Émetteur des JWT. Ne porte aucun rôle et n'exécute aucun code. Google garde ses clés, la gateway vérifie les jetons avec sa clé publique. |
| `frontend` | aucun | — | Sert les fichiers statiques. Le service est le seul public (`allUsers` en `run.invoker`, ADR-0011). |

## Agents de service Google

| Identité | Rôles | Ressource | Justification |
|---|---|---|---|
| Agent Pub/Sub (`service-<numéro>@gcp-sa-pubsub`) | `iam.serviceAccountTokenCreator` | L'invoker de chaque worker abonné (`command-worker`, chaque `draw-shard-<i>`, `discord-notifier`, `admin-worker`, …) | Émettre le jeton OIDC des pushes. |
| | `pubsub.publisher` | Le topic `<abonnement>-dlq` de chaque abonnement | Router les messages en échec vers la dead letter queue. |
| | `pubsub.subscriber` | Chaque abonnement push | Retirer de l'abonnement un message transféré en dead letter. |

Les autres agents (Cloud Build, Cloud Functions, Cloud Run, Artifact Registry,
GKE…) reçoivent leurs rôles `*.serviceAgent` de Google à l'activation des APIs.
Terraform ne les gère pas.

## Cluster des runners (prd)

| Identité | Rôles | Ressource | Justification |
|---|---|---|---|
| `gke-nodes` | `logging.logWriter`, `monitoring.metricWriter`, `artifactregistry.reader` | Projet | Logs et métriques des nœuds, téléchargement des images. Les deux pools l'utilisent à la place du compte Compute par défaut. |
| `external-secrets` | `secretmanager.secretAccessor` | Secret `arc-github-app` | Copier la GitHub App dans le cluster pour ARC. |
| | `iam.workloadIdentityUser` accordé au KSA `external-secrets/external-secrets` | `external-secrets` | Workload Identity, sans clé. |

## Grafana (prd)

| Identité | Rôles | Ressource | Justification |
|---|---|---|---|
| `grafana` | `monitoring.viewer` | Projets prd et dev | Lire les métriques affichées (OBS-06), rien d'autre. |
| Agent IAP (`service-<numéro>@gcp-sa-iap`) | `run.invoker` | Service `grafana` | Seul invoker : IAP appelle Grafana après avoir vérifié la personne. |

## Accès humains

`infra/access` (appliqué à la main) donne `roles/editor` aux membres de l'équipe
et à l'encadrant, `billing.viewer` à l'encadrant sur le compte de facturation, et,
en dev seulement, `secretAccessor` sur les secrets Discord du bot. En prd, les membres
de l'équipe ont `iap.httpsResourceAccessor` sur le seul service Grafana. Le détail est
dans [le README d'access](../infra/access/README.md).

## Ajouter une identité ou un rôle

1. Créer un compte par composant, jamais un compte partagé.
2. Donner le rôle sur la ressource quand elle existe. Un nouveau rôle accordé au
   niveau projet par la CI doit être ajouté à `deployer_grantable_roles`, sinon
   l'apply est refusé.
3. Ajouter la ligne dans ce tableau, dans la même PR.
