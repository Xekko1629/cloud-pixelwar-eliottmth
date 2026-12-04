import { canonicalEventId } from '@pixelwar/shared/grid';
import { stableId, type DrawCommand } from '@pixelwar/shared/drawing';
import { MAX_DRAW_BATCH_BASE64_CHARS, MAX_DRAW_BATCH_EVENTS, type DiscordContext } from '@pixelwar/shared/events';

/** A Discord interaction token makes a pixel event up to a few KiB; a batch stays under 64 KiB. */
export const MAX_PUSH_BYTES = 128 * 1024;
export type InvalidReason = 'invalid_envelope' | 'invalid_data' | 'invalid_event' | 'invalid_notification' | 'invalid_attributes';
export class InvalidShardMessage extends Error {
  constructor(readonly reason: InvalidReason) { super(reason); }
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const snowflake = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;

/** One `pixel-draw` event: the only shape before the web-proxy batching prototype. */
function parsePixelEvent(value: unknown, applicationId?: string): { command: DrawCommand; correlation_id: string; discord?: DiscordContext } {
  if (!record(value) || value.schema_version !== 1 || value.type !== 'pixel-draw' ||
      (value.source !== 'web' && value.source !== 'discord') ||
      !record(value.actor) || !snowflake(value.actor.uid) || typeof value.actor.name !== 'string' ||
      typeof value.occurred_at !== 'string' || !record(value.payload) ||
      !Array.isArray(value.payload.pixels) || value.payload.pixels.length !== 1 ||
      typeof value.event_id !== 'string' || typeof value.correlation_id !== 'string') {
    throw new InvalidShardMessage('invalid_event');
  }
  try {
    if (canonicalEventId(value.event_id) !== value.event_id || canonicalEventId(value.correlation_id) !== value.correlation_id) throw new Error();
  } catch { throw new InvalidShardMessage('invalid_event'); }
  let discord: DiscordContext | undefined;
  if (value.source === 'discord') {
    // Not an invalid message: a configuration gap (503), so that Pub/Sub keeps the pixel.
    if (!applicationId) throw new Error('Discord application configuration unavailable');
    const context = value.payload.discord;
    if (!record(context) || context.application_id !== applicationId || !snowflake(context.application_id) ||
        !snowflake(context.interaction_id) || !snowflake(context.channel_id) || !snowflake(context.guild_id) ||
        typeof context.interaction_token !== 'string' || context.interaction_token.length < 1 || context.interaction_token.length > 4096 ||
        stableId(`pixelwar:discord-command:v1:${applicationId}`, context.interaction_id) !== value.event_id ||
        new Date(Number((BigInt(context.interaction_id) >> 22n) + 1420070400000n)).toISOString() !== value.occurred_at) {
      throw new InvalidShardMessage('invalid_notification');
    }
    discord = { application_id: context.application_id, interaction_id: context.interaction_id,
      channel_id: context.channel_id, guild_id: context.guild_id, interaction_token: context.interaction_token };
  } else if (value.payload.discord !== undefined) throw new InvalidShardMessage('invalid_notification');
  return {
    command: {
      event_id: value.event_id, occurred_at: value.occurred_at, source: value.source,
      author: { uid: value.actor.uid, name: value.actor.name }, pixels: value.payload.pixels,
    },
    correlation_id: value.correlation_id,
    discord,
  };
}

/**
 * Push of the draw shards' topic: one `pixel-draw` (ADR-0014), web or Discord (ADR-0018), or the
 * web-proxy batching prototype's `pixel-draw-batch` envelope. Every event keeps its own identity;
 * the optional `shard` attribute routes the message. A Discord pixel carries its interaction
 * context, checked here, for its result. Coordinates, palette and author are validated by
 * prepareDraw, as in DATA-02.
 */
export function parseShardPush(body: unknown, subscription: string, applicationId?: string) {
  if (!record(body) || body.subscription !== subscription || !record(body.message) ||
      typeof body.message.messageId !== 'string' || !/^[1-9][0-9]{0,39}$/.test(body.message.messageId) ||
      typeof body.message.data !== 'string' || body.message.data.length < 1 || body.message.data.length > MAX_DRAW_BATCH_BASE64_CHARS) {
    throw new InvalidShardMessage('invalid_envelope');
  }
  const decoded = Buffer.from(body.message.data, 'base64');
  if (decoded.toString('base64') !== body.message.data) throw new InvalidShardMessage('invalid_data');
  let payload: unknown;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)); }
  catch { throw new InvalidShardMessage('invalid_data'); }

  let events: unknown[];
  let batch = false;
  if (record(payload) && payload.schema_version === 1 && payload.type === 'pixel-draw-batch') {
    if (!Array.isArray(payload.events) || payload.events.length < 1 || payload.events.length > MAX_DRAW_BATCH_EVENTS) {
      throw new InvalidShardMessage('invalid_event');
    }
    events = payload.events;
    batch = true;
  } else {
    events = [payload];
  }
  const parsed = events.map((event) => {
    // A batch is a web-proxy transport detail: Discord pixels keep their one-pixel message,
    // whose result is published from the message itself.
    if (batch && record(event) && event.source !== 'web') throw new InvalidShardMessage('invalid_event');
    return parsePixelEvent(event, applicationId);
  });
  if (batch && new Set(parsed.map((item) => item.command.event_id)).size !== parsed.length) {
    throw new InvalidShardMessage('invalid_event');
  }
  const first = parsed[0]!;
  const attrs = body.message.attributes;
  const keys = record(attrs) ? Object.keys(attrs).filter((key) => key !== 'shard').sort().join(',') : '';
  if (!record(attrs) || keys !== 'correlation_id,traceparent' || attrs.correlation_id !== first.correlation_id ||
      typeof attrs.traceparent !== 'string' || !/^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-0[01]$/.test(attrs.traceparent) ||
      (attrs.shard !== undefined && typeof attrs.shard !== 'string')) {
    throw new InvalidShardMessage('invalid_attributes');
  }
  return {
    commands: parsed.map((item) => item.command),
    // DrawCommand keeps no correlation id: keep the parallel list for the writer's batch line.
    correlations: parsed.map((item) => item.correlation_id),
    // Kept for the single-event callers and tests; a batch exposes its events through `commands`.
    command: first.command,
    discord: batch ? undefined : first.discord,
    message_id: body.message.messageId, correlation_id: first.correlation_id,
    traceparent: attrs.traceparent, shard: attrs.shard as string | undefined,
  };
}
