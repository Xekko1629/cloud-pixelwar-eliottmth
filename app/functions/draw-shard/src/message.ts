import { canonicalEventId } from '@pixelwar/shared/grid';
import type { DrawCommand } from '@pixelwar/shared/drawing';

export const MAX_PUSH_BYTES = 16 * 1024;
export type InvalidReason = 'invalid_envelope' | 'invalid_data' | 'invalid_event' | 'invalid_attributes';
export class InvalidShardMessage extends Error {
  constructor(readonly reason: InvalidReason) { super(reason); }
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const snowflake = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;

/**
 * Push of pixel-draw-web: ONE web pixel (ADR-0014), the event the web-proxy publishes on
 * pixel-draw. The draw-worker parser (parseDrawPush) is left untouched: this topic is a new
 * contract, whose only difference is the optional `shard` attribute (draw-shards, step 3).
 * Coordinates, palette and author are validated by prepareDraw, as in DATA-02.
 */
export function parseShardPush(body: unknown, subscription: string) {
  if (!record(body) || body.subscription !== subscription || !record(body.message) ||
      typeof body.message.messageId !== 'string' || !/^[1-9][0-9]{0,39}$/.test(body.message.messageId) ||
      typeof body.message.data !== 'string' || body.message.data.length < 1 || body.message.data.length > 8 * 1024) {
    throw new InvalidShardMessage('invalid_envelope');
  }
  const decoded = Buffer.from(body.message.data, 'base64');
  if (decoded.toString('base64') !== body.message.data) throw new InvalidShardMessage('invalid_data');
  let event: unknown;
  try { event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)); }
  catch { throw new InvalidShardMessage('invalid_data'); }
  if (!record(event) || event.schema_version !== 1 || event.type !== 'pixel-draw' || event.source !== 'web' ||
      !record(event.actor) || !snowflake(event.actor.uid) || typeof event.actor.name !== 'string' ||
      typeof event.occurred_at !== 'string' || !record(event.payload) || event.payload.discord !== undefined ||
      !Array.isArray(event.payload.pixels) || event.payload.pixels.length !== 1 ||
      typeof event.event_id !== 'string' || typeof event.correlation_id !== 'string') {
    throw new InvalidShardMessage('invalid_event');
  }
  try {
    if (canonicalEventId(event.event_id) !== event.event_id || canonicalEventId(event.correlation_id) !== event.correlation_id) throw new Error();
  } catch { throw new InvalidShardMessage('invalid_event'); }
  const attrs = body.message.attributes;
  const keys = record(attrs) ? Object.keys(attrs).filter((key) => key !== 'shard').sort().join(',') : '';
  if (!record(attrs) || keys !== 'correlation_id,traceparent' || attrs.correlation_id !== event.correlation_id ||
      typeof attrs.traceparent !== 'string' || !/^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-0[01]$/.test(attrs.traceparent) ||
      (attrs.shard !== undefined && typeof attrs.shard !== 'string')) {
    throw new InvalidShardMessage('invalid_attributes');
  }
  const command: DrawCommand = {
    event_id: event.event_id, occurred_at: event.occurred_at, source: 'web',
    author: { uid: event.actor.uid, name: event.actor.name }, pixels: event.payload.pixels,
  };
  return { command, message_id: body.message.messageId, correlation_id: event.correlation_id, shard: attrs.shard as string | undefined };
}
