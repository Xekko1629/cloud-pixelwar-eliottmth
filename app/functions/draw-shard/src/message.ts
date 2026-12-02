import { canonicalEventId } from '@pixelwar/shared/grid';
import { stableId, type DrawCommand } from '@pixelwar/shared/drawing';
import type { DiscordContext } from '@pixelwar/shared/events';

/** As the draw-worker: a Discord interaction token makes a pixel event up to a few KiB. */
export const MAX_PUSH_BYTES = 128 * 1024;
export type InvalidReason = 'invalid_envelope' | 'invalid_data' | 'invalid_event' | 'invalid_notification' | 'invalid_attributes';
export class InvalidShardMessage extends Error {
  constructor(readonly reason: InvalidReason) { super(reason); }
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const snowflake = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;

/**
 * Push of the draw shards' topic: ONE pixel (ADR-0014), web or Discord (ADR-0018), the event the
 * web-proxy and the command-worker publish, plus the optional `shard` attribute. A Discord pixel
 * carries its interaction context, checked exactly as the draw-worker does, for its result.
 * Coordinates, palette and author are validated by prepareDraw, as in DATA-02.
 */
export function parseShardPush(body: unknown, subscription: string, applicationId?: string) {
  if (!record(body) || body.subscription !== subscription || !record(body.message) ||
      typeof body.message.messageId !== 'string' || !/^[1-9][0-9]{0,39}$/.test(body.message.messageId) ||
      typeof body.message.data !== 'string' || body.message.data.length < 1 || body.message.data.length > 64 * 1024) {
    throw new InvalidShardMessage('invalid_envelope');
  }
  const decoded = Buffer.from(body.message.data, 'base64');
  if (decoded.toString('base64') !== body.message.data) throw new InvalidShardMessage('invalid_data');
  let event: unknown;
  try { event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)); }
  catch { throw new InvalidShardMessage('invalid_data'); }
  if (!record(event) || event.schema_version !== 1 || event.type !== 'pixel-draw' ||
      (event.source !== 'web' && event.source !== 'discord') ||
      !record(event.actor) || !snowflake(event.actor.uid) || typeof event.actor.name !== 'string' ||
      typeof event.occurred_at !== 'string' || !record(event.payload) ||
      !Array.isArray(event.payload.pixels) || event.payload.pixels.length !== 1 ||
      typeof event.event_id !== 'string' || typeof event.correlation_id !== 'string') {
    throw new InvalidShardMessage('invalid_event');
  }
  try {
    if (canonicalEventId(event.event_id) !== event.event_id || canonicalEventId(event.correlation_id) !== event.correlation_id) throw new Error();
  } catch { throw new InvalidShardMessage('invalid_event'); }
  let discord: DiscordContext | undefined;
  if (event.source === 'discord') {
    // Not an invalid message: a configuration gap (503), so that Pub/Sub keeps the pixel.
    if (!applicationId) throw new Error('Discord application configuration unavailable');
    const context = event.payload.discord;
    if (!record(context) || context.application_id !== applicationId || !snowflake(context.application_id) ||
        !snowflake(context.interaction_id) || !snowflake(context.channel_id) || !snowflake(context.guild_id) ||
        typeof context.interaction_token !== 'string' || context.interaction_token.length < 1 || context.interaction_token.length > 4096 ||
        stableId(`pixelwar:discord-command:v1:${applicationId}`, context.interaction_id) !== event.event_id ||
        new Date(Number((BigInt(context.interaction_id) >> 22n) + 1420070400000n)).toISOString() !== event.occurred_at) {
      throw new InvalidShardMessage('invalid_notification');
    }
    discord = { application_id: context.application_id, interaction_id: context.interaction_id,
      channel_id: context.channel_id, guild_id: context.guild_id, interaction_token: context.interaction_token };
  } else if (event.payload.discord !== undefined) throw new InvalidShardMessage('invalid_notification');
  const attrs = body.message.attributes;
  const keys = record(attrs) ? Object.keys(attrs).filter((key) => key !== 'shard').sort().join(',') : '';
  if (!record(attrs) || keys !== 'correlation_id,traceparent' || attrs.correlation_id !== event.correlation_id ||
      typeof attrs.traceparent !== 'string' || !/^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-0[01]$/.test(attrs.traceparent) ||
      (attrs.shard !== undefined && typeof attrs.shard !== 'string')) {
    throw new InvalidShardMessage('invalid_attributes');
  }
  const command: DrawCommand = {
    event_id: event.event_id, occurred_at: event.occurred_at, source: event.source,
    author: { uid: event.actor.uid, name: event.actor.name }, pixels: event.payload.pixels,
  };
  return {
    command, discord, message_id: body.message.messageId, correlation_id: event.correlation_id,
    traceparent: attrs.traceparent, shard: attrs.shard as string | undefined,
  };
}
