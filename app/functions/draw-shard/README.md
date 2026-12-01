# Draw shard (expérience draw-shards)

Entrée HTTP Node.js 24 : `handleDrawShard`. Consomme `pixel-draw-web` (pixels **web**
seulement) et écrit les tuiles par lots, en propriétaire unique de sa zone
(`app/shared/src/drawing/shard.ts`). Pas de `processed_events`, pas de résultat publié :
le `204` part après le commit qui contient le pixel.

Expérience du 01/12/2026, derrière `enable_draw_shards` (dev seulement) : `draw_shard_count`
services `draw-shard-<i>`, chacun abonné aux messages dont l'attribut `shard` vaut `<i>`
(`drawShardOf`, région du pixel). Un pixel mal routé est journalisé (`draw.shard.misrouted`)
et dessiné quand même : les préconditions protègent les tuiles. Plan :
`pixelwar-notes-personnelles/plans/2026-12-01-draw-shards.md`.

## Carte des fichiers

- `src/message.ts` : validation du push. Contrat de `pixel-draw-web` : celui d'un pixel web
  de `pixel-draw`, plus un attribut optionnel `shard` (nouveau topic, nouveau contrat).
- `src/index.ts` : handler, une ligne `draw.shard.batch` par lot, réponses 204/400/503.
- `src/*.test.ts` : tests unitaires et HTTP réels.

Réponses : `204` pixel écrit, ignoré (pas plus récent que celui stocké) ou refusé (pause,
hors grille, trop vieux, tuile pleine) ; `400` message invalide (Pub/Sub l'envoie en DLQ) ;
`503` non écrit, Pub/Sub le relivre.
