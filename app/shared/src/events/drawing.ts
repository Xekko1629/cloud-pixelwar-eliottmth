import type { DrawResult } from '../drawing';
import type { DrawPixel } from '../grid';
import type { DiscordContext } from './discord';

interface DrawEnvelope {
  schema_version: 1;
  type: 'pixel-draw';
  event_id: string;
  correlation_id: string;
  occurred_at: string;
  actor: { uid: string; name: string };
}
export type PixelDrawEvent = DrawEnvelope & (
  | { source: 'discord'; payload: { pixels: readonly DrawPixel[]; discord: DiscordContext } }
  | { source: 'web'; payload: { pixels: readonly DrawPixel[] } }
);

/**
 * Prototype (web-proxy batching): several independent pixel-draw events in one push message.
 * They keep their own event_id, correlation_id and occurred_at; only the transport is shared.
 * The batch is capped so that its base64 body stays under the draw-shard push limit.
 */
export const MAX_DRAW_BATCH_EVENTS = 100;
/**
 * The draw-shard parser refuses a Pub/Sub data field longer than this, in base64 characters.
 * The publisher chunks on the serialized batch, not only on the event count: one large event
 * (long author name, coordinates at the limit) must not make a 100-event batch oversized.
 */
export const MAX_DRAW_BATCH_BASE64_CHARS = 64 * 1024;
export interface PixelDrawBatchEvent {
  schema_version: 1;
  type: 'pixel-draw-batch';
  events: readonly PixelDrawEvent[];
}

/** Proposed ARCH-03 result contract, shared by draw-worker and future consumers. */
export interface DrawResultEvent {
  schema_version: 1;
  type: 'pixel-processed' | 'pixel-rejected';
  event_id: string;
  correlation_id: string;
  occurred_at: string;
  source: 'web' | 'discord';
  actor: { uid: string; name: string };
  payload: { result: DrawResult; discord?: DiscordContext };
}
