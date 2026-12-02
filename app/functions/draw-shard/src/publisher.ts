import { PubSub } from '@google-cloud/pubsub';
import type { DrawResultEvent } from '@pixelwar/shared/events';

export type PublishResult = (event: DrawResultEvent, attributes: { correlation_id: string; traceparent: string }) => Promise<unknown>;
export type ResultTopics = Partial<Record<DrawResultEvent['type'], string>>;

/**
 * Result of a Discord pixel, on pixel-processed or pixel-rejected (ADR-0018): the topics the
 * discord-notifier reads, as the draw-worker publishes them. A missing topic fails (503) so
 * that Pub/Sub keeps the pixel; a web pixel has no result.
 */
export function createResultPublisher(projectId: string, names: ResultTopics, client?: PubSub): PublishResult {
  const configured = { ...names };
  const topics = new Map<DrawResultEvent['type'], ReturnType<PubSub['topic']>>();
  let pubsub = client;
  return async (event, attributes) => {
    const name = configured[event.type];
    if (!name || !/^[a-zA-Z][a-zA-Z0-9._~+%-]{2,254}$/.test(name) || /^goog/i.test(name)) throw new Error('Result topic unavailable');
    let topic = topics.get(event.type);
    if (!topic) {
      pubsub ??= new PubSub({ projectId });
      topic = pubsub.topic(name, { batching: { maxMessages: 1 }, gaxOpts: { timeout: 5000, retry: null } });
      topics.set(event.type, topic);
    }
    return topic.publishMessage({ data: Buffer.from(JSON.stringify(event)), attributes });
  };
}
