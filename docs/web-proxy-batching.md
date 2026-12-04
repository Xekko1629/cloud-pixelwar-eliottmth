# Prototype : regrouper les pixels d'une requête web

- **Statut** : prototype sur la branche `feature/web-proxy-batching`, dev seulement.
- **But** : mesurer si le regroupement des pixels d'un `POST /api/pixels` fait
  disparaître les refus de la limite n° 1 de l'[ADR-0018](adr/0018-draw-shards-proprietaire-par-region.md)
  (couche d'entrée de Cloud Run, ≈ 1 000 requêtes push/s par instance).
- **Ce qui ne change pas** : un pixel reste un événement avec son propre `event_id`,
  son `correlation_id` et son `occurred_at` ([ADR-0014](adr/0014-un-evenement-par-pixel.md)).
  Seul le transport Pub/Sub est mutualisé.

## Ce que fait la branche

1. `web-proxy` regroupe les pixels accordés d'une requête par `drawShardOf`.
2. Il publie au plus `MAX_DRAW_BATCH_EVENTS = 100` événements par message, et
   `MAX_DRAW_BATCH_BASE64_CHARS = 64 Kio` de données base64 ; le lot est coupé sur
   la taille sérialisée, pas seulement sur le nombre. Une requête de 500 pixels
   produit donc 1 à 5 messages par shard (en pratique 1 ou 2), au lieu de 500.
3. Le message a la forme suivante ; les événements internes sont exactement les
   `pixel-draw` de la section 3.2 de [`events.md`](events.md) :

   ```json
   {
     "schema_version": 1,
     "type": "pixel-draw-batch",
     "events": [
       { "schema_version": 1, "type": "pixel-draw", "event_id": "…", "correlation_id": "…", "occurred_at": "…", "source": "web", "actor": { "uid": "…", "name": "…" }, "payload": { "pixels": [{ "x": 1, "y": 2, "color": 3 }] } }
     ]
   }
   ```

4. `draw-shard` accepte les deux formats. Il soumet chaque événement au writer avec
   son propre `correlation_id` ; la ligne `draw.shard.batch` reste la même.
5. Un lot peut contenir un événement que `prepareDraw` refuse (`invalid_command`,
   par exemple une couleur hors palette) : le shard journalise `draw.shard.invalid`
   pour cet événement, écrit les autres et acquitte le message. Un pixel hors grille
   n'est pas un message invalide : le writer le compte dans `rejected_reasons`
   (`out_of_bounds`) et l'acquitte aussi. En revanche, une enveloppe ou un événement
   structurellement invalide (JSON, `pixels` différent de 1, attributs) fait répondre
   `400` à tout le message ; Pub/Sub le relivre puis le met en DLQ. Une panne
   Firestore répond toujours `503` et Pub/Sub relivre tout le lot (les pixels déjà
   écrits sont ignorés).

Discord (`command-worker`) et `loadtest publish`/`coldburst` continuent d'envoyer un
pixel par message : le parseur du shard garde ce chemin.

## Déploiement dev

Aucun changement Terraform n'est nécessaire pour le batching lui-même :
`web-proxy` et `draw-shard` sont reconstruits depuis le code de la branche. L'alerte
`draw.shard.invalid` ajoutée avec l'observabilité demande en revanche un apply de
`infra/serverless`. Lancer le workflow **Deploy** sur `feature/web-proxy-batching` (il
ne déploie que dev sur `workflow_dispatch`), puis vérifier que les révisions
`web-proxy` et `draw-shard-*` sont bien celles du commit.

Le chemin batch est actif dès que `GOOGLE_CLOUD_PROJECT`, `PIXEL_DRAW_TOPIC` et
`DRAW_SHARDS` sont configurés, comme avant. Pour revenir au comportement unitaire,
redéployer `main`/`prod` sur dev.

## Mesure

Le but est de comparer le même dessin de 2 000 pixels sur un shard froid, avant et
après. `loadtest send` passe par la gateway et le `web-proxy` : il exerce donc le
batching, contrairement à `loadtest publish`/`coldburst` qui publient directement.

1. Attendre 15 minutes sans dessiner sur la zone cible (le shard doit être à 0
   instance), puis lancer :

   ```sh
   cd app
   npm run loadtest -- send --strokes 4 --pixels 500 --x 15000 --y 15000 \
     --out ~/pixelwar-loadtest/batch-2000.json
   ```

2. Attendre que les abonnements `draw-shard-*` soient vides, puis relever les lignes
   `draw.shard.batch` de tous les shards :

   ```sh
   npm run loadtest -- shard-report --run ~/pixelwar-loadtest/batch-2000.json \
     --logs ~/pixelwar-loadtest/batch-2000-logs.json
   ```

3. Relever dans Cloud Monitoring, sur la même fenêtre :

   - `pubsub.googleapis.com/subscription/push_request_count` pour les abonnements
     `draw-shard-*`, par `response_class` : les classes autres que `ack` sont les
     refus de la limite n° 1 ;
   - `run.googleapis.com/request_count` pour chaque `draw-shard-*` : le nombre de
     requêtes réellement vues par le conteneur ;
   - l'âge maximal des pixels (`age_ms.max` des lignes `draw.shard.batch`).

4. Refaire la même mesure sur `main`/la révision précédente, ou comparer au run
   `cold-2` du 03/12 (160 000 pixels, 3 524 lots, 35 refus `remote_server_5xx`).

## Critères

- **Succès** : les 2 000 pixels produisent quelques messages push (≈ 4 à 8 en
  pratique), aucun `remote_server_5xx`/`response_class` non-`ack`, et le drain
  correspond au démarrage à froid (≈ 4 s) plus le traitement du shard.
- **Échec partiel** : le nombre de messages a bien baissé mais des refus persistent :
  la limite n° 1 n'est pas la seule cause, ou le shard reste trop lent.
- **À ne pas conclure** : un dessin d'un seul pixel par utilisateur ne gagne rien ;
  le regroupement entre requêtes (fenêtre de ≈ 25 ms) reste la piste suivante.

## Limites du prototype

- Regroupement **dans une requête** uniquement. Quatre onglets qui dessinent en même
  temps produisent quatre lots distincts, pas un lot commun.
- Un seul `correlation_id` par lot en pratique (celui du trait). Le parseur accepte
  plusieurs corrélations, mais le `traceparent` reste celui de la requête qui a publié.
- `MAX_DRAW_BATCH_EVENTS = 100` et `MAX_DRAW_BATCH_BASE64_CHARS = 64 Kio` pour
  rester sous la limite de corps du push (`MAX_PUSH_BYTES = 128 Kio`, données
  base64 ≤ 64 Kio). Le découpage vérifie la taille sérialisée de l'enveloppe et des
  événements, octets UTF-8 compris.
- Les logs `web.proxy.published` portent `pixels_requested`, `pixels_granted`,
  `pixels_refused`, `messages`, `shards` et `message_ids` ; un refus partiel de quota
  produit aussi `web.proxy.partially_refused`. La ligne `draw.shard.batch` porte
  `queue_depth`, le nombre de pixels encore en file quand le lot se termine.
- Pas de métrique dédiée au nombre de messages regroupés : se fier à
  `push_request_count` et à ces logs.
- Le test de charge ne simule pas encore plusieurs requêtes concurrentes regroupées
  dans une même fenêtre ; c'est volontaire pour ce premier prototype.
