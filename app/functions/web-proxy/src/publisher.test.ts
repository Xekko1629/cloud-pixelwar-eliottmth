import { describe, expect, it, vi } from 'vitest';
import type { PubSub } from '@google-cloud/pubsub';
const mocks = vi.hoisted(() => ({ publishMessage: vi.fn(), topic: vi.fn(), construct: vi.fn() }));
vi.mock('@google-cloud/pubsub', () => ({ PubSub: class {
  constructor(options: unknown) { mocks.construct(options); }
  topic(...args: unknown[]) { mocks.topic(...args); return { publishMessage: mocks.publishMessage }; }
} }));
import { drawShardOf } from '@pixelwar/shared/grid';
import { MAX_DRAW_BATCH_BASE64_CHARS, MAX_DRAW_BATCH_EVENTS } from '@pixelwar/shared/events';
import { parseShardPush } from '../../draw-shard/src/message';
import { createBatchDrawPublisher, createDrawPublisher } from './publisher';
import { batchPublisherFromEnv, publisherFromEnv } from './index';
import { webDrawEvents } from './request';

const [event] = webDrawEvents([{ x: 1, y: 2, color: 3 }], { uid: '423456789012345678', name: 'Synthetic user' }, 0).events;
const attributes = { correlation_id: event.correlation_id, traceparent: `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01` };

describe('pixel-draw-web publisher', () => {
  it('creates the client lazily once and bounds RPC retries without dropping the promise', async () => {
    const publish = createDrawPublisher('demo-pixelwar-test', 'pixel-draw-web', 4);
    expect(mocks.construct).not.toHaveBeenCalled();
    mocks.publishMessage.mockResolvedValue('confirmed');
    expect(await publish(event, attributes)).toBe('confirmed');
    await publish(event, attributes);
    expect(mocks.construct).toHaveBeenCalledTimes(1);
    expect(mocks.construct).toHaveBeenCalledWith({ projectId: 'demo-pixelwar-test' });
    expect(mocks.topic).toHaveBeenCalledWith('pixel-draw-web', { batching: { maxMessages: 100, maxMilliseconds: 10 }, gaxOpts: { timeout: 5000, retry: null } });
    mocks.publishMessage.mockRejectedValue(new Error('unavailable'));
    await expect(publish(event, attributes)).rejects.toThrow('unavailable');
  });

  it('publishes the event as JSON with the propagation attributes and the shard of its region', async () => {
    const publishMessage = vi.fn().mockResolvedValue('1');
    const topic = vi.fn().mockReturnValue({ publishMessage });
    await createDrawPublisher('demo-pixelwar-test', 'pixel-draw-web', 4, { topic } as unknown as PubSub)(event, attributes);
    const [message] = publishMessage.mock.calls[0];
    expect(JSON.parse(message.data.toString('utf8'))).toEqual(event);
    expect(message.attributes).toEqual({ ...attributes, shard: String(drawShardOf(1, 2, 4)) });
    expect(topic).toHaveBeenCalledWith('pixel-draw-web', expect.anything());
  });

  it('needs the project, the topic and a valid shard count (ADR-0018)', () => {
    const env = { GOOGLE_CLOUD_PROJECT: 'demo-pixelwar-test', PIXEL_DRAW_TOPIC: 'pixel-draw-web', DRAW_SHARDS: '16' };
    expect(publisherFromEnv(env)).toBeTypeOf('function');
    expect(batchPublisherFromEnv(env)).toBeTypeOf('function');
    for (const missing of ['GOOGLE_CLOUD_PROJECT', 'PIXEL_DRAW_TOPIC', 'DRAW_SHARDS']) {
      expect(publisherFromEnv({ ...env, [missing]: undefined })).toBeUndefined();
      expect(batchPublisherFromEnv({ ...env, [missing]: undefined })).toBeUndefined();
    }
    expect(publisherFromEnv({ ...env, DRAW_SHARDS: '0' })).toBeUndefined();
    expect(batchPublisherFromEnv({ ...env, DRAW_SHARDS: '0' })).toBeUndefined();
  });

  it('groups a request by shard and chunks a group to the prototype batch size', async () => {
    const publishMessage = vi.fn().mockResolvedValue('1');
    const topic = vi.fn().mockReturnValue({ publishMessage });
    const pixels = [{ x: 0, y: 0, color: 1 }, { x: 1e9, y: 1e9, color: 2 }, { x: 5000, y: 5000, color: 3 }];
    const { events } = webDrawEvents(pixels, { uid: '423456789012345678', name: 'Synthetic user' }, 0);
    const attributes = { correlation_id: events[0]!.correlation_id, traceparent: `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01` };
    const first = await createBatchDrawPublisher('demo-pixelwar-test', 'pixel-draw-web', 4, { topic } as unknown as PubSub)(events, attributes);
    expect(first).toEqual({ messageIds: expect.any(Array), messages: new Set(pixels.map((pixel) => drawShardOf(pixel.x, pixel.y, 4))).size, shards: new Set(pixels.map((pixel) => drawShardOf(pixel.x, pixel.y, 4))).size });
    expect(topic).toHaveBeenCalledWith('pixel-draw-web', { batching: { maxMessages: 100, maxMilliseconds: 10 }, gaxOpts: { timeout: 5000, retry: null } });
    const messages = publishMessage.mock.calls.map(([message]) => ({ ...message, body: JSON.parse(message.data.toString('utf8')) }));
    expect(messages).toHaveLength(new Set(pixels.map((pixel) => drawShardOf(pixel.x, pixel.y, 4))).size);
    for (const message of messages) {
      expect(message.attributes).toMatchObject({ ...attributes, shard: expect.any(String) });
      expect(message.body).toMatchObject({ schema_version: 1, type: 'pixel-draw-batch' });
      for (const event of message.body.events) expect(String(drawShardOf(event.payload.pixels[0].x, event.payload.pixels[0].y, 4))).toBe(message.attributes.shard);
    }

    publishMessage.mockClear();
    const many = webDrawEvents(Array.from({ length: MAX_DRAW_BATCH_EVENTS + 1 }, () => ({ x: 0, y: 0, color: 1 })),
      { uid: '423456789012345678', name: 'Synthetic user' }, 0);
    const second = await createBatchDrawPublisher('demo-pixelwar-test', 'pixel-draw-web', 1, { topic } as unknown as PubSub)(many.events,
      { correlation_id: many.correlation_id, traceparent: attributes.traceparent });
    expect(second).toEqual({ messageIds: ['1', '1'], messages: 2, shards: 1 });
    expect(publishMessage).toHaveBeenCalledTimes(2);
    expect(publishMessage.mock.calls.map(([message]) => JSON.parse(message.data.toString('utf8')).events.length)).toEqual([MAX_DRAW_BATCH_EVENTS, 1]);
  });

  it('keeps every batch under the draw-shard base64 limit at the event count cap', async () => {
    const publishMessage = vi.fn().mockResolvedValue('1');
    const topic = vi.fn().mockReturnValue({ publishMessage });
    // Worst realistic event: 32 four-byte code points in the author name, coordinates at the
    // limit, maximum color index. 100 of them are close to the 64 KiB parser limit.
    const pixels = Array.from({ length: MAX_DRAW_BATCH_EVENTS }, (_, x) => ({ x: x - 50, y: 1_000_000_000, color: 16 }));
    const stroke = webDrawEvents(pixels, { uid: '423456789012345678', name: '😀'.repeat(32) }, 0);
    const result = await createBatchDrawPublisher('demo-pixelwar-test', 'pixel-draw-web', 1, { topic } as unknown as PubSub)(
      stroke.events, { correlation_id: stroke.correlation_id, traceparent: `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01` },
    );
    expect(result.messages).toBeGreaterThanOrEqual(1);
    for (const [message] of publishMessage.mock.calls) {
      const data = message.data.toString('base64');
      expect(data.length).toBeLessThanOrEqual(MAX_DRAW_BATCH_BASE64_CHARS);
      const body = JSON.parse(message.data.toString('utf8'));
      expect(body.events.length).toBeLessThanOrEqual(MAX_DRAW_BATCH_EVENTS);
      expect(() => parseShardPush({
        subscription: 'projects/demo-pixelwar-test/subscriptions/draw-shard',
        message: { messageId: '1', data, attributes: message.attributes },
      }, 'projects/demo-pixelwar-test/subscriptions/draw-shard')).not.toThrow();
    }
  });

  it('splits on serialized size even when the event count is small', async () => {
    const publishMessage = vi.fn().mockResolvedValue('1');
    const topic = vi.fn().mockReturnValue({ publishMessage });
    const stroke = webDrawEvents([{ x: 0, y: 0, color: 1 }, { x: 1, y: 0, color: 1 }, { x: 2, y: 0, color: 1 }],
      { uid: '423456789012345678', name: 'Synthetic user' }, 0);
    // A name longer than production's 32 code points: the guard must not rely on that cap.
    const large = stroke.events.map((event) => ({ ...event, actor: { ...event.actor, name: 'x'.repeat(25_000) } }));
    const result = await createBatchDrawPublisher('demo-pixelwar-test', 'pixel-draw-web', 1, { topic } as unknown as PubSub)(
      large, { correlation_id: stroke.correlation_id, traceparent: `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01` },
    );
    expect(result).toEqual({ messageIds: ['1', '1', '1'], messages: 3, shards: 1 });
    for (const [message] of publishMessage.mock.calls) {
      expect(message.data.toString('base64').length).toBeLessThanOrEqual(MAX_DRAW_BATCH_BASE64_CHARS);
      expect(JSON.parse(message.data.toString('utf8')).events).toHaveLength(1);
    }
  });

  it('waits for every batch publication before rejecting', async () => {
    let release!: (value: string) => void;
    const pending = new Promise<string>((resolve) => { release = resolve; });
    const publishMessage = vi.fn()
      .mockRejectedValueOnce(new Error('synthetic failure'))
      .mockReturnValueOnce(pending);
    const topic = vi.fn().mockReturnValue({ publishMessage });
    const { events } = webDrawEvents([{ x: 0, y: 0, color: 1 }, { x: 0, y: 1024, color: 1 }, { x: 0, y: 2048, color: 1 }],
      { uid: '423456789012345678', name: 'Synthetic user' }, 0);
    const publication = createBatchDrawPublisher('demo-pixelwar-test', 'pixel-draw-web', 3, { topic } as unknown as PubSub)(
      events, { correlation_id: events[0]!.correlation_id, traceparent: `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01` },
    );
    let settled = false;
    void publication.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release('ok');
    await expect(publication).rejects.toThrow('Publication failed');
    expect(publishMessage).toHaveBeenCalledTimes(3);
  });
});
