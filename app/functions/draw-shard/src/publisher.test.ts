import type { PubSub } from '@google-cloud/pubsub';
import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ publishMessage: vi.fn(), topic: vi.fn(), construct: vi.fn() }));
vi.mock('@google-cloud/pubsub', () => ({ PubSub: class {
  constructor(options: unknown) { mocks.construct(options); }
  topic(...args: unknown[]) { mocks.topic(...args); return { publishMessage: mocks.publishMessage }; }
} }));
import { resultEvent, shardResult } from '@pixelwar/shared/drawing';
import { discordDrawEvent } from '../../../testing/draw-worker-fixtures';
import { createResultPublisher } from './publisher';

beforeEach(() => { vi.clearAllMocks(); mocks.publishMessage.mockResolvedValue('confirmed'); });
const source = discordDrawEvent();
const command = { event_id: source.event_id, occurred_at: source.occurred_at, source: 'discord' as const, author: source.actor, pixels: source.payload.pixels };
const event = () => resultEvent(shardResult(command, { type: 'ignored', processed_at: '2026-12-02T10:00:00.000Z', canvas_version: 1 }), command, source.correlation_id);
const attributes = { correlation_id: source.correlation_id, traceparent: `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01` };

it('lazily caches publishers and bounds the RPC', async () => {
  const names = { 'pixel-processed': 'pixel-processed' };
  const publish = createResultPublisher('demo-pixelwar-test', names); names['pixel-processed'] = 'changed';
  expect(mocks.construct).not.toHaveBeenCalled();
  expect(await publish(event(), attributes)).toBe('confirmed'); await publish(event(), attributes);
  expect(mocks.construct).toHaveBeenCalledTimes(1); expect(mocks.topic).toHaveBeenCalledTimes(1);
  expect(mocks.topic).toHaveBeenCalledWith('pixel-processed', { batching: { maxMessages: 1 }, gaxOpts: { timeout: 5000, retry: null } });
  expect(mocks.publishMessage.mock.calls[0][0]).toEqual({ data: Buffer.from(JSON.stringify(event())), attributes });
});
it('supports a local emulator client and a rejection topic', async () => {
  const client = { topic: vi.fn(() => ({ publishMessage: mocks.publishMessage })) };
  const publish = createResultPublisher('demo-pixelwar-test', { 'pixel-rejected': 'pixel-rejected' }, client as unknown as PubSub);
  await publish({ ...event(), type: 'pixel-rejected' }, attributes);
  expect(client.topic).toHaveBeenCalledWith('pixel-rejected', expect.any(Object)); expect(mocks.construct).not.toHaveBeenCalled();
});
it.each([undefined, '', 'x', 'goog-reserved', 'with/slash'])('fails without acknowledging a missing/invalid topic %s', async (name) => {
  await expect(createResultPublisher('demo-pixelwar-test', { 'pixel-processed': name })(event(), attributes)).rejects.toThrow('Result topic unavailable');
  expect(mocks.construct).not.toHaveBeenCalled();
});
