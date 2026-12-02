import type { DrawResult } from '@pixelwar/shared/drawing';
import { resultEvent } from '@pixelwar/shared/drawing/result';
import type { DrawResultEvent, RoutedDiscordEvent } from '@pixelwar/shared/events';
import { MAX_DRAW_SHARDS, drawShardOf } from '@pixelwar/shared/grid';
import type { ReserveQuota } from './quota';

export type DiscordDraw = Extract<RoutedDiscordEvent, { type: 'pixel-draw' }>;

/** Draw shards of ADR-0018: their count, and the quota-reserver that counts Discord pixels. */
export interface ShardedDrawSettings {
  shards: number;
  reserve?: ReserveQuota;
  now?: () => number;
}
export type ShardedDraw =
  | { type: 'publish'; shard: string }
  | { type: 'rejected'; event: DrawResultEvent; result: DrawResult };

/** DRAW_SHARDS of the environment: the shard count, or none (the draw-worker path). */
export function shardCount(value: string | undefined): number | undefined {
  if (value === undefined || !/^[1-9][0-9]?$/.test(value) || Number(value) > MAX_DRAW_SHARDS) return undefined;
  return Number(value);
}

/**
 * A Discord pixel for the draw shards (ADR-0018): the shards never write users/{uid}, so its
 * quota is reserved here first, as the web-proxy does for the web (ADR-0017). The reservation id
 * is the command's event id: a redelivery gets the stored answer without counting again.
 * Granted: published with the attribute `shard`. Refused: answered at once with the
 * pixel-rejected result the draw-worker would have published (rate_limit or paused); the
 * quota-reserver already wrote users/{uid}.last_rejection.
 */
export async function shardedDraw(event: DiscordDraw, settings: ShardedDrawSettings): Promise<ShardedDraw> {
  if (!settings.reserve) throw new Error('Quota reservation unavailable');
  const [pixel] = event.payload.pixels;
  const reservation = await settings.reserve({ reservation_id: event.event_id, uid: event.actor.uid, pixel_count: 1 });
  if (reservation.granted === 1) return { type: 'publish', shard: String(drawShardOf(pixel.x, pixel.y, settings.shards)) };
  if (!Number.isSafeInteger(reservation.canvas_version) || reservation.canvas_version! < 1) throw new Error('Reservation without canvas version');
  const command = { event_id: event.event_id, occurred_at: event.occurred_at, source: 'discord' as const, author: event.actor, pixels: event.payload.pixels };
  const result: DrawResult = {
    schema_version: 1, result_id: `draw-result:${event.event_id}`, event_id: event.event_id, occurred_at: event.occurred_at,
    processed_at: new Date((settings.now ?? Date.now)()).toISOString(), source: 'discord', uid: event.actor.uid,
    canvas_version: reservation.canvas_version!, type: 'pixel-rejected',
    requested_pixels: 1, applied_pixels: 0, ignored_pixels: 0, regions: [],
    reason: reservation.reason === 'paused' ? 'paused' : 'rate_limit',
  };
  return { type: 'rejected', result, event: resultEvent(result, command, event.correlation_id, event.payload.discord) };
}
