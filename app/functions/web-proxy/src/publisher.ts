import { PubSub } from '@google-cloud/pubsub';
import { drawShardOf } from '@pixelwar/shared/grid';
import { MAX_DRAW_BATCH_EVENTS, type PixelDrawBatchEvent } from '@pixelwar/shared/events';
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
 * publish at most MAX_DRAW_BATCH_EVENTS events per message. The events keep their own
 * event_id/correlation_id; the shard applies them independently, as with single messages.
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
      for (let start = 0; start < group.length; start += MAX_DRAW_BATCH_EVENTS) {
        const batch: PixelDrawBatchEvent = {
          schema_version: 1, type: 'pixel-draw-batch', events: group.slice(start, start + MAX_DRAW_BATCH_EVENTS),
        };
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
