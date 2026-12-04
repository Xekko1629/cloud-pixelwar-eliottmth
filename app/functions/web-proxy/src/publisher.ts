import { PubSub } from '@google-cloud/pubsub';
import { drawShardOf } from '@pixelwar/shared/grid';
import { MAX_DRAW_BATCH_BASE64_CHARS, MAX_DRAW_BATCH_EVENTS, type PixelDrawBatchEvent } from '@pixelwar/shared/events';
import type { WebDrawEvent } from './request';

export type PublishDraw = (event: WebDrawEvent, attributes: Record<string, string>) => Promise<unknown>;
/** What one batched stroke published, for the web.proxy.published log line. */
export interface BatchPublishResult {
  messageIds: string[];
  messages: number;
  shards: number;
}
/** Prototype: one publication for all the granted pixels of a request, grouped by shard. */
export type PublishDrawBatch = (events: readonly WebDrawEvent[], attributes: Record<string, string>) => Promise<BatchPublishResult>;

const batchOf = (events: readonly WebDrawEvent[]): PixelDrawBatchEvent => ({
  schema_version: 1, type: 'pixel-draw-batch', events,
});
/** Pub/Sub sends the JSON as base64; the shard parser caps that data field at 64 KiB. */
const base64Length = (batch: PixelDrawBatchEvent): number =>
  Math.ceil(Buffer.byteLength(JSON.stringify(batch), 'utf8') / 3) * 4;
/**
 * Chunk one shard's events on both limits: the parser's event count and its base64 data size.
 * The size check includes the envelope and UTF-8 bytes of the author name, not just the count.
 */
function chunkGroup(group: readonly WebDrawEvent[]): PixelDrawBatchEvent[] {
  const batches: PixelDrawBatchEvent[] = [];
  let current: WebDrawEvent[] = [];
  const tooLarge = (event: WebDrawEvent) => {
    if (base64Length(batchOf([event])) <= MAX_DRAW_BATCH_BASE64_CHARS) return false;
    throw new Error('Draw event too large for a batch');
  };
  for (const event of group) {
    if (current.length === 0) {
      tooLarge(event);
      current = [event];
      continue;
    }
    const candidate = [...current, event];
    if (candidate.length > MAX_DRAW_BATCH_EVENTS || base64Length(batchOf(candidate)) > MAX_DRAW_BATCH_BASE64_CHARS) {
      batches.push(batchOf(current));
      tooLarge(event);
      current = [event];
    } else current = candidate;
  }
  if (current.length) batches.push(batchOf(current));
  return batches;
}

/**
 * pixel-draw-web (ADR-0018): each message carries the attribute `shard`, the owner of its
 * pixel's region (drawShardOf over `shards`), on which the shard subscriptions filter. A
 * message without it would reach no shard.
 */
export function createDrawPublisher(projectId: string, topicName: string, shards: number, client?: PubSub): PublishDraw {
  // No network client before the first valid draw: preflights and refusals never initialize Pub/Sub.
  // ADR-0014: a stroke is up to 500 messages; client batching shares publish requests between
  // them, each message staying a distinct event, acknowledged and retried alone by the broker.
  let topic: ReturnType<PubSub['topic']> | undefined;
  return async (event, attributes) => {
    topic ??= (client ?? new PubSub({ projectId })).topic(topicName, {
      batching: { maxMessages: 100, maxMilliseconds: 10 },
      gaxOpts: { timeout: 5000, retry: null },
    });
    const [pixel] = event.payload.pixels;
    return topic.publishMessage({
      data: Buffer.from(JSON.stringify(event)),
      attributes: { ...attributes, shard: String(drawShardOf(pixel.x, pixel.y, shards)) },
    });
  };
}

/**
 * Prototype (ADR-0018 limit n°1): group the granted pixels of one web request by shard and
 * publish at most MAX_DRAW_BATCH_EVENTS events per message, also bounded by the parser's
 * MAX_DRAW_BATCH_BASE64_CHARS. The events keep their own event_id/correlation_id; the shard
 * applies them independently, as with single messages.
 * This only groups within one request: a later cross-request window would need a batch-level
 * correlation id and must not rely on the request's traceparent for every event.
 */
export function createBatchDrawPublisher(projectId: string, topicName: string, shards: number, client?: PubSub): PublishDrawBatch {
  let topic: ReturnType<PubSub['topic']> | undefined;
  return async (events, attributes) => {
    if (events.length === 0) return { messageIds: [], messages: 0, shards: 0 };
    topic ??= (client ?? new PubSub({ projectId })).topic(topicName, {
      batching: { maxMessages: 100, maxMilliseconds: 10 },
      gaxOpts: { timeout: 5000, retry: null },
    });
    const byShard = new Map<number, WebDrawEvent[]>();
    for (const event of events) {
      const [pixel] = event.payload.pixels;
      const shard = drawShardOf(pixel.x, pixel.y, shards);
      const group = byShard.get(shard);
      if (group) group.push(event); else byShard.set(shard, [event]);
    }
    const publications: Promise<unknown>[] = [];
    for (const [shard, group] of byShard) {
      for (const batch of chunkGroup(group)) {
        publications.push(topic.publishMessage({
          data: Buffer.from(JSON.stringify(batch)),
          attributes: { ...attributes, shard: String(shard) },
        }));
      }
    }
    // As in the single path, wait for every publication before answering: no work may remain
    // after the response, even when one message failed.
    const results = await Promise.allSettled(publications);
    if (results.some((result) => result.status === 'rejected')) throw new Error('Publication failed');
    return {
      messageIds: results.flatMap((result) => result.status === 'fulfilled' && result.value !== undefined ? [String(result.value)] : []),
      messages: publications.length,
      shards: byShard.size,
    };
  };
}
