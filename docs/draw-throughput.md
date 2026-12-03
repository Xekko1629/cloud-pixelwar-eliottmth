# Mesure du débit du parcours de dessin

## Objectif

Depuis l'[ADR-0014](adr/0014-un-evenement-par-pixel.md), chaque pixel est un message
`pixel-draw`. Le `draw-worker` en regroupe jusqu'à 128 par transaction
(`concurrency = 128`), avec au plus `draw_worker_max_instances` instances
([profil](draw-worker.md)). Cette mesure répond à deux
questions, en dev seulement :

- combien de pixels par seconde le parcours traite avec ce profil ;
- combien de temps attend un utilisateur dont le tracé fait 500 pixels, seul ou
  avec d'autres.

C'est une mesure ponctuelle, pas le test de charge de la démonstration : celui-ci
reste OBS-05a (k6 ou Locust), qui peut reprendre ce protocole.

## Outil

`app/tools/loadtest/` envoie des tracés sur `POST /api/pixels` par la gateway,
comme le navigateur, puis relit les lignes `draw.shard.batch` des `draw-shard-<i>`.
Jusqu'au 02/12, il relisait les logs `draw.result.published` du `draw-worker`
(supprimé, ADR-0018) : les commandes `report` et `--topic pixel-draw` des mesures
ci-dessous n'existent plus.

```sh
cd app
npm run loadtest -- send --strokes 1 --pixels 500 --x 15000 --y 15000 --out ~/pixelwar-loadtest/run-500.json
# Attendre que les abonnements draw-shard-<i> soient vides, puis lancer la commande gcloud affichée.
npm run loadtest -- shard-report --run ~/pixelwar-loadtest/run-500.json --logs ~/pixelwar-loadtest/logs-500.json
```

- Tous les tracés partent en même temps, comme plusieurs navigateurs.
- Chaque tracé occupe 5 lignes de 100 pixels ; deux tracés sont espacés de 10 lignes.
- Le fichier du run contient les ids d'événements publiés, jamais le token. Il est
  créé avant l'envoi et n'écrase jamais un run précédent.
- Une erreur inattendue est remplacée par un texte fixe.

Le rapport donne, pour les pixels du run :

| Champ | Sens |
| --- | --- |
| `drain_seconds` | Du premier envoi au dernier pixel traité : l'attente de l'utilisateur |
| `pixels_per_second` | Pixels traités / `drain_seconds`, démarrage à froid compris |
| `steady_pixels_per_second` | Rythme entre le premier et le dernier pixel traité |
| `latency_seconds` | Par pixel, de l'envoi de son tracé à son traitement (p50, p95, max) |
| `pixels.rejected` | Refus métier (quota, pause…) : la mesure n'est valable qu'à 0 |
| `pixels.missing` | Pixels sans log : attendre, ou chercher dans la DLQ |
| `pixels.redelivered` | Relivraisons Pub/Sub du même pixel |

## Préparation

1. Relever sa limite : `/admin ratelimit` à 2000 pixels par minute. Le quota compte
   chaque pixel ([ADR-0014](adr/0014-un-evenement-par-pixel.md)) : sans cela, le
   21ᵉ pixel est refusé et la mesure est fausse.
2. Se connecter sur le frontend dev, puis copier le JWT de session depuis les outils
   du navigateur (`sessionStorage`, clé `pixelwar.session`, champ `token`). Il vaut
   15 minutes. Le saisir sans qu'il apparaisse à l'écran ni dans l'historique :

   ```sh
   read -rs PIXELWAR_SESSION_TOKEN && export PIXELWAR_SESSION_TOKEN
   export PIXELWAR_GATEWAY_URL=https://<defaultHostname de la gateway dev>
   ```

3. Dessiner dans un coin réservé (par exemple vers x = 15 000) : ces pixels
   agrandissent la zone peinte, donc l'image de `/get`.

## Paliers

| Palier | Commande | Ce qu'il montre |
| --- | --- | --- |
| 1 | `--strokes 1 --pixels 50` | Démarrage à froid, petit tracé |
| 2 | `--strokes 1 --pixels 500` | Un tracé maximal seul |
| 3 | `--strokes 4 --pixels 500` | Quatre utilisateurs en même temps (2000 pixels) |

Attendre la fin d'un palier, et une minute pour le quota, avant le suivant. Pendant
chaque palier, relever dans Cloud Monitoring les messages en attente de l'abonnement
`draw-worker` (`subscription/num_undelivered_messages`) et le nombre d'instances
du service `draw-worker`.

## Après la mesure

- Remettre la limite à sa valeur précédente avec `/admin ratelimit`.
- Si besoin, `/admin clear` pour effacer les pixels de test.
- Reporter les résultats datés ci-dessous. Changer `concurrency` est une décision
  séparée, avec sa propre PR. Pour la démonstration de montée en charge, refaire le
  palier 3 avec `draw_worker_max_instances` à 2, puis 4, puis 5, avec **quatre
  comptes différents**, et relever pour chaque valeur : débit, refus `429` de
  `draw-worker`, âge du plus vieux message, taille moyenne des groupes
  (`draw.group.committed`) et nombre de `draw.group.fallback`.

## Charge multi-comptes

Avec un seul compte, toutes les instances écrivent les mêmes documents (son
`users/{uid}`, les mêmes tuiles) : Firestore les sérialise, et plus d'instances
donnent plus de collisions, pas plus de débit. `loadtest publish` simule plusieurs
utilisateurs répartis sur la toile, pour mesurer la montée en charge du
`draw-worker` (§4 du sujet).

```
loadtest publish ──► Pub/Sub pixel-draw-web (attribut shard) ──► draw-shard-<i> ──► Firestore
```

(Mesures du 27 au 29/11 : `pixel-draw` et `draw-worker`, supprimés depuis.)

- **Ce qui est court-circuité :** la gateway, la session OAuth, le `web-proxy` et le
  `quota-reserver`. Les pixels sont des événements `web` au format exact du
  `web-proxy` (`webDrawEvents`, vérifié par le `parseDrawPush` du worker dans les
  tests). Exception assumée à l'[ADR-0017](adr/0017-quota-reserve-avant-publication.md),
  pour dev et lancée par une personne : seul le `web-proxy` publie des pixels web.
- **Ce qui est mesuré :** le `draw-worker` et Firestore, là où est le goulot. Le
  quota n'est pas testé : un pixel web a son quota réservé en amont, le worker ne le
  compte pas et n'écrit pas `users/{uid}`. Le `web-proxy` reste à mesurer à part.
- **Comptes synthétiques :** jusqu'à 100 000, uid `900000000000000001` à `900000000000100000`, noms `load-000001`… ; 200 000 pixels au plus par run (événements en mémoire, ids dans le fichier du run) ;
  chaque compte dessine dans sa zone, sur une grille de comptes espacés de
  `--spread` pixels (64 : une tuile chacun), en lignes de 20 pixels.
- **Rythme :** `--rate` pixels par seconde au total, en tranches de 100 ms, comptes
  entrelacés : chaque instance reçoit un mélange d'utilisateurs.
- **Garde-fous :** seul `cloud-pixelwar-dev` est accepté ; `plan` montre la zone et
  la durée sans rien publier ; le fichier du run n'écrase jamais un run précédent ;
  une erreur de publication n'est jamais recopiée.
- **Ce qui reste après :** les pixels sur la toile de dev (choisir une zone à
  l'écart) ; les résultats `processed_events` et les deltas expirent seuls.

Lancement, par Benjamin, avec son identité (`gcloud auth application-default login`) :

```sh
cd app
npm run loadtest -- plan --project cloud-pixelwar-dev --accounts 100 --pixels 80 --rate 150 --x 20000 --y 20000 --spread 64 --shards 8
npm run loadtest -- publish --project cloud-pixelwar-dev --accounts 100 --pixels 80 --rate 150 --x 20000 --y 20000 --spread 64 --shards 8 --out ~/pixelwar-loadtest/multi-5.json
# Files vides, puis la commande gcloud affichée, puis :
npm run loadtest -- shard-report --run ~/pixelwar-loadtest/multi-5.json --logs ~/pixelwar-loadtest/logs-multi-5.json
```

Paliers : 2, 5 et 10 instances (`--max-instances`, à refaire après chaque Deploy),
même charge, file vidée (`seek`) entre deux paliers, une zone nouvelle par palier
(`--x` décalé) pour que les tuiles de départ soient comparables. Un `--rate`
au-dessus du débit attendu (150 px/s pour 5 instances) montre le plafond ; à
comparer : débit, `attempts`, `draw.group.split` et `draw.group.fallback`.

## Rafale sur des shards froids (`coldburst`)

Sert à provoquer la limite n° 11 de l'ADR-0018 : Cloud Run démarre parfois une **2e instance**
d'un shard malgré `max_instances = 1`, quand une rafale arrive sur un shard sans instance
(observé 1 fois sur 13 en dev le 02/12). La commande frappe tous les shards en même temps.

- Une région par shard, trouvée avec `drawShardOf` sur la ligne de `--x`, `--y`, puis
  `--pixels` pixels par shard (lignes de 20 px), publiés **sans étalement** sur
  `pixel-draw-web` par des comptes synthétiques. Dev seulement, comme `publish`.
- Sans `--out`, elle affiche seulement le plan (régions, volume) : rien n'est publié ni lu.
- Avec `--out`, elle lit d'abord les logs (`gcloud`, lecture seule) et **refuse de publier**
  si un shard a écrit un lot dans les 15 dernières minutes.
- Choisir une zone vide : `config/global.size` est `null` en dev (grille infinie) ; le
  02/12, les bornes dessinées allaient de y = -6 858 à 51 399, d'où `--y -20480`.

```sh
# Accord de l'équipe, puis 15 minutes sans dessin en dev.
npm run loadtest -- coldburst --project cloud-pixelwar-dev --shards 8 --pixels 15000 --x 0 --y -20480
npm run loadtest -- coldburst --project cloud-pixelwar-dev --shards 8 --pixels 15000 --x 0 --y -20480 --out ~/pixelwar-loadtest/cold-1.json
# Files vides, puis la commande gcloud affichée, puis :
npm run loadtest -- shard-report --run ~/pixelwar-loadtest/cold-1.json --logs ~/pixelwar-loadtest/logs-cold-1.json
```

Le rapport a une entrée `shards` par `draw-shard-<i>` : `instances`, `overlap_seconds`
(temps où deux instances ont écrit), `conflicts`, `failed_requests` et `failure_reasons`,
`longest_pause_seconds`, `pauses_over_3s`. Attendu depuis le 02/12 (8 tentatives sur
conflit) : un shard à 2 instances montre des `conflicts`, mais 0 `failed_requests` et aucune
pause de plus de 3 s due aux conflits. Sans doublon, recommencer 15 minutes plus tard.

## Résultats

**27/11, 12:14–12:18 UTC, dev, `89eb0cc`, 2 instances, tracés au pinceau web** (pas
`npm run loadtest`) : 10 tracés, 2 385 pixels, tous traités, un résultat par pixel.

| Rafale | Pixels | Durée | Débit |
| --- | --- | --- | --- |
| 12:16:15, 4 tracés simultanés | 1 548 | 83 s | ≈ 19 px/s |
| 12:17:48, 3 tracés | 777 | 32 s | ≈ 24 px/s |

- 144 groupes, 16 pixels en moyenne, 31 au plus.
- Une requête occupe sa place 1,9 s en médiane (span `pixel-draw` : 1,7 s).
- 1 291 refus `429` « no available instance » : 2 instances × 32 places saturées ;
  les relivraisons Pub/Sub (10 à 60 s) font la traîne, jusqu'à 83 s après le clic.
- Nombre de comptes non relevé (`user_id` absent des logs de `web-proxy`).

**27/11, 14:08:51–14:20:21 UTC, dev, `6576355`, 5 instances × 32, un seul compte**
(champs de temps de `draw.group.committed`) : 112 requêtes web, dont 106 à 14:11
(origine à identifier), soit environ 53 000 pixels envoyés ; 8 266 traités, le reste
supprimé à 14:19:52 (`gcloud pubsub subscriptions seek`).

| Mesure (470 groupes) | Médiane | p90 | p99 |
| --- | --- | --- | --- |
| `read_processed_ms` | 18 | 27 | 81 |
| `read_people_ms` | 14 | 193 | 895 |
| `read_tiles_ms` | 54 | 167 | 592 |
| `wait_ms` | 3 827 | 12 510 | 20 088 |
| `transaction_ms` | 4 614 | 13 989 | 20 199 |

| `attempts` | Groupes | `transaction_ms` moyen |
| --- | --- | --- |
| 1 | 89 | 324 |
| 2 | 92 | 2 309 |
| 3 | 135 | 5 396 |
| 4 | 112 | 10 386 |
| 5 | 42 | 16 607 |

- Débit : environ 12 px/s, soit 2,4 px/s par instance.
- Les lectures sont rapides ; 81 % des transactions sont rejouées. Presque tout le temps
  est l'attente du SDK entre deux tentatives, sur le document `users/{uid}` du seul
  compte (`config/global` n'a pas changé depuis 12:48).
- Le 13:04–13:05 à 56 instances : 1 961 pixels en DLQ après 10 livraisons.
- Suite : groupes de 128, reprises rapides, 20 livraisons ([profil](draw-worker.md)).

## Expérience draw-shards (01/12, dev)

Décision et limites : [ADR-0018](adr/0018-draw-shards-proprietaire-par-region.md).
Outil : `npm run loadtest -- publish ... --shards N` (alors avec `--topic pixel-draw-web`), puis
`loadtest shard-report` sur les lignes `draw.shard.batch` de tous les `draw-shard-i`.
Run files et logs : `~/pixelwar-loadtest/` (`shard-hot-1`, `shards4-dispersed`,
`site-bloc-logs`, `top4-a`, `top4-b`, `top4-logs`).

| Heure (UTC) | Charge | Shards | Débit | `429` | Autres refus push |
| --- | --- | --- | --- | --- | --- |
| 11:23 | 1 compte, 40 000 px, zone x 99 328, y 51 200 | 1 | ≈ 340 px/s en moyenne, ≈ 1 030 en pic | 3 612 | — |
| 13:29 | 20 000 comptes × 2 px, 2 000 px/s, x 110 000, y 30 000, `--spread 64` | 4 | ≈ 1 186 px/s en moyenne, 1 340 en régime établi | 0 | — |
| 13:35 | pinceau sur le site, ≈ 27 000 px, une région | 4 (1 sollicité) | ≈ 360 px/s en moyenne, ≈ 690 en pic | 1 859 | — |
| 14:12 | 2 × (4 comptes × 20 000 px), 2 × 2 000 px/s, 8 blocs denses (x 143 360 et 145 408, y 30 720), 2 par shard | 4 | ≈ 3 036 px/s en pic (10 s), ≈ 575 en moyenne | 2 590 | 4 = 0 ; 10 701 `500`/`503` sur le shard 3 |

- Tous les pixels écrits (tuiles relues dans Firestore), 0 conflit, 0 DLQ.
- Écritures Firestore par pixel : 0,06 à 0,10 en dense, 2,06 en dispersé.
- 14:12 : les `500`/`503` sont comptés par Pub/Sub (`push_request_count`) mais absents
  de Cloud Run ; ils expliquent la traîne (dernier lot à 14:17:23, file du shard 3 à
  19 362 messages, plus vieux message 227 s). Lots de 77 ms en médiane.
- Coût mesuré du test de 14:12 : 272 s d'instance, 436 Mo Pub/Sub, ≈ 14 200 écritures,
  soit ≈ 0,05 $.
