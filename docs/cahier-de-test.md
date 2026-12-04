# Cahier de test avant soutenance

Cahier rédigé le 02/12/2026, à partir du sujet (§2 à §5), des tickets ouverts du GitHub
Project et des checklists `deploy-*.md`. Il couvre la recette de la bascule draw-shards
(ADR-0018) en dev, puis la répétition en prd.

## Règles

- **Environnement** : tous les tests d'écriture se font en **dev** (`cloud-pixelwar-dev`). En
  prd (`cloud-pixelwar-prod`), uniquement des tests sans écriture, sauf la démo répétée et
  validée par l'équipe.
- **Cocher** une ligne seulement après l'avoir **réellement exécutée**, avec la date, l'heure
  et l'initiale de la personne. Ajouter une preuve : capture, lien Logs Explorer ou id de run.
- **Échec** : noter ce qui a été observé, puis ouvrir ou compléter le ticket cité.
- **Aucun secret** dans le cahier, les captures ou les tickets : pas de token de session, de
  token Discord, d'URL signée complète ni d'id Discord en clair.
- **Notation des personnes** : A = Xekko1629, B = BenjaminMelinette, C = IncognitoDevelopper.

## 1. Écarts connus, à trancher avant la soutenance

| # | Écart | Constat (02/12) | Exigence | Proposition |
| --- | --- | --- | --- | --- |
| E1 | `/snapshot` et `/get` répondaient « zone peinte trop grande » | En dev, la zone peinte va de x = −26 220 à 146 451 et de y = −6 858 à 51 399 (`config/global.bounds`). Le rendu ne lisait que les tuiles 64 × 64 (65 536 au plus, soit 16 384 px de côté) et comptait toutes celles de la version. | Sujet §3.2 : `/get` rend l'état courant, `/snapshot` une image horodatée de la grille ; §3.3 : grille infinie. | **Corrigé sur `fix/rendu-grille-tracabilite`** : tuiles des seules régions de la zone ; au-delà de 4096 px, images de la vue éloignée (bucket `overview`, `storage.objectViewer`). À retester (D10, D11) après le deploy de cette branche. |
| E2 | Un pixel **web** ne se suivait plus jusqu'à l'écriture par son `correlation_id` | Depuis ADR-0018, le shard journalisait un lot (`draw.shard.batch`) sans `correlation_id`. Constat 04/12 en dev (`web-proxy-00012-dow`) et prd (`web-proxy-00003-mew`) : `draw-shard` écrit bien `correlation_ids`, mais `web.proxy.published` (et `partially_refused`) sortaient encore avec `correlation_id: null` et sans lien `logging.googleapis.com/trace`. | Sujet §4 : « A single request must be traceable end to end using a correlation ID ». OBS-03 (#75). | `draw.shard.batch` corrigé (PR #217/#223). **Correction locale (04/12)** dans `web-proxy/src/index.ts` et `shared/src/observability/logger.ts` : `correlation_id` et champs trace attachés à `web.proxy.published` et `partially_refused`. À déployer puis retester (`O2`, `O9`). |
| E3 | `/snapshot` était réservé aux admins | Pas de réponse de l'encadrant (BOT-07a #54). | Sujet §3.2 : aucune restriction. | **Ouvert à tous sur `fix/rendu-grille-tracabilite`** (02/12). Réenregistrer les commandes (`npm run discord:commands -- --snapshot --apply …`) en dev, puis en prd. |
| E4 | Cloud Trace pas forcément initialisé | OBS-07 (#129) ouvert. Vérifié le 04/12 via l'API Cloud Trace : des traces applicatives (`discord-proxy` → `command-worker` → `snapshot-worker` → `snapshot-notifier`, `web.pixels.draw`) sont bien stockées en **dev** et en **prd**. | Sujet §4 : traces. | Stockage actif en dev et prd ; conserver #129 ouvert côté A pour le provisionnement déclaratif reproductible de `_Trace`. Faire `O3` dans la console après déploiement. |
| E5 | Titres Grafana « draw-worker » | Les requêtes lisaient déjà `draw-shard-*`. | Clarté de la démo. | **Corrigé sur `fix/rendu-grille-tracabilite`** (titres « draw-shards »). |

## 2. Prérequis

| # | Prérequis | Qui | Fait |
| --- | --- | --- | --- |
| P1 | Run `Deploy` dev vert sur le commit testé (id du run noté) | B | |
| P2 | URL de la gateway et du frontend : sorties Terraform `gateway` et `serverless` | B | |
| P3 | Serveur Discord de test ; un compte admin (dans `admin-allowlist`) et un compte **non admin** | B | |
| P4 | Deux navigateurs connectés au site avec deux comptes Discord différents | C | |
| P5 | Accès Grafana par IAP pour les trois membres (`grafana_viewers`) | A | |
| P6 | Rôle de lecture Logging/Monitoring/Trace en dev et prd pour les trois membres | A | |
| P7 | Files des abonnements `draw-shard-*` vides avant les tests de charge | B | |

## 3. Bot Discord (sujet §3.2 ; BOT-05 à BOT-09)

Chaîne attendue pour chaque commande : gateway → `discord-proxy` → `discord-command` →
`command-worker` → worker, puis réponse différée modifiée.

| # | Test | Résultat attendu | Où vérifier | Ticket | Exécute | Fait (date, qui) |
| --- | --- | --- | --- | --- | --- | --- |
| D1 | Requête mal signée sur `/discord/interactions` | `401`, avant tout traitement | `curl` sur la gateway ; log `discord-proxy` | TEST-02 #81 | C | |
| D2 | URL d'interactions enregistrée dans le portail Discord (PING) | Discord accepte l'URL | Portail développeur | BOT-03 | B | |
| D3 | `/draw x:10 y:10 color:5` | « en cours », puis « Pixels appliqués : 1 » en quelques secondes | Discord ; site (pixel visible en direct) | BOT-05 | C | |
| D4 | `/draw` avec une couleur hexadécimale ou une valeur de palette invalide | Refus explicite, rien d'écrit | Discord | BOT-05 | C | |
| D5 | 21 `/draw` dans la minute (limite par défaut 20) | Le 21e : « Quota dépassé » ; aucun message vers un shard | Discord ; log `command-worker` | DATA-03 | A | |
| D6 | `/admin ratelimit user:@compte limit:2`, puis 3 `/draw` | Le 3e refusé ; remettre ensuite `limit:20` | Discord ; `ratelimit_overrides/<id>` | BOT-08 | A | |
| D7 | `/admin pause`, puis `/draw` **et** un dessin web | Les deux refusés (`paused`) ; `/admin resume` les rétablit | Discord ; site | BOT-08 | C | |
| D8 | `/admin size width:20000 height:20000`, puis `/draw x:30000 y:0 color:1`, puis `/admin size` sans option | Refus « hors de la grille » ; la grille redevient infinie | Discord | BOT-08 | A | |
| D9 | `/admin pause` lancé par le compte non admin | Refus visible par lui seul ; `config/global` inchangé | Discord ; Firestore | BOT-08 | A | |
| D10 | `/get` | PNG de toute la zone peinte, même très étendue (E1), **en moins de 30 s** : écart entre `discord.proxy.published` et `render.image` (requête R1), à noter | Discord | BOT-06 | C | |
| D11 | `/snapshot` | Lien d'URL signée ; l'image de toute la zone peinte s'ouvre (E1), **en moins de 30 s** : écart entre `discord.proxy.published` et `snapshot_notifier.posted` (R1), à noter | Discord | BOT-07a/b #54 #55 | C | |
| D12 | URL publique de l'objet du snapshot (`https://storage.googleapis.com/<bucket>/<objet>`), sans signature | Erreur d'accès (`403`) | Navigateur privé | BOT-07b #55 | A | |
| D11b | `/snapshot` lancé par le compte **non admin** | Lien d'URL signée, comme pour un admin (E3) | Discord | BOT-07a #54 | C | |
| D13 | Nom de l'objet | `snapshots/<date ISO>_<event_id>.png` ; aucun token dans les métadonnées (`x-goog-meta-*`) | Console GCS | BOT-07a #54 | B | |
| D14 | `/admin clear` (en fin de série, dev seulement) | « Grille effacée : version N+1 » ; la toile se vide en direct sur le site | Discord ; site | BOT-08 | B | |
| D15 | DLQ `command-worker`, `discord-notifier-*`, `render-worker`, `snapshot-*`, `admin-worker`, `draw-shard-*` | Vides | Console Pub/Sub ; panneau DLQ de Grafana | SRV-05 #35 | B | |

## 4. Site web (sujet §3.4 ; WEB-0x, DRAW-0x)

| # | Test | Résultat attendu | Où vérifier | Ticket | Exécute | Fait |
| --- | --- | --- | --- | --- | --- | --- |
| W1 | Connexion Discord OAuth2 | Scope `identify` seul ; aucun token Discord stocké côté serveur | Écran d'autorisation ; `auth-proxy` | WEB-02a/b | A | |
| W2 | `POST /api/pixels` sans session | `401` de la gateway | `curl` | SRV-04c | A | |
| W3 | Appel direct de l'URL `run.app` d'un proxy | `403` (proxy) ou `404` (worker en ingress interne) | `curl` | TEST-02 #81 | A | |
| W4 | Navigateur 1 dessine, navigateur 2 regarde la même zone | Le pixel apparaît dans le navigateur 2 sans recharger | Les deux écrans | DRAW-03a, DRAW-06 | B | |
| W5 | Onglet Réseau des outils de développement pendant 1 minute sans action | Aucune requête périodique : seulement le flux Firestore `Listen` | DevTools | Sujet §3.4 (pas de polling) | B | |
| W6 | Couper le réseau 30 s, puis le rétablir | La toile rattrape les pixels manqués | Écran | DRAW-03b | B | |
| W7 | Clic sur un pixel | Auteur (pseudo, jamais l'id Discord) et date | Panneau d'inspection | WEB-04 | B | |
| W8 | Pinceau de taille 1, puis 5, puis la taille maximale | Plusieurs pixels par trait ; un trait trop long est accepté en partie (quota) | Écran ; réponse `202` | WEB-05 | A | |
| W9 | Quota restant affiché, puis mis à jour après un trait | Le compteur baisse, puis remonte avec la minute | Écran | DRAW-04 | A | |
| W10 | Pan et zoom jusqu'à x = 100 000 ; vue éloignée | Fluide ; la vue éloignée montre les zones peintes lointaines | Écran ; Performance dans DevTools | WEB-03a-d, WEB-06 #72 | C | |
| W11 | Mesure WEB-06 : FPS au pan/zoom, mémoire, temps de chargement initial, volume reçu par seconde | Valeurs notées avec la date | DevTools | WEB-06 #72 | C | |
| W12 | Deux comptes dessinent le même pixel à la même seconde | Une seule couleur finale, la même partout (le plus récent gagne) | Deux écrans ; `tile_metadata` | Sujet §3.3 | B | |

## 5. Draw-shards (recette de la PR B, ADR-0018)

| # | Test | Résultat attendu | Où vérifier | Exécute | Fait |
| --- | --- | --- | --- | --- | --- |
| S1 | Ressources dev après le deploy | 8 services `draw-shard-0..7` ACTIVE ; plus de `draw-worker` ni de topic `pixel-draw` | Console Cloud Run et Pub/Sub | B | 04/12 B (lecture seule CLI : `draw-shard-0..7` True/internal, `pixel-draw-web` présent, pas de `draw-worker` ni `pixel-draw`) |
| S2 | Logs des shards pendant D3 et W8 | `draw.shard.batch` avec `applied > 0` ; aucun `draw.shard.failed` ni `draw.shard.misrouted` | Logs Explorer (requête R3) | B | |
| S3 | Alerte « Livraisons push refusées vers un draw-shard » | Présente dans Cloud Monitoring, sans incident hors charge | Monitoring > Alerting | A | 04/12 B (politique présente et `enabled: true` en dev via API Monitoring ; absence d'incident hors charge à vérifier en console) |
| S4 | Charge `loadtest publish --shards 8`, puis `shard-report` | Débit et latence notés dans `docs/draw-throughput.md` ; files vidées ; DLQ vides | Grafana ; rapport | A, avec B | |
| S4b | Trait de 20 000 px au pinceau sur une seule région, quota relevé | Plus de pause de 10 à 25 s : relivraisons après 1 à 10 s (`retryPolicy` 1s/10s, 100 tentatives). Noter la durée totale et `age_ms` max ; comparer au 02/12 (81 s) | Logs `draw.shard.batch` ; Pub/Sub `push_request_count` | B | |
| S4c | Shards froids (15 min sans dessin), puis plusieurs traits de 10 000 px sur des régions différentes | Si un shard tourne sur 2 instances (`labels.instanceId` différents, même révision) : `conflicts` > 0 dans `draw.shard.batch`, mais 0 `draw.shard.failed` (sinon `reason` donne la cause) et aucun arrêt de plus de 3 s | Logs `draw.shard.batch` et `draw.shard.failed`, `Starting new instance` | B | |
| S5 | Même mesure en prd après la release (16 shards), **seulement si validée par l'équipe** | Idem | Idem | A, avec B | |
| S6 | Lot de 100 événements au pire (nom de 32 emojis, coordonnées à la limite) | Chaque message fait au plus 64 Kio de données base64 et le parseur réel l'accepte ; un lot plus gros est découpé | `publisher.test.ts` | B | |

## 6. Données, architecture et sécurité (sujet §3.1, §3.3, §5.3)

| # | Test | Résultat attendu | Où vérifier | Ticket | Exécute | Fait |
| --- | --- | --- | --- | --- | --- | --- |
| A1 | `scripts/check-no-public.sh cloud-pixelwar-dev`, puis `cloud-pixelwar-prod` | Seule exception : le service `frontend` | Sortie du script ; job `no-public` | SEC-01 #83 | C | 04/12 B (exécuté en dev et prd : `Rien de public` dans les deux projets, seule exception `frontend`) |
| A2 | Aucune fonction sur le compte de service compute par défaut ; aucun compte applicatif `editor` ou `owner` | Un compte de service par fonction | IAM de la console ; `docs/iam.md` | SEC-01 #83 | C | |
| A3 | Secrets dans Secret Manager ; `git log -p` sans secret | Aucun secret dans le dépôt | Secret Manager ; recherche dans le dépôt | SRV-03 #31 | C | |
| A4 | Workload Identity : un job hors de l'environment `prd` n'obtient pas le compte prd | Échec d'authentification | Run de test | SEC-03 #85 | A | |
| A5 | Buckets `snapshots` et `overview` : `public_access_prevention` actif | `enforced` | Console GCS | SEC-01 #83 | C | 04/12 B (`check-no-public.sh` dev et prd : `public_access_prevention=enforced` confirmé sur `snapshots` et `overview`) |
| A6 | HTTPS partout (gateway, frontend, URL signée) | Aucun `http://` | Navigateur | Sujet §3.1 | C | |
| A7 | Règles Firestore : écrire `deltas` depuis le navigateur | Refusé ; lecture seule de `deltas` et de `config/global` | Console du navigateur | SEC-01 #83 | B | |
| A8 | Diagramme comparé au déployé (8/16 shards, plus de `draw-worker`) | `diagram.py --check` vert ; PNG régénérés | `docs/architecture/` | DOC-02 #87 | C | 04/12 B (`python3 docs/architecture/diagram.py --check` : conforme au code Terraform) |

## 7. Observabilité (sujet §4 ; OBS-0x, DRAW-05, BOT-09)

### 7.1 Requêtes Logs Explorer

Projet dev, ressource `cloud_run_revision`. Les remplacer par leurs requêtes enregistrées
une fois celles-ci créées (OBS-03).

```text
# R1 : une requête Discord ou web de bout en bout, jusqu'au lot du shard qui l'a écrite
jsonPayload.correlation_id="<correlation_id>" OR jsonPayload.correlation_ids:"<correlation_id>"

# R2 : le correlation_id d'un /draw (à lire dans le premier log)
resource.labels.service_name="discord-proxy" jsonPayload.event_type="discord.proxy.published"

# R3 : les lots des shards et leurs erreurs
resource.labels.service_name=~"^draw-shard-" jsonPayload.event_type=~"^draw.shard"

# R4 : erreurs de toutes les fonctions
severity>=ERROR

# R5 : lots invalides et refus partiels de quota
jsonPayload.event_type="draw.shard.invalid" OR jsonPayload.event_type="web.proxy.partially_refused"
```

Un pixel web : la réponse `202` de `POST /api/pixels` donne le `correlation_id`. R1 montre
alors `web-proxy`, `quota-reserver` et le `draw.shard.batch` de chaque shard qui a écrit un
pixel du trait (après E2 ; avant, le shard n'apparaissait pas). Un `/draw` : R1 montre
`discord-proxy`, `command-worker`, `quota-reserver`, `draw-shard-<i>` et `discord-notifier`.

### 7.2 Tests

| # | Test | Résultat attendu | Où vérifier | Ticket | Exécute | Fait |
| --- | --- | --- | --- | --- | --- | --- |
| O1 | Suivre un `/draw` avec R2 puis R1 | Les 5 services avec le même `correlation_id` ; aucun token dans les logs | Logs Explorer | BOT-09 #57, OBS-03 #75 | **A, B et C** | |
| O2 | Suivre un trait web avec R1 | `web-proxy`, `quota-reserver`, puis les lots `draw-shard-<i>` qui ont écrit le trait | Logs Explorer | OBS-03 #75 | **A, B et C** | |
| O3 | Depuis un log de O1, « Afficher la trace » | Trace reliée dans Cloud Trace, avec des spans proxy, puis worker | Cloud Trace | OBS-03, OBS-07 #129 | **A, B et C** | |
| O4 | Grafana, variable « dev » : lire les 8 panneaux pendant S4 | Requêtes, erreurs, attente d'un pixel, pixels par seconde, file, DLQ, instances et nœuds, runners : tous non vides | Grafana | OBS-06 #79, OBS-02 #74 | **A, B et C** | |
| O5 | `gcloud logging write pixelwar-alert-test "test" --severity=WARNING --project=cloud-pixelwar-dev` | E-mail reçu en moins de 5 minutes | Boîtes mail de l'équipe | OBS-04 #76 | A | |
| O6 | Déclencher l'alerte DLQ (message invalide publié en dev sur un topic de test) | Incident et e-mail ; runbook lisible dans l'alerte | Monitoring > Incidents | OBS-04 #76 | A | |
| O7 | Métriques du cluster et des runners : CPU, RAM, nœuds, pods, jobs ARC | Panneau « nœuds » et « runners » non vides | Grafana | FND-08 #23 | A | |
| O8 | Métriques log-based du bot : commandes par type, signatures rejetées, refus d'autorisation | Présentes dans Metrics Explorer | Cloud Monitoring | BOT-09 #57 | A | |
| O9 | Un trait web avec quota partiel, puis un lot invalide publié en dev | `web.proxy.published` porte `pixels_requested/granted/refused`, `messages`, `shards` et `message_ids` ; `web.proxy.partially_refused` apparaît ; `draw.shard.batch` porte `queue_depth` ; l'alerte « Lot invalide reçu par un draw-shard » se déclenche | Logs Explorer ; Monitoring > Incidents | OBS-03 #75 | A, B | |

## 8. Scaling (sujet §4, §5.2 et §5.3 ; OBS-05a/b, FND-09)

| # | Test | Résultat attendu | Où vérifier | Exécute | Fait |
| --- | --- | --- | --- | --- | --- |
| C1 | Charge applicative (S4) observée dans Grafana | Les instances montent ; la file absorbe puis se vide ; erreurs et latence restent saines | Grafana, avec captures | A | |
| C2 | Pinceau en grand sur le site, avec un quota relevé par `/admin ratelimit` | Pixels par seconde visibles dans Grafana | Grafana | B | |
| C3 | Charge sur les runners (plusieurs jobs CI) | Un nœud est ajouté, puis retiré | Grafana « nœuds » ; GKE | A | |
| C4 | Répétition complète du scénario OBS-05b, captures gardées en secours | Scénario chronométré | `docs/` ou ticket #78 | A | |

## 9. CI/CD et GitFlow (sujet §2.2, §5.3)

| # | Test | Résultat attendu | Où vérifier | Ticket | Exécute | Fait |
| --- | --- | --- | --- | --- | --- | --- |
| G1 | PR : `fmt`, `validate`, `tflint`, tests et plans **dev et prd** | Tous verts ; plans lisibles dans le run | GitHub Actions | CI-02 | C | |
| G2 | Commits signés sur `prod` | Badge « Verified » partout | GitHub | BOOT-02 | C | |
| G3 | Tag `v*` : apply dev, puis prd par l'environment `prd` | Jobs dev puis prd verts | GitHub Actions | CI-03 | B | |
| G4 | Jobs sur runners auto-hébergés, et bascule vers les runners GitHub (`runner`) | Label du runner visible dans le job | GitHub Actions | FND-07 | A | |
| G5 | Workflow `Destroy` manuel présent pour dev et prd (exécution réelle seulement si décidée) | Formulaire avec choix de l'environnement | GitHub Actions | CI-04, FND-10 #25 | A | |
| G6 | Rollback démontré en dev (SRV-10) | Aller-retour entre deux tags consigné | GitHub Actions ; console | SRV-10 #124 | A | |

## 10. Ce que chaque membre doit savoir faire seul

Le sujet (§5) exige que **chaque membre** explique tout le système. Chacun exécute
donc au moins une fois, sur sa propre machine et en partage d'écran :

1. **Suivre une requête** : O1, O2, O3 (retrouver un `correlation_id`, lire les logs de
   chaque service, ouvrir la trace).
2. **Lire Grafana** : O4. Savoir dire pour chaque panneau ce qu'il mesure et ce qu'on
   attend sous charge (instances qui montent, file qui se vide, DLQ à 0).
3. **Lire une alerte** : ouvrir une politique, lire son runbook, retrouver l'incident de O5.
4. **Expliquer le parcours d'un pixel** web et Discord, avec le diagramme : gateway, proxy,
   réservation du quota, `pixel-draw-web`, shard propriétaire de la région, Firestore,
   flux temps réel.
5. **Expliquer la sécurité** : signature Ed25519, IAM par fonction, workers en ingress
   interne, URL signée, Workload Identity, Secret Manager.
6. **Dérouler le parcours IDE → prod** : branche, PR, review, tag, deploy.

Répartition : chacun exécute surtout les tests d'un domaine **qu'il n'a pas construit**,
puis le propriétaire du domaine relit les résultats.

| Domaine | Propriétaire | Exécute |
| --- | --- | --- |
| Bot Discord (§3) | B | C, puis A pour l'admin |
| Site web (§4) | C | A et B |
| Observabilité, scaling, foundation (§7 à §9) | A | B et C pour O1 à O4 ; A pour les alertes et le cluster |
| Sécurité, diagramme (§6) | A et C | C |

| Membre | 1 | 2 | 3 | 4 | 5 | 6 | Teams (micro, webcam, partage) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | | | | | | | |
| B | | | | | | | |
| C | | | | | | | |

## 11. Tickets à fermer avec ces preuves

| Ticket | Tests |
| --- | --- |
| BOT-07a #54, BOT-07b #55 | D11, D11b, D12 et D13, après le deploy de E1 et E3 |
| BOT-09 #57 | O1, O8 |
| DRAW-05 #64 | S2 à S4, O4, C1 et C2 |
| SRV-05 #35 | D15, O6 |
| OBS-02 #74, OBS-06 #79 | O4 |
| OBS-03 #75 | O1 à O3, après correction de E2 |
| OBS-04 #76 | O5, O6, S3 |
| OBS-05a #77, OBS-05b #78 | S4, C1 à C4 |
| OBS-07 #129 | O3 |
| WEB-06 #72 | W10, W11 |
| SEC-01 #83, SEC-03 #85 | A1 à A7 |
| TEST-02 #81 | D1, W2, W3 (automatisation à faire) |
| DOC-02 #87 | A8 |
| DOC-03 #88 | §10 complet, puis la répétition en prd |

## 12. Fiches complémentaires de la partie B (local, intégration, infra, configuration)

Complète les tableaux E2E §3 à §9 pour couvrir tous les composants de la partie B sans créer de second cahier. Statuts possibles : `réussi`, `à faire`, `échoué`, `bloqué`.

### 12.1 Suites automatisées locales, intégration émulateurs et IaC

| Id | Catégorie | Exigence associée | Objectif | Prérequis | Procédure | Résultat attendu | Résultat obtenu (04/12/2026) | Statut | Observations |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| L1 | Unitaire & couverture | Sujet §2.2, §3.2–§3.4 ; `TEST-01` #80, `SRV-02` #30 | Vérifier typage strict, logique métier et couverture >= 70 % par fichier | Node 24, `app/node_modules` | `cd app && npm run typecheck && npm run test:coverage` | Exit 0, tous les tests passent, seuils >= 70 % | `typecheck` OK ; **122 fichiers / 1850 tests passés** ; global `97.92 %` stmts, `95.77 %` branch, `95.59 %` funcs, `99.24 %` lines | **réussi** | Inclut les nouveaux tests `web-proxy` / `logger` après correction de `E2` |
| L2 | Intégration | Sujet §3.1, §3.3 ; `TEST-01` #80, `DATA-02/03/04`, `SRV-05/08/11` | Vérifier Firestore transactions, règles Security Rules, Pub/Sub, OTLP protobuf, pipeline Discord/shards | Émulateurs Firestore (8085) & Pub/Sub (8086) | `cd app && FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 PUBSUB_EMULATOR_HOST=127.0.0.1:8086 GCLOUD_PROJECT=demo-pixelwar-test npx vitest run --config vitest.integration.config.ts` | Tous les tests d'intégration passent (zéro cible GCP réelle) | **13 fichiers / 45 tests passés** (`12.09 s`) | **réussi** | Exécuté sur émulateurs locaux déjà actifs ; `npm run test:integration` démarre/arrête ses propres émulateurs si ports libres |
| L3 | Unitaire & golden parity | Sujet §3.2 ; `BOT-03` #50, `ADR-0016` | Vérifier `discord-proxy` Go (Ed25519, PING, `/discord/health`, OTel Go, parité JSON TS/Go) | Toolchain Go (`go1.26` ou compatible) | `cd app/go/discord-proxy && go test ./...` | Exit 0, parité golden verte | `ok ... app/go/discord-proxy 3.017s` | **réussi** | Remarque : `ForceFlush` métriques Go non throttlé à < 10 s (amélioration mineure) |
| L4 | Infrastructure & config | Sujet §2.2, §3.1 ; `SRV-01` #29, `SRV-05` #35, `ADR-0018` | Vérifier formatage, validité et contrats IaC `infra/serverless` (dev/prd, flags, secrets, shards, alertes) | Terraform `1.17.0` | `cd infra/serverless && terraform fmt -check -recursive && terraform init -backend=false -input=false && terraform validate && terraform test` | `fmt` et `validate` OK ; tous les `.tftest.hcl` passent | `Success! The configuration is valid.` ; **59 passed, 0 failed** | **réussi** | `tflint` non installé sur le poste local (vérifié par la CI PR) |
| L5 | Infrastructure (module) | Sujet §3.1 ; `SRV-01` #29, `TEST-03` #82, `ADR-0008/0009` | Vérifier le contrat du module `function` (ingress, SA runtime/invoker dédiés, `FUNCTION_REGION`, pas de secret `latest`) | Terraform `1.17.0` | `cd infra/serverless/modules/function && terraform init -backend=false -input=false && terraform test` | Tous les scénarios du module passent | **22 passed, 0 failed** | **réussi** | Bloque notamment la surcharge de `FUNCTION_REGION` et les secrets `latest` |
| L6 | Conformité architecture | Sujet §5.2 ; `DOC-02` #87 | Vérifier l'alignement du diagramme généré avec le code Terraform | Python 3 + `diagrams` | `python3 docs/architecture/diagram.py --check` | Message de conformité, exit 0 | `Diagramme conforme au code Terraform.` | **réussi** | |

### 12.2 Cas fonctionnels, configuration et observabilité complémentaires (partie B)

| Id | Catégorie | Exigence associée | Objectif | Prérequis | Procédure | Résultat attendu | Résultat obtenu (04/12/2026) | Statut | Observations |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B1 | Fonctionnel / Intégration | Sujet §3.1, §3.3 ; `ADR-0017`, `DATA-03` #42 | Vérifier `quota-reserver` : réservation atomique, idempotence sur `reservation_id`, confidentialité `uid` et restriction IAM | `L1` + `L2` + `web-proxy` / `command-worker` déployés en dev | 1. Local : `reservation.integration.test.ts` (concurrence + retry). 2. Cloud dev : déclencher un trait web puis `R1` dans Logs Explorer et vérifier `quota.reserved` / `quota.refused` sans `uid`, et appel direct anonyme sur l'URL `run.app` (`403`). | Jamais plus du quota sous concurrence ; retry idempotent ; `uid` absent des logs ; `403` sans `run.invoker` | Local : **réussi** (`reservation.integration.test.ts` + `check-no-public.sh`). Cloud fonctionnel : à vérifier avec `W8`/`D5` | **à faire** (cloud) | Pas de span OTel dans `quota-reserver` (non bloquant pour le rendu ; corrélé par `correlation_id`) |
| B2 | Fonctionnel / Sécurité | Sujet §3.1, §3.3, §3.4 ; `SRV-11` #132, `ADR-0013` | Vérifier `tile-reader` : lecture binaire + gzip, `/meta`, `/state` isolé au `uid` appelant, `/overview` URL signées, `ETag`/`304`, auth gateway | Dev déployé, navigateur connecté (`P4`) | 1. `GET /api/state` sans JWT → `401` ; avec JWT → `config/global` + son propre `users/{uid}` uniquement. 2. `GET /api/regions/0/0/tiles` avec `If-None-Match` → `304`. 3. `GET /api/overview/...` → URL signée GCS valide (`403` si accès direct bucket). | Réponses conformes, `304` sur `ETag` identique, aucune fuite de document d'un autre `uid` | Local : **réussi** (`tile-reader/src/*.test.ts` + `store.integration.test.ts`). Cloud : à vérifier | **à faire** (cloud) | `tile-reader` émet des spans OTel (`tiles.*`, `state.read`) mais aucun log métier sur succès |
| B3 | Fonctionnel / Config | Sujet §3.4 ; `DATA-05c` #47, `ADR-0007` | Vérifier `overview-worker` : rafraîchissement pyramide 3 niveaux sur tick Scheduler, rejet ticks périmés (> 2 min), gestion concurrence | Dev déployé (`enable_overview = true`), pixels peints | Observer les logs `overview-worker` (`event_type="overview.cycle.done"`) après un dessin dans une nouvelle région, puis vérifier le chargement en vue éloignée (`W10`). | `overview.cycle.done` avec régions rendues, images créées dans bucket privé `overview`, pas d'erreur `overview.cycle.failed` | Local : **réussi** (`cycle.test.ts` + `store.integration.test.ts`). Cloud : à vérifier | **à faire** (cloud) | Sans span OTel (non bloquant) ; alerte `error_rate` 5xx et DLQ actives |
| B4 | Performance / Config | Sujet §3.2 ; `BOT-03` #50, `ADR-0016` | Vérifier `discord-proxy` Go : route `/discord/health` (warmer Scheduler) sans bruit de logs et latence < 3 s sous `/draw` | Dev déployé | 1. Vérifier dans Logs Explorer les appels Scheduler `/discord/health` (`204`, aucun log applicatif stdout). 2. Lancer `/draw` après repos et relever la latence `discord-proxy` (`< 3 s`). | `204` sur `/discord/health` ; réponse différée Discord < 3 s ; alerte `discord-proxy lent` silencieuse | `/discord/health` `204` (`~2 ms`) observé le 04/12 en dev. Latence `/draw` à froid à noter en `D3` | **à faire** (latence `/draw`) | `go test` vérifié (`L3`) |
| B5 | Intégration / Perf | Sujet §3.3, §4 ; `ADR-0014`, `ADR-0018`, `docs/web-proxy-batching.md` | Vérifier le batching `web-proxy` → `draw-shard` (`pixel-draw-batch` <= 100 événements, mélange valide/invalide) | Dev déployé sur `prod` avec PR #220/#222/#223 + fix `E2` | 1. Dessiner un trait de 500 px au pinceau (`W8`) et relever `web.proxy.published` (`messages` <= 5 par shard, `shards`, `message_ids`). 2. Vérifier `draw.shard.batch` (`applied`, `queue_depth`, `correlation_ids`). | Réduction du nombre de pushs (1–5 au lieu de 500), zéro `draw.shard.invalid`, pixels visibles | Batching `messages: 5` observé en dev et prd le 04/12 ; **attente redéploiement fix `E2`** pour `correlation_id` dans `web.proxy.published` | **bloqué** (attente déploiement fix `E2`) | Vérifier aussi `O9` pour un lot invalide volontaire en dev |
| B6 | Résilience / Config | Sujet §3.3 ; `ADR-0018` limite n° 11 | Vérifier la tolérance `draw-shard` à une 2e instance transitoire via précondition `lastUpdateTime` | Dev déployé (shards froids), 2 traits simultanés | Simuler/observer sur shards froids (ou `shard.integration.test.ts` sur émulateur) une précondition périmée : vérifier retries bornés (`<= 8`), `conflicts > 0`, `0` écrasement aveugle. | `conflicts > 0` toléré sans `draw.shard.failed`, zéro perte | Local émulateur : **réussi** (`shard.integration.test.ts`). Cloud : à noter dans `S4c` | **à faire** (cloud `S4c`) | |

## 13. Synthèse des tests cloud déjà exécutés vs restant à réaliser (04/12/2026)

### Vérifié le 04/12/2026 (local + lecture seule GCP dev/prd)
- **Suites locales** : `L1` (122 fichiers / 1850 tests unitaires, `97.92 %` stmts), `L2` (13 fichiers / 45 tests d'intégration émulateurs), `L3` (`go test` OK), `L4` (`59` tests Terraform `infra/serverless`), `L5` (`22` tests Terraform module `function`), `L6` (`diagram.py --check` OK).
- **Vérifications GCP lecture seule effectuées** :
  - `S1` (dev) : `draw-shard-0..7` actifs (`internal`), `pixel-draw-web` présent, plus de `draw-worker` ni `pixel-draw`.
  - `S3` (dev) : les 7 politiques d'alerte (`alerts.tf` + `alerting.tf`) sont présentes et `enabled: true` dans Cloud Monitoring.
  - `A1` & `A5` (dev et prd) : `scripts/check-no-public.sh` vert sur `cloud-pixelwar-dev` (8 shards) et `cloud-pixelwar-prod` (16 shards) ; seule exception `frontend` ; `public_access_prevention=enforced` sur `snapshots` et `overview`.
  - `E4` / Cloud Trace (dev et prd) : traces applicatives présentes dans Cloud Trace en dev (`5046c3d4f2b4e1296191db39bf4d6ec5` : 4 spans chaînés `/snapshot`) et en prd (`004ddcf7d06ccd0d2b835ff769392725` : `web.pixels.draw`).
  - `E2` (constat dev/prd avant redéploiement du fix local) : `draw-shard` écrit bien `correlation_ids`, mais `web.proxy.published` écrit encore `correlation_id: null` tant que le fix local dans `web-proxy/src/index.ts` n'est pas mergé et déployé.

### Restant à exécuter après merge/déploiement du fix `web-proxy`
1. **En dev (prioritaire pour ce soir)** : `D1–D15` (parcours Discord complet + DLQ vides), `W1–W9` (parcours web + SSE/Firestore), `O1–O9` (spécialement `O2`, `O3`, `O9` pour valider le fix `web-proxy` et Cloud Trace dans la console), `S2`, `S4/S4b/S4c`, `B1–B6`, `G1–G3`.
2. **En prd (répétition finale après validation dev)** : vérifications sans écriture (`D1`, `W2`, `W3`, `A1–A7`, lecture Grafana/Monitoring), puis démo contrôlée `D3`/`W4`/`S5` validée en équipe (`DOC-03` #88).

## 14. Matrice de traçabilité (Sujet ↔ Tickets ↔ ADR ↔ Tests)

| Exigence du sujet | Tickets GitHub | ADR associés | Tests du cahier |
| --- | --- | --- | --- |
| §1.2 Repo privé, commits & tags signés GPG/SSH | `BOOT-02` #4, `CI-01` #10 | — | `G2` |
| §2.2 GitFlow, PR, CI, tag `v*` dev → prd, destroy | `CI-01` #10, `CI-02` #11, `CI-03` #12, `CI-04` #13, `SRV-02` #30, `TEST-01` #80, `TEST-02` #81 | `0008`, `0009` | `L1`, `L2`, `L4`, `L5`, `G1`–`G6` |
| §3.1 100 % serverless, gateway obligatoire, Pub/Sub asynchrone, SRP, moindre privilège, Secret Manager, HTTPS | `SRV-01` #29, `SRV-03` #31, `SRV-05` #35, `SRV-09` #39, `SRV-11` #132, `SEC-01` #83 | `0002`, `0008`, `0010`, `0012`, `0013` | `L4`, `L5`, `D1`, `W2`, `W3`, `A1`–`A7`, `B1`, `B2` |
| §3.2 Bot Discord Interactions (Ed25519, PING), `/draw`, `/get`, `/snapshot` (URL signée), `/admin` autorisé | `BOT-01` #48 – `BOT-08` #56 | `0002`, `0008`, `0016`, `0018` | `L2`, `L3`, `D1`–`D15`, `B4` |
| §3.3 Grille >= 10000×10000, auteur/date par pixel, rate limit (20/min + override), concurrence | `DATA-01` #40 – `DATA-04` #43, `SRV-11` #132 | `0007`, `0014`, `0017`, `0018` | `L1`, `L2`, `D3`–`D9`, `D14`, `W7`, `W8`, `W10`, `W12`, `S1`–`S5`, `B1`, `B2`, `B5`, `B6` |
| §3.4 Frontend temps réel sans polling, vue éloignée, brush, appels authentifiés | `DATA-05c` #47, `DRAW-01` #58, `WEB-01`–`WEB-06` | `0007`, `0011`, `0012`, `0015`, `0017`, `0018` | `L2`, `W1`–`W12`, `B2`, `B3`, `B5` |
| §4 Observabilité : métriques app/cluster, logs & traces corrélés (`correlation_id`), alertes, preuve de scaling | `SRV-08` #38, `BOT-09` #57, `DRAW-05` #64, `OBS-01` #73 – `OBS-07` #129 | `0018` | `L1`, `L2`, `D15`, `S2`, `S3`, `S4`, `O1`–`O9`, `C1`–`C4`, `B5` |
| §5.2–§5.3 Diagramme fidèle à la réalité, démo soutenance | `DOC-02` #87, `DOC-03` #88 | Tous | `L6`, `A8`, §10 |
