import { describe, expect, it, vi } from 'vitest';
import { resultEventId } from '@pixelwar/shared/drawing/result';
import { drawShardOf } from '@pixelwar/shared/grid';
import { discordDrawEvent } from '../../../testing/draw-fixtures';
import { shardCount } from '@pixelwar/shared/grid';
import { shardedDraw, type DiscordDraw } from './draw';

const event = discordDrawEvent() as DiscordDraw;
const now = Date.parse('2026-12-02T10:00:00.000Z');
const answer = (changes: Record<string, unknown> = {}) => ({
  granted: 1, refused: 0, retry_after_seconds: null, limit_per_minute: 20, remaining_pixels: 19, reset_at: '2026-12-02T10:01:00.000Z',
  canvas_version: 3, ...changes,
});

describe('shardCount (shared, DRAW_SHARDS)', () => {
  it.each([['4', 4], ['64', 64], ['1', 1]])('reads %s', (value, count) => { expect(shardCount(value)).toBe(count); });
  it.each([undefined, '', '0', '65', '04', 'x', '1.5'])('refuses %s', (value) => { expect(shardCount(value)).toBeUndefined(); });
});

describe('shardedDraw', () => {
  it('reserves one pixel under the command id, then routes it to its shard', async () => {
    const reserve = vi.fn(async () => answer());
    const [pixel] = event.payload.pixels;
    expect(await shardedDraw(event, { shards: 4, reserve })).toEqual({ type: 'publish', shard: String(drawShardOf(pixel.x, pixel.y, 4)) });
    expect(reserve).toHaveBeenCalledWith({ reservation_id: event.event_id, uid: event.actor.uid, pixel_count: 1 });
  });
  it.each([['insufficient_quota', 'rate_limit'], ['drawing_disabled', 'rate_limit'], ['paused', 'paused']])(
    'answers a refusal (%s) with a pixel-rejected result (%s)', async (reason, expected) => {
      const reserve = vi.fn(async () => answer({ granted: 0, refused: 1, reason }));
      const draw = await shardedDraw(event, { shards: 4, reserve, now: () => now });
      if (draw.type !== 'rejected') throw new Error('expected a refusal');
      expect(draw.result).toEqual({
        schema_version: 1, result_id: `draw-result:${event.event_id}`, event_id: event.event_id, occurred_at: event.occurred_at,
        processed_at: new Date(now).toISOString(), source: 'discord', uid: event.actor.uid, canvas_version: 3, type: 'pixel-rejected',
        requested_pixels: 1, applied_pixels: 0, ignored_pixels: 0, regions: [], reason: expected,
      });
      expect(draw.event).toMatchObject({
        type: 'pixel-rejected', event_id: resultEventId(event.event_id), occurred_at: new Date(now).toISOString(),
        correlation_id: event.correlation_id, payload: { discord: event.payload.discord },
      });
    });
  it('fails (503) without a reserver, or with an answer from an older reserver', async () => {
    await expect(shardedDraw(event, { shards: 4 })).rejects.toThrow('Quota reservation unavailable');
    const old = vi.fn(async () => answer({ granted: 0, refused: 1, reason: 'paused', canvas_version: undefined }));
    await expect(shardedDraw(event, { shards: 4, reserve: old })).rejects.toThrow('canvas version');
  });
});
