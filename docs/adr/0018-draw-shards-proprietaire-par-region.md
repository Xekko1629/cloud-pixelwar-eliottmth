# ADR-0018 · Un propriétaire par région pour les pixels (« draw-shards »)

- **Statut** : Proposé
- **Date** : 2026-12-01
- **Tickets** : DRAW-05 (#64). S'appuie sur [ADR-0014](0014-un-evenement-par-pixel.md) (un événement par pixel) et [ADR-0017](0017-quota-reserve-avant-publication.md) (quota réservé avant publication) ; complète [ADR-0002](0002-broker-pubsub-push.md) pour le topic `pixel-draw-web`.
- **Références** : [Filtres d'abonnement Pub/Sub](https://cloud.google.com/pubsub/docs/subscription-message-filter) · [Abonnements push](https://cloud.google.com/pubsub/docs/push) · [Bonnes pratiques Firestore](https://cloud.google.com/firestore/docs/best-practices) · [Concurrence Cloud Run](https://cloud.google.com/run/docs/about-concurrency) · [`docs/draw-throughput.md`](../draw-throughput.md)

## Contexte

- Le `draw-worker` accepte n'importe quel pixel sur n'importe quelle instance. Deux
  instances qui écrivent la même tuile s'annulent en transaction, et chaque pixel écrit un
  document `processed_events` et publie un `pixel-processed`.
- Mesures de départ en dev ([détail](../draw-throughput.md)) : **≈ 427 px/s** pour
  20 000 comptes × 2 pixels dispersés (30/11, 5 instances) et **≈ 73 à 119 px/s** pour
  un seul compte qui dessine 20 000 pixels dans une zone.
- But du projet : montrer qu'une solution **serverless** tient des milliers, puis des
  millions de comptes qui posent chacun quelques pixels (quota de base : 20 pixels par
  minute), avec un coût proche de 0 au repos.

## Décision

### 1. Un seul écrivain par région

- La grille est découpée en régions de 1 024 × 1 024 px (256 tuiles). Chaque région a un
  propriétaire fixe : `drawShardOf = FNV-1a(regionId) % N`
  (`app/shared/src/grid/shard-routing.ts`), avec N de 1 à 16 en Terraform (8 en dev, 16 en prd).
- Le `web-proxy` publie chaque pixel web sur un **nouveau topic** `pixel-draw-web`, avec
  l'attribut `shard`. Un abonnement push **filtré** par shard (`attributes.shard = "i"`)
  le livre au service `draw-shard-i` (`max_instances = 1`, concurrence 1 000).
- Le `command-worker` publie de la même façon le pixel d'un `/draw` (section 4). Les shards
  sont le seul chemin d'écriture : le `draw-worker` et le topic `pixel-draw` sont supprimés.

### 2. Écriture par lots, en mémoire

- Le shard (`app/shared/src/drawing/shard.ts`) garde ses tuiles en cache (LRU borné à
  256 Mio estimés) et regroupe les pixels pendant **100 ms** (envoi anticipé à 2 000).
  Il écrit chaque tuile modifiée une fois par lot, avec ses deltas, dans un `WriteBatch`
  atomique.
- **Aucune écriture aveugle** : `update` avec précondition `lastUpdateTime` (ou `create`
  pour une tuile neuve). Une seconde instance pendant un déploiement, ou un cache périmé,
  échoue sur la précondition, relit et rejoue : jusqu'à 8 tentatives, avec une pause
  aléatoire de 0 à min(50 × 2ⁿ, 500) ms, soit 2,7 s au plus, avant le `503` (limite n° 11).
- Idempotence par la règle « le plus récent gagne » (`occurred_at`, puis `event_id`) : un
  rejeu n'écrit rien et ne produit pas de delta. Plus de `processed_events` ni de
  `pixel-processed` pour le web.

### 3. Acquittement après l'écriture

- Le shard ne répond `204` qu'après le commit du lot qui contient le pixel ; sinon `503`
  et Pub/Sub relivre. Un arrêt d'instance avant le commit ne perd rien.
- Refus volontaires acquittés : `expired`, `paused`, `out_of_bounds`, `tile_full` (près
  de la limite de 1 Mio par document).
- Une DLQ par shard après 100 livraisons (`retryPolicy` 1 s / 10 s).

### 4. Discord, puis bascule complète (02/12/2026)

Les shards remplacent le `draw-worker` pour tous les pixels, en deux PR : la première fait
passer Discord par les shards derrière `enable_draw_shards` ; la seconde supprime le
`draw-worker`, son code partagé (transaction DATA-02, commit groupé, `processed_events`),
le topic `pixel-draw` et le flag, et étend les shards à prd. Les pixels encore en file sur
`pixel-draw` au moment de l'apply sont perdus (choix assumé : trafic de démo faible). Les
réglages TTL de `processed_events` restent 15 jours, le temps que ses derniers documents
expirent.

- **Quota** : le `command-worker` réserve le pixel auprès du `quota-reserver`
  (`reservation_id` = `event_id` de la commande, comme ADR-0017 pour le web). Accordé :
  publié sur `pixel-draw-web` avec l'attribut `shard`. Refusé : le `command-worker`
  publie lui-même le `pixel-rejected` (`rate_limit` ou `paused`), avec le
  `canvas_version` que renvoie désormais le `quota-reserver`.
- **Résultat** : après le commit du lot, le shard publie `pixel-processed` ou
  `pixel-rejected` pour un pixel Discord, au même format que l'ancien `draw-worker`
  (`event_id` et `result_id` stables). Échec de publication : `503`, Pub/Sub relivre.
- **`last_rejection`** : écrit au mieux par le shard, une fois par utilisateur et par lot
  (le refus le plus récent), hors du commit des tuiles.
- **Métriques** : le shard émet `pixelwar.draw.result_pixels` et `pixelwar.draw.result_age`
  avec les mêmes noms et attributs que l'ancien `draw-worker`, une fois par pixel, exportées au
  plus toutes les 10 s.
- **Traçabilité** (02/12, sujet §4) : chaque ligne `draw.shard.batch` liste les
  `correlation_ids` distincts du lot (100 au plus, les autres comptés dans
  `correlation_ids_omitted`) et `queue_depth`, le nombre de pixels encore en file à la
  fin du lot ; `draw.shard.failed` porte le `correlation_id` du message.
  Un trait web se retrouve ainsi jusqu'à son écriture : `jsonPayload.correlation_ids:"<id>"`.
- **Nouveau motif** `tile_full` côté `discord-notifier` (tuile proche de 1 Mio).
- **Grafana** : les 4 requêtes des panneaux File, Refus et Instances passent de
  `="draw-worker"` à `=~"draw-worker|draw-shard-.*"` (l'historique reste visible) ; les
  métriques OTel ci-dessus sont reprises à l'identique.
- **Alertes** : « Livraisons push refusées vers un draw-shard », sur `push_request_count`
  hors `ack`, plus de 1 par seconde sur 5 minutes pendant 2 minutes (limites n° 1 et 6) ;
  et une alerte sur `draw.shard.invalid`, car un `400` n'apparaît pas dans les 5xx.

### 5. Nombre de shards : estimation (02/12/2026, non mesurée au-delà de 4)

Hypothèses : un shard plafonne à ≈ 760 px/s (pic du 01/12) et tient ≈ 335 px/s en régime
dispersé ; un pixel coûte ≈ 2 écritures Firestore en dispersé (≈ 0,18 $ les 100 000) ; un
message de ≈ 1 Ko est facturé à la publication et **une fois par abonnement**, filtré ou
non (40 $/Tio) ; Cloud Run ≈ 0,40 $ par million de requêtes. Avec R régions actives, le
nombre moyen de shards occupés vaut N × (1 − (1 − 1/N)^R).

| N | Débit, beaucoup de régions actives | Débit, 20 régions actives | Coût par million de pixels |
| --- | --- | --- | --- |
| 4 | 1 300 à 3 000 px/s (mesuré) | identique | ≈ 4,2 $ |
| 8 | 2 700 à 6 100 px/s | 2 500 à 5 700 px/s | ≈ 4,4 $ |
| 16 | 5 400 à 12 000 px/s | 3 900 à 8 800 px/s | ≈ 4,7 $ |
| 50 | 17 000 à 38 000 px/s | 5 600 à 12 600 px/s | ≈ 5,9 $ |

Au repos, N ne coûte rien (0 instance). Au-delà de 16, le gain dépend du nombre de régions
actives et de Firestore (limite n° 4), pour un coût par pixel qui monte avec N à cause de
Pub/Sub : la limite est fixée à 16 en Terraform, la valeur de prd. Vérification prévue :
mesurer 8 et 16 shards en dev.

## Résultats (dev, 01/12/2026)

| Test | Shards | Débit | Remarques |
| --- | --- | --- | --- |
| Zone chaude, 40 000 px, un compte (11:23) | 1 | ≈ 340 px/s en moyenne, ≈ 1 030 px/s en pic | 3 612 × `429`, 0,10 écriture Firestore par pixel |
| Dispersé, 20 000 comptes × 2 px (13:29) | 4 | **≈ 1 186 px/s** en moyenne, 1 340 en régime établi | 0 `429`, 2,06 écritures par pixel |
| Dessin au pinceau sur le site (13:35) | 4 (1 sollicité) | ≈ 360 px/s en moyenne, ≈ 690 en pic | 1 859 × `429`, attente jusqu'à 29 s |
| Dense et équilibré, 8 blocs, 160 000 px (14:12) | 4 | **≈ 3 036 px/s en pic** (≈ 760 par shard), ≈ 575 en moyenne | traîne de 4 min 38, voir limite n° 1 |

Sur les quatre tests : tous les pixels écrits (vérifiés dans Firestore), 0 conflit, 0
message en DLQ. Coût mesuré du test le plus lourd : ≈ 0,05 $.

Par rapport aux cibles du plan : > 2 000 px/s en dispersé n'est **pas démontré** avec
4 shards (l'outil de charge plafonne à 2 000 px/s envoyés, les shards ont tenu 1 340) ;
> 1 000 px/s sur une seule zone n'est **pas atteint** (un shard tient ≈ 760 px/s en pic).

## Limites connues et hypothèses

1. **Livraisons push refusées avant le conteneur.** Test du 01/12 à 14:12 : Pub/Sub a
   compté 4 820 × `500` et 5 881 × `503` vers `draw-shard-3`, que Cloud Run n'a jamais vus
   (ni requête, ni log, ni métrique). Chaque refus est relivré 10 à 60 s plus tard : la
   file a atteint 19 362 messages et le plus vieux 227 s. Le shard n'était pas saturé
   (lots de 77 ms en médiane, ≤ 721 requêtes ouvertes).
   *Hypothèse* : la couche d'entrée de Cloud Run refuse quand une seule instance reçoit
   environ 1 000 requêtes par seconde. Un pixel = un message = une requête push.
   *Atténuation retenue (02/12)* : test au pinceau de 20 000 px sur une région, ≈ 4 400
   refus pour ≈ 12 500 livraisons acceptées, shard inactif 11, 25 puis 12 s en attendant
   les relivraisons, un pixel attendu jusqu'à 81 s. Les abonnements des shards relivrent
   donc après **1 à 10 s** au lieu de 10 à 60 s, avec 100 tentatives avant la DLQ. Les
   refus restent ; seules les pauses raccourcissent. À remesurer après le deploy.
2. **Une région = un shard = une instance.** Un dessin dense reste borné à ≈ 760 px/s,
   quel que soit N. Le hash ne garantit pas l'équilibre : deux régions actives peuvent
   tomber sur le même shard.
3. **Mesuré à 4 shards seulement.** L'extrapolation à 8 (≈ 6 000 px/s en pic) suppose une
   croissance linéaire. Changer N déplace des régions entre shards : à faire file vide.
4. **Firestore en dispersé** : ≈ 2 écritures par pixel. À 33 000 px/s (100 000 comptes
   au quota maximal), ce serait ≈ 66 000 écritures par seconde, au-delà de la montée en
   charge recommandée (500 écritures/s puis +50 % toutes les 5 minutes). Non mesuré.
5. **Démarrage à froid** : ≈ 4 s pour le premier lot d'un shard à 0 instance.
6. **Angle mort d'observabilité** : les refus de la limite n° 1 n'existent que dans la
   métrique Pub/Sub `push_request_count` (`response_class` autre que `ack`). Une alerte
   doit la surveiller, pas seulement les logs Cloud Run.
7. **Pixels perdus en silence** : un message dont l'attribut `shard` ne correspond à aucun
   abonnement est supprimé par Pub/Sub (web-proxy et abonnements en désaccord sur N,
   abonnement recréé). Un message bloqué en DLQ plus de 7 jours est perdu.
8. **`last_rejection` au mieux** : écrit après le commit, hors transaction. Un échec
   d'écriture n'est que journalisé ; le pixel reste refusé.
9. **Rejeu Discord après commit** : sans `processed_events`, une commande relivrée après
   le commit de son pixel est jugée « ignorée » (pas plus récente que le pixel stocké).
   La réponse Discord peut alors dire « ignoré » au lieu de « appliqué ». Le pixel et le
   quota restent exacts (testé sur émulateur).
10. **Coût Pub/Sub proportionnel à N** : un message est facturé une fois par abonnement,
    y compris par ceux dont le filtre l'écarte. Un topic par shard
    (`pixel-draw-web-<i>`, publication directe) le garderait constant ; non retenu pour
    l'échéance (section 5).

11. **`max_instances = 1` n'est pas une garantie.** La doc Cloud Run prévient qu'un pic ou
    une maintenance peut démarrer brièvement plus d'instances que le maximum. Observé le
    02/12 sous un trait arrivé sur un shard froid : `draw-shard-6` en dev (21:13:16 UTC) et
    `draw-shard-10` en prd (21:01:47 UTC) ont tourné sur deux instances de la même révision
    pendant 20 à 35 s (1 démarrage à froid sous rafale sur 13 en dev). Les deux écrivent les
    mêmes tuiles et se gênent : en dev, 22 conflits et 826 pixels rendus en `503` après
    4 tentatives en 350 ms, relivrés 1 à 10 s plus tard (arrêts de 10 à 15 s au milieu du
    trait). Aucune donnée perdue (préconditions). Depuis le 02/12, 8 tentatives sur 2,7 s
    au plus laissent les deux instances écrire tour à tour, sans repasser par Pub/Sub ;
    `draw.shard.failed` donne sa cause (`reason`, par exemple `conflict`). Un bail Firestore
    (la 2e instance répond `503`) a été écarté : il renverrait à Pub/Sub tous les pixels de
    la 2e instance au lieu de quelques lots. À remesurer en dev sur des shards froids.

## Options écartées

- **Pull (worker pool Cloud Run)** : supprime l'entrée HTTP et la limite n° 1, mais impose
  des instances allumées en permanence (≈ 50 $ par mois et par shard) et une image de
  conteneur. Contraire au but : un coût qui part de 0 et suit le nombre d'utilisateurs.
  Pertinent seulement avec un trafic élevé et permanent.
- **Regrouper les pixels d'une requête par message** : réduit les requêtes push pour un
  gros dessin, mais pas pour des millions de comptes qui posent chacun un pixel.
- **Regrouper entre utilisateurs dans le `web-proxy`** (fenêtre de ≈ 25 ms, un message par
  shard) : la réponse la plus probable à la limite n° 1 sans quitter le serverless, et
  moins de facturation Pub/Sub. Non retenu pour l'échéance : change le contrat de
  `pixel-draw-web`, ≈ 1 jour de travail. Piste suivante si la limite n° 1 est confirmée.
- **Regrouper les pixels par message** (B et C ci-dessus) : de toute façon contraire à la
  consigne de l'encadrant du 20/11 (ADR-0014 : un pixel = un événement).
- **Plusieurs instances par shard** : casse l'écrivain unique (cache faux, conflits).

## Prototype en cours (03/12/2026)

La limite n° 1 est mesurée sur la branche `feature/web-proxy-batching` : le `web-proxy`
regroupe les pixels d'une requête par shard dans une enveloppe `pixel-draw-batch`
(100 événements au plus), que le `draw-shard` accepte en plus du message unitaire.
Aucun changement Terraform ; le contrat `pixel-draw` et l'ADR-0014 restent la
référence. Protocole et critères : [`docs/web-proxy-batching.md`](../web-proxy-batching.md).
Si la mesure est concluante, la version prod devra aussi traiter le regroupement
entre requêtes (fenêtre de ≈ 25 ms) et un identifiant de corrélation de lot.

## Conséquences

- Le débit web dépend du nombre de shards, sans coût au repos : chaque shard est une
  fonction push qui retombe à 0 instance.
- Nouvelles ressources par shard (service, abonnement filtré, DLQ, comptes de service,
  IAM) : ≈ 14 ressources Terraform chacun.
- Les shards sont le seul chemin d'écriture, en dev et en prd ; ils existent avec la
  livraison Pub/Sub et l'API web (le `quota-reserver`). Sans eux, `/draw` répond `503`.
- Le `command-worker` appelle le `quota-reserver` (`run.invoker`) et publie sur
  `pixel-rejected` ; les shards publient sur `pixel-processed` et `pixel-rejected`.
- Plus de déduplication stockée : l'idempotence repose sur last-write-wins (limite n° 9).
- L'outil de charge ne publie plus que sur `pixel-draw-web` (`--shards` obligatoire) ;
  le rapport par pixel du `draw-worker` est supprimé au profit de `shard-report`.
