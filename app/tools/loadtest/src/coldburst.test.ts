import { describe, expect, it, vi } from 'vitest';
import { REGION_SIDE, drawShardOf } from '@pixelwar/shared/grid';
import { parseShardPush } from '../../../functions/draw-shard/src/message';
import {
  BURST_CHUNK, COLD_IDLE_MINUTES, coldBurst, coldBurstStrokes, recentBatchFilter, shardRegions, validateColdBurstSettings,
  type ColdBurstSettings,
} from './coldburst';
import { LOAD_PROJECT, newTraceparent } from './publish';

const settings: ColdBurstSettings = { project: LOAD_PROJECT, shards: 8, pixels: 30, x: 5000, y: 3000 };
const now = Date.parse('2026-12-02T23:00:00.000Z');

describe('cold burst', () => {
  it('refuses any other project, and out-of-range settings', () => {
    expect(() => validateColdBurstSettings(settings)).not.toThrow();
    expect(() => validateColdBurstSettings({ ...settings, project: 'cloud-pixelwar-prod' })).toThrow('--project must be cloud-pixelwar-dev.');
    expect(() => validateColdBurstSettings({ ...settings, shards: 0 })).toThrow('--shards');
    expect(() => validateColdBurstSettings({ ...settings, pixels: 20_001 })).toThrow('--pixels');
    expect(() => validateColdBurstSettings({ ...settings, shards: 16, pixels: 20_000 })).toThrow('at most 200000');
    expect(() => validateColdBurstSettings({ ...settings, y: 0.5 })).toThrow('--x and --y');
  });

  it('finds one region per shard, on the row of the start, each owned by its shard', () => {
    const regions = shardRegions(settings);
    expect(regions).toHaveLength(8);
    regions.forEach((corner, shard) => {
      expect(drawShardOf(corner.x, corner.y, 8)).toBe(shard);
      expect(corner.y).toBe(2 * REGION_SIDE);
      expect(corner.x % REGION_SIDE).toBe(0);
      expect(corner.x).toBeGreaterThanOrEqual(4 * REGION_SIDE);
    });
    expect(new Set(regions.map((r) => r.x)).size).toBe(8);
  });

  it('builds strokes that stay in their region and that the shards accept', () => {
    const strokes = coldBurstStrokes({ ...settings, pixels: 20_000, shards: 2 }, now);
    strokes.forEach((stroke, shard) => {
      expect(stroke.events).toHaveLength(20_000);
      for (const event of [stroke.events[0], stroke.events.at(-1)!]) {
        const [pixel] = event.payload.pixels;
        expect(drawShardOf(pixel.x, pixel.y, 2)).toBe(shard);
        const push = {
          subscription: `projects/cloud-pixelwar-dev/subscriptions/draw-shard-${shard}`, message: {
            messageId: '1', data: Buffer.from(JSON.stringify(event)).toString('base64'),
            attributes: { correlation_id: event.correlation_id, traceparent: newTraceparent() },
          },
        };
        expect(() => parseShardPush(push, `projects/cloud-pixelwar-dev/subscriptions/draw-shard-${shard}`)).not.toThrow();
      }
    });
  });

  it('reads only the batches of the last minutes', () => {
    expect(recentBatchFilter(now)).toContain(`timestamp>="${new Date(now - COLD_IDLE_MINUTES * 60_000).toISOString()}"`);
    expect(recentBatchFilter(now)).toContain('jsonPayload.event_type="draw.shard.batch"');
  });

  it('publishes nothing while a shard is still warm', async () => {
    const publish = vi.fn();
    await expect(coldBurst(settings, { publish, active: async () => ['draw-shard-3'], now: () => now }))
      .rejects.toThrow('not cold, draw-shard-3 wrote in the last 15 minutes');
    expect(publish).not.toHaveBeenCalled();
  });

  it('bursts every shard from the first chunk on, and records each shard as an account', async () => {
    const order: number[] = [];
    const publish = vi.fn(async (event: { payload: { pixels: { x: number; y: number }[] } }) => {
      order.push(drawShardOf(event.payload.pixels[0].x, event.payload.pixels[0].y, 8));
    });
    const record = await coldBurst(settings, { publish: publish as never, active: async () => [], now: () => now });
    expect(publish).toHaveBeenCalledTimes(240);
    expect(order.slice(0, 8)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(record).toMatchObject({ strokes: 8, pixels_per_stroke: 30, started_at: '2026-12-02T23:00:00.000Z' });
    expect(record.results.every((r) => r.status === 202 && r.event_ids.length === 30)).toBe(true);
    expect(BURST_CHUNK).toBeGreaterThan(1000);
  });

  it('marks a shard whose publication failed, without the SDK error', async () => {
    const publish = vi.fn(async (event: { payload: { pixels: { x: number; y: number }[] } }) => {
      if (drawShardOf(event.payload.pixels[0].x, event.payload.pixels[0].y, 8) === 2) throw new Error('secret payload');
    });
    const record = await coldBurst(settings, { publish: publish as never, active: async () => [], now: () => now });
    expect(record.results[2]).toMatchObject({ status: 0, error: 'publish_failed', event_ids: [] });
    expect(JSON.stringify(record)).not.toContain('secret payload');
  });
});
