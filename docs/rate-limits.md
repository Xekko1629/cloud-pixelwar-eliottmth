# Calcul des quotas utilisateur

## Objet et responsabilités

`app/shared/src/grid/rate-limit.ts`, exporté par `@pixelwar/shared/grid`, calcule
une décision **pure**, sans réseau, SDK Firestore, écriture ni réservation de
quota. L'appelant persiste la décision dans la transaction de dessin. Les flux
Discord et web partagent la règle et le document `users/{uid}`.

## Contrat

- Fenêtres fixes alignées sur chaque minute UTC, début inclus, fin exclue.
  Ex. `[12:34:00, 12:35:00[`. Pas de remise à zéro planifiée : une fenêtre passée
  vaut logiquement zéro lors du prochain traitement.
- `now_ms` vient de l'horloge **serveur du worker**, rafraîchie à chaque tentative
  de transaction, après ses lectures. Jamais de l'heure client ou `occurred_at`.
  Le module ne lit pas lui-même `Date.now()` et reste déterministe.
- Source obligatoire : `config/global.default_limit_per_minute`, initialisée
  explicitement à **20**. L'override `ratelimit_overrides/{uid}.limit_per_minute`
  prend priorité s'il existe. Les limites sont des entiers sûrs positifs ou nuls.
- Une modification s'applique au prochain calcul sans effacer les pixels déjà
  consommés dans cette minute. `users.limit_per_minute` est un snapshot
  informatif, pas la source de la limite courante.
- Quota zéro = aucun dessin pour cet utilisateur tant que sa limite effective
  reste zéro. Un défaut global à zéro peut être relevé par un override ; ce
  n'est pas le drapeau de pause globale, que le worker doit vérifier séparément.
- Un événement `pixel-draw` porte un seul pixel (ADR-0014) : le worker appelle
  le calcul avec `pixel_count = 1`, une fois par événement, éventuellement
  plusieurs fois dans la même transaction si les écritures sont regroupées.
  Pour un trait plus long que le quota restant, les premiers pixels traités
  passent et les suivants sont refusés. Le calcul accepte toujours un
  `pixel_count` supérieur à 1 et refuse alors le lot entier, mais le pipeline de
  dessin ne s'en sert plus. Ne jamais lire `pixel_count` dans un compteur
  déclaré par le client.
- La rafale de fin/début de minute est assumée : jusqu'à 20 pixels juste avant
  la frontière puis 20 juste après avec une limite de 20.

Une configuration absente ou invalide provoque `RateLimitDataError`, même si un
override est valide. Pas de repli silencieux sur 20. Le worker doit laisser
réessayer avec backoff/DLQ et alerter ; ce n'est pas un rejet métier définitif.

## API et résultat

```ts
import { evaluateRateLimit } from '@pixelwar/shared/grid';

const decision = evaluateRateLimit({
  config: { default_limit_per_minute: 20 },
  override: null,
  usage: null, // sinon window_start, used_pixels et updated_at lus en transaction
  now_ms: Date.now(), // dans le worker, à chaque tentative de transaction
  pixel_count: 1, // un pixel par événement (ADR-0014)
});
```

`resolveRateLimit(config, override)` résout et valide uniquement la limite.
`INITIAL_DEFAULT_LIMIT_PER_MINUTE = 20` sert à l'initialisation explicite,
**pas à masquer une configuration manquante**.

Le résultat expose la limite, la taille demandée, `used_before`, le restant
après décision, `window_start_ms` et `reset_at_ms` :

- `allowed: true` : `next_usage` contient les valeurs numériques proposées
  (`window_start_ms`, `used_pixels`, `limit_per_minute`, `updated_at_ms`).
  Elles ne deviennent effectives qu'après le commit atomique du dessin.
- `allowed: false` : aucun `next_usage`, aucune consommation du lot.

| Refus métier | `retry_after_seconds` | Indication pour la notification |
| --- | --- | --- |
| `insufficient_quota` | Secondes jusqu'à la prochaine minute, arrondies au supérieur | Restant 0/20 : quota épuisé, réinitialisation dans 18 s |
| `batch_exceeds_limit` | `null` | Seulement si `pixel_count` dépasse la limite : n'arrive plus dans le pipeline de dessin, où `pixel_count = 1` (ADR-0014) |
| `drawing_disabled` | `null` | Quota effectif nul : pas de promesse de déblocage à la minute suivante |

Le délai est une information calculée au traitement, pas une garantie que le
quota sera disponible à réception du message Discord ou après une modification
admin. Le rendu du message relève de l'appelant. Ces sous-raisons correspondent
au motif métier/observabilité `rate_limit` dans le mapping d'événements.

`RateLimitDataError.code` distingue `invalid_configuration`, `invalid_usage`,
`invalid_clock` et `invalid_pixel_count`. Ne pas convertir automatiquement ces
exceptions en refus métier. Compteur négatif/non entier, fenêtre mal alignée ou
usage daté dans le futur : échec prudent, pas de reset qui recréerait du quota.
`updated_at` accepte la précision nanoseconde Firestore. Le début de fenêtre
exige une minute exacte, sans nanoseconde. L'heure worker est un entier en ms
depuis 1970 et la fenêtre, y compris sa fin, doit tenir dans la plage Firestore.

## Contrat transactionnel de l'appelant

**Source `web` ([ADR-0017](adr/0017-quota-reserve-avant-publication.md)).** Le quota
d'une requête web est réservé par `quota-reserver` (`createQuotaReservation` de
`@pixelwar/shared/drawing`) dans **une transaction séparée, avant la publication** :
les N premiers pixels qui tiennent dans le quota sont accordés, les autres ne sont
jamais publiés. `users/{uid}.last_reservation` rend la même réponse à une reprise
du même `reservation_id`. Les shards ne comptent aucun quota. Depuis ADR-0018, le `command-worker` réserve de
la même façon le pixel d'un `/draw`, avant de le publier. Le contrat ci-dessous décrit
la transaction historique du `draw-worker`, supprimé.

Dans **la même transaction serveur** :

1. Lire le document de déduplication par `event_id`. S'il existe, reprendre son
   résultat original, succès ou refus, sans réévaluer le quota ni la config.
2. Sinon, lire config, override et compteur, ainsi que les documents nécessaires
   au dessin. Toutes les lectures précèdent les écritures.
3. Reprendre l'heure worker pour cette tentative et appeler le calcul pur.
   Un changement concurrent de config/override/compteur doit provoquer la
   relecture et le recalcul via la transaction, pas l'emploi d'un cache local.
4. Acceptation : écrire tuiles, métadonnées, deltas, compteur et résultat de
   déduplication ensemble. Convertir les temps numériques avec le vrai
   `Timestamp.fromMillis` du SDK ; ne pas écrire de faux objets Timestamp.
5. Refus métier : mémoriser le refus et les détails nécessaires pour restituer
   le résultat original, sans dessin ni consommation du lot. Pas de `next_usage`
   à appliquer. Une nouvelle action utilisateur reçoit un nouvel `event_id`.
6. Erreur technique : pas de résultat définitif ni de commit partiel. Laisser
   les mécanismes de reprise agir ; ne pas lancer une boucle immédiate infinie.

Pour Discord, ne pas consommer le quota dans une transaction séparée ; pour
aucune source, ne faire confiance au frontend pour l'autorisation. Sérialiser les modifications concurrentes via
`users/{uid}`, commun à Discord/web (identité ADR-0005). Ne pas supprimer ce
compteur ou changer son `window_start` lors d'un override admin.

La conservation des résultats de déduplication doit couvrir l'horizon autorisé
de rejeu Pub/Sub/DLQ, avec une marge définie par la politique de rétention.
Ne pas réutiliser le TTL court des deltas pour ces documents. La publication du
résultat doit gérer une interruption après commit et un rejeu ; elle n'est pas
effectuée par le calcul pur. Aucun appel Discord/Pub/Sub dans une callback de
transaction susceptible d'être réexécutée.

## Initialisation et migration

Avant d'utiliser le quota en production, initialiser le champ `default_limit_per_minute`
à 20 dans `config/global`, via une opération admin autorisée qui **préserve**
les champs pause/version/taille existants. Une simple mise à jour ciblée ou un
merge convient ; ne pas remplacer le document complet par ce seul champ.
Vérifier le projet ciblé, les droits admin et la valeur relue après l'opération.

## Vérification

Depuis `app/`, Node 24 : `npm run typecheck`, `npm run test:coverage` et
`npm run test:integration`. Tests unitaires DATA-03 : frontières UTC, compteurs,
brush, override/défaut modifiés, quota zéro, lot trop grand, données invalides,
arithmétique sûre et propositions immuables. La pureté du calcul ne démontre pas
l'atomicité de son intégration : vérifier concurrence et rejeu avec la transaction
de l'appelant et le stockage réellement utilisés.

## Références
- [Transactions Firestore : atomicité, lectures et retries](https://firebase.google.com/docs/firestore/manage-data/transactions)
- [Contention et isolation des transactions serveur](https://firebase.google.com/docs/firestore/transaction-data-contention)
