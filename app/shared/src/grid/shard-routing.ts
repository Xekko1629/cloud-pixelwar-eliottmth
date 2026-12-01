import { locatePixel, regionId } from './coordinates';

export const MAX_DRAW_SHARDS = 64;

/**
 * Stable shard of a pixel: FNV-1a (32 bits) of its region id, modulo the shard count. The
 * web-proxy and the shard compute it the same way; a region always belongs to one shard.
 */
export function drawShardOf(x: number, y: number, count: number): number {
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_DRAW_SHARDS) throw new RangeError('shard count must be between 1 and 64');
  const { rx, ry } = locatePixel(x, y);
  let hash = 0x811c9dc5;
  for (const char of regionId(rx, ry)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % count;
}
