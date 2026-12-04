# Audit IAM : moindre privilège

Audit du 4 décembre 2026, au commit `b47becf` de `prod`. Les deux écarts
principaux ont été corrigés dans `infra/iam` (#228), puis appliqués en dev et en
prd le même jour. Inventaire de référence des rôles : [iam.md](iam.md).

## Synthèse

Le moindre privilège est globalement respecté. Aucun compte de service n'a
`owner` ou `editor`, aucune clé de compte de service n'a été créée à la main,
et les policies réelles correspondent au code. Les écarts se concentraient sur
la CI : le compte de déploiement pouvait modifier la policy de son propre compte
de service, et un de ses rôles était bien plus large que son usage. Ces deux
écarts sont corrigés.

| Gravité | Écart | Où | Statut |
| --- | --- | --- | --- |
| Moyenne | Le déployeur pouvait modifier la policy de son propre compte et de celui du planificateur : ajouter un compte Gmail externe, ou ouvrir son accès à `prd-plan`, que n'importe quelle branche peut utiliser | `roles/iam.serviceAccountAdmin` de `github-terraform` | Corrigé |
| Faible | Sur les 60 permissions de `roles/logging.configWriter`, seules les 5 `logging.notificationRules.*` servent (alertes basées sur les logs). Le rôle permettait aussi d'exporter les logs vers un autre projet | `deployer_roles` (`infra/iam`) | Corrigé |
| Faible | Le planificateur lit les documents Firestore et les logs de prd, et n'importe quelle branche peut l'utiliser | `roles/viewer`, environnement GitHub `prd-plan` | Accepté |
| Faible | Le déployeur dev est utilisable depuis n'importe quelle branche (Deploy et Destroy manuels) | environnement GitHub `dev` | Ouvert |
| Faible | Le fournisseur OIDC vérifie le nom du dépôt, pas son identifiant | `infra/iam/iam.tf` | Ouvert |
| Info | Un éditeur humain peut agir en tant que `github-terraform` et obtenir ses droits IAM | `roles/editor`, imposé par le sujet (§1.3) | Accepté |
| Info | Les comptes par défaut Compute et App Engine sont actifs, sans rôle ; le compte Cloud Build historique garde `cloudbuild.builds.builder` | dev et prd | Ouvert |

Déjà conforme :

- un compte par fonction, avec des rôles posés sur la ressource utilisée
  (secret par secret, bucket par bucket) ;
- l'attribution de rôles par la CI limitée à huit rôles d'exécution ;
- les pods runners sans identité Google ;
- Grafana en lecture seule derrière IAP.

## Périmètre et méthode

Deux projets audités, `cloud-pixelwar-dev` et `cloud-pixelwar-prod`, au commit
`b47becf` de `prod`. Chaque attribution déclarée en Terraform a été comparée à
la policy réellement en place, lue en lecture seule avec `gcloud` et `kubectl`
le 4 décembre 2026.

- **Code lu** : `infra/iam` (identités CI, Workload Identity Federation, rôles
  personnalisés), `infra/access` (humains), puis toutes les attributions des
  stacks `bootstrap`, `foundation`, `serverless`, `gateway`, `frontend`,
  `runners` et `grafana`.
- **Réel lu** : policy IAM des deux projets, policies posées sur les comptes de
  service, les secrets et les buckets, fournisseur OIDC GitHub, environnements
  GitHub, comptes Kubernetes des runners.
- **Hors périmètre** : les permissions de la GitHub App des runners côté GitHub,
  et les règles de sécurité Firestore (accès des navigateurs, pas IAM).

## Comptes de service applicatifs et d'infrastructure

Tous les comptes d'exécution sont conformes. Chaque fonction a son propre
compte, avec des rôles de télémétrie au niveau du projet. Ses autres droits sont
posés sur la ressource exacte qu'elle utilise. Il y a 62 comptes en prd et 43 en
dev, aucun n'a de clé créée à la main.

| Identité | Rôles sur le projet | Sur une ressource précise | Verdict |
| --- | --- | --- | --- |
| Fonctions : `web-proxy`, `auth-proxy`, `discord-proxy`, `command-worker`, `discord-notifier`, `quota-reserver`, `admin-worker`, `tile-reader`, `render-worker`, `snapshot-worker`, `snapshot-notifier`, `overview-worker`, `draw-shard-0` à `15` (`0` à `7` en dev) | `logging.logWriter`, `monitoring.metricWriter`, `cloudtrace.agent`, `telemetry.tracesWriter`. En plus, `datastore.user` pour celles qui écrivent (draw-shards, `quota-reserver`, `admin-worker`), `datastore.viewer` pour celles qui lisent | `secretAccessor` secret par secret ; rôle Storage bucket par bucket ; `serviceAccountTokenCreator` sur lui-même pour signer des URL (`tile-reader`, `snapshot-notifier`) | Conforme. Firestore ne se restreint pas par collection en IAM, et le projet n'a qu'une base |
| `invoke-*` (23 en prd, 15 en dev) | aucun | `run.invoker` sur sa seule fonction ; l'agent Pub/Sub est son seul `tokenCreator` | Conforme : l'identité qui appelle un worker n'est pas celle qui exécute son code |
| `session-signer` | aucun | `auth-proxy` est son seul `tokenCreator` | Conforme : signe les JWT de session sans clé |
| `function-builder` | `logging.logWriter` ; `storage.objectViewer` limité par condition aux sources préparées par Cloud Functions | `objectViewer` sur le bucket des sources, `artifactregistry.writer` sur le dépôt `pixelwar` | Conforme |
| `frontend` | aucun | aucun | Conforme. Seul service public (`allUsers` en `run.invoker`), exception prévue par SEC-01 |
| `grafana` (prd) | `monitoring.viewer` en prd et en dev | seul l'agent IAP peut l'invoquer | Conforme |
| `gke-nodes` (prd) | `logging.logWriter`, `monitoring.metricWriter`, `artifactregistry.reader` | aucun | Conforme. `artifactregistry.reader` pourrait viser le seul dépôt `pixelwar` |
| `external-secrets` (prd) | aucun | `secretAccessor` sur `arc-github-app` seulement | Conforme (détail dans la partie cluster) |
| Comptes par défaut : Compute, App Engine, Cloud Build historique | aucun, sauf `cloudbuild.builds.builder` pour Cloud Build | aucun | Inutilisés : les deux premiers sont actifs sans rôle |

Seul détail : `overview-worker` a `storage.objectAdmin` sur son bucket alors que
`storage.objectUser` suffirait. Avec l'accès uniforme activé sur le bucket,
l'écart est sans effet pratique.

## CI/CD GitHub Actions

La CI s'authentifie sans clé, par Workload Identity Federation. Seul
l'environnement GitHub `prd` impose une revue. Le fournisseur OIDC n'accepte que
le dépôt `Xekko1629/cloud-pixelwar-eliottmth` et ses quatre environnements.
Chaque compte n'accepte qu'un seul environnement.

```mermaid
flowchart LR
    subgraph GH["Environnements GitHub"]
        E1["prd<br/>relecteur, prod et tags v*"]
        E2["prd-plan<br/>aucune protection"]
        E3["dev<br/>aucune protection"]
        E4["dev-plan<br/>aucune protection"]
    end
    subgraph PRD["cloud-pixelwar-prod"]
        T1["github-terraform<br/>écriture, IAM délégué"]
        P1["github-planner<br/>lecture : roles/viewer"]
    end
    subgraph DEV["cloud-pixelwar-dev"]
        T2["github-terraform<br/>écriture, IAM délégué"]
        P2["github-planner<br/>lecture : roles/viewer"]
    end
    E1 --> T1
    E2 --> P1
    E3 --> T2
    E4 --> P2
    E2 -.->|"lien que le déployeur prd pouvait ajouter, corrigé"| T1
```

Les flèches pleines sont les liaisons en place. La flèche en pointillés n'a
jamais existé : c'est celle que le déployeur prd pouvait créer lui-même avec
`iam.serviceAccountAdmin`, avant la correction.

Les workflows lancés depuis un fork ne reçoivent pas de jeton OIDC. « Aucune
protection » vise donc les collaborateurs du dépôt, pas le public.

### Déployeur `github-terraform`

Il n'a ni `editor` ni `owner`. Il a un rôle prédéfini par type de ressource
gérée, et chaque rôle correspond à des ressources présentes dans le code. Les
rôles ci-dessous sont ceux constatés lors de l'audit ; la section
Recommandations décrit ce qui a changé.

- **Ressources** : `storage.admin`, `artifactregistry.admin`,
  `cloudfunctions.admin`, `run.admin`, `pubsub.admin`, `datastore.owner`,
  `firebaserules.admin`, `serviceusage.apiKeysAdmin`, `cloudscheduler.admin`,
  `apigateway.admin`, `serviceusage.serviceUsageAdmin`, `compute.networkAdmin`,
  `monitoring.editor`, `logging.configWriter`, et `container.admin` en prd
  seulement.
- **Identités** : `iam.serviceAccountAdmin`, `iam.serviceAccountUser`.
- **IAM du projet** : `resourcemanager.projectIamAdmin`, mais une condition le
  limite à huit rôles d'exécution (télémétrie, `datastore.user` et
  `datastore.viewer`, `artifactregistry.reader`, `storage.objectViewer`). Il ne
  peut pas attribuer `owner`, `editor` ni `projectIamAdmin`.
- **Rôles personnalisés** : `deployerManagedServiceBind` (une permission),
  `deployerSecretIamPolicy` sur chaque secret d'application,
  `deployerServiceAccountIamPolicy` sur `external-secrets`. Il lit aussi
  `arc-github-app` pour gérer les variables `RUNNER_*`.

Écarts :

- **`iam.serviceAccountAdmin` couvrait tous les comptes du projet, y compris le
  sien (corrigé).** Il donne `iam.serviceAccounts.setIamPolicy`. Un déploiement
  prd validé pouvait donc ajouter un compte Gmail externe comme `tokenCreator`
  de `github-terraform`, ou lier ce compte à `prd-plan`. L'accès du déployeur
  aurait alors survécu sans revue. Le projet n'a pas d'organisation, donc aucune
  politique ne bloque les membres externes.
- **`logging.configWriter` était bien plus large que son usage (corrigé).**
  Aucune ressource `google_logging_*` n'est déclarée, mais les deux alertes
  basées sur les logs (`infra/foundation`, `infra/serverless`) exigent
  `logging.notificationRules.create`, que seuls ce rôle et `logging.admin`
  portent. Ce sont 5 permissions sur 60 ; le reste inclut
  `logging.sinks.create`, qui permet d'exporter les logs vers un projet tiers.
- **`monitoring.editor` est plus large que le besoin.** Le code gère 5 politiques
  d'alerte et 1 canal de notification ; `monitoring.alertPolicyEditor` et
  `monitoring.notificationChannelEditor` suffisent.
- **Les rôles admin incluent `setIamPolicy` sur leurs ressources** : un bucket ou
  un service pourrait être rendu public. C'est atténué par la prévention d'accès
  public imposée sur les buckets et par les jobs `no-public-dev` et
  `no-public-prd` de chaque release.

### Planificateur `github-planner`

Il a `roles/viewer`, `firebaserules.viewer`, `serviceusage.apiKeysViewer`,
`plannerResourceIamRead` (lecture de quatre types de policies) et
`objectViewer` sur le bucket des sources. Il ne peut rien modifier. Mais
`roles/viewer` compte 6 352 permissions, dont `datastore.entities.get` et `list`
(documents Firestore) et `logging.logEntries.list`. Comme `prd-plan` n'a pas de
protection, tout collaborateur peut lire les données prd depuis une branche.
Ces personnes sont déjà éditrices du projet : le risque est faible.

### Environnement `dev` et fournisseur OIDC

- `dev` n'a ni relecteur ni restriction de branche : Deploy et Destroy manuels
  fonctionnent depuis n'importe quelle branche. C'est un choix documenté dans
  [ci.md](ci.md), et l'impact reste limité au projet dev.
- La condition du fournisseur porte sur `assertion.repository`, c'est-à-dire le
  nom du dépôt. Un nom peut être repris après une suppression ou un renommage ;
  `repository_id` et `repository_owner_id` ne changent jamais.

## Cluster GKE (prd)

Les pods du cluster n'obtiennent aucune identité Google, sauf External Secrets,
qui ne lit qu'un secret. Les jobs CI exécutés sur les runners s'authentifient
par l'OIDC de GitHub, pas par le cluster.

- **Runners** : les pods utilisent les comptes Kubernetes
  `pixelwar-small-gha-rs-no-permission` et
  `pixelwar-medium-gha-rs-no-permission`. Aucun RoleBinding ni
  ClusterRoleBinding ne les vise, et aucun n'est lié à un compte Google.
- **Métadonnées des nœuds** : le pool `runners` est en mode `GKE_METADATA`. Un
  job ne peut donc pas récupérer le jeton du compte `gke-nodes`.
- **External Secrets** : `external-secrets/external-secrets` est le seul compte
  Kubernetes lié à un compte Google, `external-secrets@`. Ce compte n'a que
  `secretAccessor` sur `arc-github-app`.
- **Nœuds** : `gke-nodes` n'a que trois rôles (logs, métriques, lecture
  d'images).
- **Contrôleur ARC** : il garde les rôles Kubernetes du chart
  `gha-runner-scale-set-controller` 0.14.2, non modifiés et non audités ici.
- **Déployeur** : `container.admin` (prd seulement) donne tous les droits sur
  l'API Kubernetes. Helm en a besoin pour les CRD et les rôles ARC à l'échelle
  du cluster.

## Accès humains

Les accès humains sont limités à ce que le sujet impose, plus des accès ciblés.
Seul le rôle `editor` est large, et il est requis. Aucune liaison publique
n'existe en dehors du frontend.

| Accès | Comptes | Portée | Verdict |
| --- | --- | --- | --- |
| `roles/owner` | 1 (créateur des projets) | dev et prd | Hors Terraform. À garder comme accès de secours |
| `roles/editor` | 3 (équipe et enseignant), via `infra/access` | dev et prd | Imposé par le sujet (§1.3), voir ci-dessous |
| `secretmanager.secretAccessor` | 3 développeurs | `discord-bot-token` et `discord-application-id` de dev seulement | Conforme |
| `iap.httpsResourceAccessor` | liste `grafana_viewers` | service `grafana` seulement | Conforme. `editor` ne l'inclut pas |
| `billing.viewer` | enseignant | compte de facturation | Conforme |

`editor` inclut `iam.serviceAccounts.actAs` sur tous les comptes, dont
`github-terraform`. Un éditeur peut donc exécuter du code avec les droits du
déployeur, y compris ses droits IAM, que `editor` n'a pas. Il contourne ainsi la
revue des déploiements prd. C'est accepté tant que le sujet impose `editor` ;
aucun rôle plus étroit n'est possible sans changer cette exigence.

Le bucket du state Terraform n'a pas de liaison explicite. Les liaisons
historiques de Cloud Storage le rendent lisible par les éditeurs et le
planificateur, et modifiable par les éditeurs. Le state ne contient aucune
valeur de secret : elles sont ajoutées à la main dans Secret Manager.

## Recommandations

Les deux écarts réels sont corrigés dans `infra/iam`. Les stacks `iam` et
`access` s'appliquent à la main (`scripts/apply-manual.sh`), dev puis prd.

- [x] **Réduire `logging.configWriter` à ce qui sert**

  Le rôle personnalisé `deployerLogAlertRules` (`deployer-iam.tf`) ne garde que
  les 5 permissions `logging.notificationRules.*` des alertes basées sur les
  logs. Effet : plus aucun export de logs possible. Retirer le rôle sans le
  remplacer aurait cassé ces alertes.

- [x] **Interdire au déployeur de modifier la policy de `github-terraform` et
  `github-planner`**

  La solution prévue d'abord, une condition sur `resource.name`, est impossible :
  les conditions IAM ne prennent pas en charge cet attribut pour les comptes de
  service. Mise en place (`ci-identities.tf`) :

  1. `iam.serviceAccountAdmin` est remplacé par le rôle personnalisé
     `deployerServiceAccountAdmin`, sans `setIamPolicy`, liaisons de tags ni de
     clés d'API ;
  2. les deux comptes CI portent le tag `ci-identity=protected` ;
  3. le déployeur reçoit `deployerServiceAccountIamPolicy` sur le projet, avec la
     condition `!resource.matchTagId(...)`, qui exclut les comptes tagués.

  Retirer le tag demande `roles/resourcemanager.tagUser`, que le déployeur n'a
  pas et ne peut pas s'attribuer. Les tags sur les comptes de service sont en
  Pre-GA, et le Policy Troubleshooter ne les lit pas encore. La règle a donc été
  vérifiée en dev le 4 décembre 2026, en interrogeant IAM en tant que déployeur
  (`testIamPermissions`) : `setIamPolicy` refusé sur `github-terraform` et
  `github-planner`, accordé sur `session-signer`, `tile-reader`,
  `snapshot-notifier` et un invoker ; `logging.sinks.create` refusé,
  `logging.notificationRules.create` accordé.

  Risque résiduel : le déployeur peut toujours créer un nouveau compte de
  service et l'ouvrir à un compte externe. Ce compte n'aurait que ce que le
  déployeur sait déléguer : les huit rôles d'exécution et des droits sur des
  ressources précises, comptes d'exécution compris. Il n'aurait pas
  l'administration IAM du projet et ne pourrait pas toucher aux comptes CI.
  C'est inhérent à une CI qui gère l'IAM.

- [ ] **Ancrer le fournisseur OIDC sur les identifiants du dépôt**

  Mapper `repository_id` et `repository_owner_id`, puis les ajouter à
  `attribute_condition` (`infra/iam/iam.tf`). Effet : un dépôt recréé sous le
  même nom est refusé.

- [ ] **Remplacer `monitoring.editor` par `monitoring.alertPolicyEditor` et
  `monitoring.notificationChannelEditor`**

  Ces deux rôles couvrent les 5 politiques d'alerte et le canal gérés par le
  code. À confirmer par un plan des stacks qui déclarent des alertes.

- [ ] **Restreindre l'environnement `dev` à la branche `prod` et aux tags `v*`**

  Seulement si personne ne déploie une branche en dev : `deploy_branch_patterns`
  et `deploy_tag_patterns` dans `infra/iam/dev.tfvars`. Sinon, garder le choix
  décrit dans [ci.md](ci.md).

- [ ] **Désactiver les comptes par défaut Compute et App Engine**

  Vérifier d'abord qu'aucun service ne s'exécute sous ces comptes. Faire de même
  pour le compte Cloud Build historique avant de lui retirer
  `cloudbuild.builds.builder`.

- [ ] **Ajustements mineurs**

  `artifactregistry.reader` de `gke-nodes` sur le seul dépôt `pixelwar` ;
  `storage.objectUser` au lieu de `objectAdmin` pour `overview-worker`.

À garder tels quels :

- `roles/viewer` du planificateur : un plan Terraform doit lire tous les types de
  ressources ;
- `editor` des humains : imposé par le sujet ;
- `datastore.user` au niveau du projet : Firestore n'offre pas de restriction
  plus fine en IAM.
