import type { PubSub } from '@google-cloud/pubsub';
import { describe, expect, it, vi } from 'vitest';
import { drawShardOf, tileId } from '@pixelwar/shared/grid';
import { webDrawEvents } from '../../../functions/web-proxy/src/request';
import { parseDrawPush } from '../../../functions/draw-worker/src/message';
import {
  LOAD_PROJECT, accountStrokes, createLoadPublisher, interleave, loadUid, newTraceparent, publishAccounts,
  validatePublishSettings, type PublishSettings,
} from './publish';

const settings: PublishSettings = { project: LOAD_PROJECT, accounts: 4, pixels: 30, rate: 20, x: 1000, y: 2000, spread: 64 };
const subscription = 'projects/cloud-pixelwar-dev/subscriptions/draw-worker';

describe('multi-account load', () => {
  it('refuses any other project, and out-of-range settings', () => {
    expect(() => validatePublishSettings(settings)).not.toThrow();
    for (const project of ['cloud-pixelwar-prd', 'demo-pixelwar-test', '']) {
      expect(() => validatePublishSettings({ ...settings, project })).toThrow('--project must be cloud-pixelwar-dev.');
      expect(() => createLoadPublisher(project, {} as PubSub)).toThrow('--project');
    }
    expect(() => validatePublishSettings({ ...settings, accounts: 100_001, pixels: 1 })).toThrow('--accounts must be');
    expect(() => validatePublishSettings({ ...settings, accounts: 100_000, pixels: 2 })).not.toThrow();
    expect(() => validatePublishSettings({ ...settings, accounts: 100_000, pixels: 3 })).toThrow('at most 200000');
    expect(() => validatePublishSettings({ ...settings, pixels: 0 })).toThrow('--pixels');
    expect(() => validatePublishSettings({ ...settings, rate: 2001 })).toThrow('--rate');
    expect(() => validatePublishSettings({ ...settings, spread: 19 })).toThrow('--spread');
    expect(() => validatePublishSettings({ ...settings, x: 1.5 })).toThrow('--x');
  });

  it('builds events that the draw-worker accepts, one synthetic account each', () => {
    const strokes = accountStrokes(settings, Date.parse('2026-11-29T10:00:00.000Z'));
    expect(strokes.map((s) => s.events[0].actor)).toEqual([1, 2, 3, 4].map((n) => ({ uid: `90000000000000000${n}`, name: `load-00000${n}` })));
    for (const stroke of strokes) {
      expect(stroke.events).toHaveLength(30);
      for (const event of stroke.events) {
        const push = {
          subscription, message: {
            messageId: '1', data: Buffer.from(JSON.stringify(event)).toString('base64'),
            attributes: { correlation_id: event.correlation_id, traceparent: newTraceparent() },
          },
        };
        // The worker's own parser: the load uses the same contract as the web-proxy.
        expect(parseDrawPush(push, subscription).command).toMatchObject({ source: 'web', author: stroke.events[0].actor });
      }
    }
  });

  it('gives each account its own tile with a spread of 64, and unique coordinates', () => {
    const strokes = accountStrokes({ ...settings, accounts: 9, pixels: 100 }, 0);
    const tiles = strokes.map((s) => new Set(s.events.map((e) => tileId(1, Math.floor(e.payload.pixels[0].x / 64), Math.floor(e.payload.pixels[0].y / 64)))));
    expect(tiles.every((set) => set.size === 1)).toBe(true);
    expect(new Set(tiles.map((set) => [...set][0])).size).toBe(9);
    const all = strokes.flatMap((s) => s.events.map((e) => `${e.payload.pixels[0].x},${e.payload.pixels[0].y}`));
    expect(new Set(all).size).toBe(all.length);
    expect(loadUid(199)).toBe('900000000000000200');
    expect(loadUid(99_999)).toBe('900000000000100000');
  });

  it('interleaves the accounts', () => {
    expect(interleave([[1, 2, 3], [4], [5, 6]])).toEqual([1, 4, 5, 2, 6, 3]);
  });

  it('publishes at the requested rate and records, per account, its events and its first send', async () => {
    let clock = Date.parse('2026-11-29T10:00:00.000Z');
    const sleep = vi.fn(async (ms: number) => { clock += ms; });
    const publish = vi.fn(async (_event: unknown, attributes: Record<string, string>) => {
      expect(Object.keys(attributes).sort()).toEqual(['correlation_id', 'traceparent']);
    });
    const record = await publishAccounts({ ...settings, accounts: 2, pixels: 3, rate: 20 }, { publish, now: () => clock, sleep });
    expect(publish).toHaveBeenCalledTimes(6);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([100, 100]); // 2 pixels per 100 ms slice.
    expect(record.results.map((r) => [r.status, r.event_ids.length, r.sent_at])).toEqual([
      [202, 3, '2026-11-29T10:00:00.000Z'], [202, 3, '2026-11-29T10:00:00.000Z'],
    ]);
    expect(record).toMatchObject({ schema_version: 1, strokes: 2, pixels_per_stroke: 3 });
  });

  it('marks an account whose publish failed, without keeping the error', async () => {
    const publish = vi.fn(async (event: { actor: { uid: string } }) => {
      if (event.actor.uid === loadUid(1)) throw new Error('secret-looking SDK detail');
    });
    const record = await publishAccounts({ ...settings, accounts: 2, pixels: 2, rate: 2000 }, { publish, sleep: async () => {} });
    expect(record.results.map((r) => [r.status, r.error, r.event_ids.length])).toEqual([[202, undefined, 2], [0, 'publish_failed', 0]]);
    expect(JSON.stringify(record)).not.toContain('secret-looking');
  });

  it('publishes on pixel-draw of the dev project only', async () => {
    const publishMessage = vi.fn(async () => 'id');
    const topic = vi.fn(() => ({ publishMessage }));
    const publish = createLoadPublisher(LOAD_PROJECT, { topic } as unknown as PubSub);
    const [event] = accountStrokes(settings, 0)[0].events;
    await publish(event, { correlation_id: event.correlation_id, traceparent: 'tp' });
    expect(topic).toHaveBeenCalledWith('pixel-draw', expect.anything());
    createLoadPublisher(LOAD_PROJECT, { topic } as unknown as PubSub, 'pixel-draw-web');
    expect(topic).toHaveBeenLastCalledWith('pixel-draw-web', expect.anything());
    expect(() => createLoadPublisher(LOAD_PROJECT, { topic } as unknown as PubSub, 'pixel-processed' as never)).toThrow('--topic');
    // pixel-draw-web: the shard of the pixel region, as the web-proxy computes it.
    const sharded = createLoadPublisher(LOAD_PROJECT, { topic } as unknown as PubSub, 'pixel-draw-web', 4);
    const far = webDrawEvents([{ x: 5000, y: 7000, color: 2 }], { uid: '900000000000000001', name: 'load' }, 0).events[0];
    await sharded(far, { correlation_id: far.correlation_id, traceparent: 't' });
    const calls = publishMessage.mock.calls as unknown as [{ attributes: Record<string, string> }][];
    expect(calls.at(-1)![0].attributes).toEqual({ correlation_id: far.correlation_id, traceparent: 't', shard: String(drawShardOf(5000, 7000, 4)) });
    expect(publishMessage).toHaveBeenCalledWith({ data: Buffer.from(JSON.stringify(event)), attributes: { correlation_id: event.correlation_id, traceparent: 'tp' } });
  });
});
