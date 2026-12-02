# Draw shard

Entrée HTTP Node.js 24 : `handleDrawShard`. Consomme `pixel-draw-web` (pixels web et
Discord) et écrit les tuiles par lots, en propriétaire unique de sa zone
(`app/shared/src/drawing/shard.ts`). Pas de `processed_events` : le `204` part après le
commit qui contient le pixel. Pour un pixel Discord, le résultat (`pixel-processed` ou
`pixel-rejected`) est d'abord publié pour le `discord-notifier` ; son quota a déjà été
réservé par le `command-worker` (ADR-0018, section 4). Le refus le plus récent de chaque
utilisateur d'un lot est écrit au mieux dans `users/{uid}.last_rejection`. Les métriques
`pixelwar.draw.result_*` sont celles du `draw-worker`.

Seul chemin d'écriture des pixels depuis le 02/12/2026 (ADR-0018, le `draw-worker` est
supprimé) : `draw_shard_count` services `draw-shard-<i>` (8 en dev, 16 en prd), chacun
abonné aux messages dont l'attribut `shard` vaut `<i>`
(`drawShardOf`, région du pixel). Un pixel mal routé est journalisé (`draw.shard.misrouted`)
et dessiné quand même : les préconditions protègent les tuiles. Plan :
`pixelwar-notes-personnelles/plans/2026-12-01-draw-shards.md`.

## Carte des fichiers

- `src/message.ts` : validation du push. Contrat de `pixel-draw-web` : celui d'un pixel de
  `pixel-draw` (web ou Discord, avec son contexte d'interaction validé), plus un attribut
  optionnel `shard`.
- `src/publisher.ts` : publication du résultat d'un pixel Discord.
- `src/index.ts` : handler, une ligne `draw.shard.batch` par lot, réponses 204/400/503.
  Variables : `PIXEL_DRAW_WEB_SUBSCRIPTION`, `DRAW_SHARDS`, `DRAW_SHARD_INDEX`,
  `DISCORD_APPLICATION_ID`, `PIXEL_PROCESSED_TOPIC`, `PIXEL_REJECTED_TOPIC`.
- `src/*.test.ts` : tests unitaires et HTTP réels.

Réponses : `204` pixel écrit, ignoré (pas plus récent que celui stocké) ou refusé (pause,
hors grille, trop vieux, tuile pleine) ; `400` message invalide (Pub/Sub l'envoie en DLQ) ;
`503` non écrit ou résultat Discord non publié, Pub/Sub le relivre.
