import { PubSub } from '@google-cloud/pubsub';
import { MAX_DRAW_SHARDS, drawShardOf } from '@pixelwar/shared/grid';
import type { WebDrawEvent } from './request';

export type PublishDraw = (event: WebDrawEvent, attributes: Record<string, string>) => Promise<unknown>;

/** DRAW_SHARDS of the environment: the shard count of the draw-shards experiment, or none. */
export function shardCount(value: string | undefined): number | undefined {
  if (value === undefined || !/^[1-9][0-9]?$/.test(value) || Number(value) > MAX_DRAW_SHARDS) return undefined;
  return Number(value);
}

/**
 * shards (draw-shards experiment, pixel-draw-web): each message carries the attribute
 * `shard`, the owner of its pixel's region (drawShardOf), on which the shard subscriptions
 * filter. A message without it would reach no shard.
 */
export function createDrawPublisher(projectId: string, topicName: string, client?: PubSub, shards?: number): PublishDraw {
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
      attributes: shards ? { ...attributes, shard: String(drawShardOf(pixel.x, pixel.y, shards)) } : attributes,
    });
  };
}
