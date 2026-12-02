import { describe, expect, it } from 'vitest';
import type { Firestore } from '@google-cloud/firestore';
import { TILE_PIXELS } from '@pixelwar/shared/grid';
import { StoredDataError, createFirestoreRenderStore } from './render';

// Minimal in-memory double of the Firestore calls used by the store.
function fakeDb(documents: Record<string, Record<string, unknown> | undefined>) {
  const calls: { where: [string, string, unknown][]; select: string[]; queries: number } = { where: [], select: [], queries: 0 };
  const db = {
    doc: (path: string) => ({ get: async () => ({ data: () => documents[path] }) }),
    collection: (collection: string) => {
      const filters: [string, string, unknown][] = [];
      calls.queries += 1;
      const query = {
        where: (field: string, op: string, value: unknown) => { filters.push([field, op, value]); calls.where.push([field, op, value]); return query; },
        select: (...fields: string[]) => { calls.select = fields; return query; },
        async *stream() {
          const matches = (data: Record<string, unknown>) => filters.every(([field, op, value]) =>
            op === 'in' ? (value as unknown[]).includes(data[field]) : data[field] === value);
          for (const [path, data] of Object.entries(documents)) {
            if (!path.startsWith(`${collection}/`) || !data || !matches(data)) continue;
            yield { id: path.slice(collection.length + 1), data: () => data };
          }
        },
      };
      return query;
    },
  };
  return { db: db as unknown as Firestore, calls };
}
const colors = (value = 2) => { const bytes = Buffer.alloc(TILE_PIXELS); bytes[0] = value; return bytes; };
const config = { paused: false, canvas_version: 2, size: null, bounds: { min_x: 0, min_y: 0, max_x: 70, max_y: 3 }, default_limit_per_minute: 20 };
const collect = async <T>(items: AsyncIterable<T>) => { const out: T[] = []; for await (const item of items) out.push(item); return out; };

describe('Firestore render store', () => {
  it('reads size and bounds of config/global under an optional root', async () => {
    const { db } = fakeDb({ 'tests/x/config/global': { ...config, size: { width: 20_000, height: 30_000 } } });
    await expect(createFirestoreRenderStore(db, { root: 'tests/x' }).config()).resolves.toEqual({
      canvas_version: 2, size: { width: 20_000, height: 30_000 }, bounds: config.bounds,
    });
  });

  it('accepts an infinite grid with nothing painted', async () => {
    const { db } = fakeDb({ 'config/global': { ...config, bounds: null } });
    await expect(createFirestoreRenderStore(db).config()).resolves.toEqual({ canvas_version: 2, size: null, bounds: null });
  });

  it.each([
    ['missing', undefined],
    ['without a valid version', { ...config, canvas_version: 0 }],
    ['with an invalid size', { ...config, size: { width: 5, height: 5 } }],
    ['with invalid bounds', { ...config, bounds: { min_x: 0, min_y: 0, max_x: 1.5, max_y: 0 } }],
  ])('refuses a %s configuration', async (_case, value) => {
    await expect(createFirestoreRenderStore(fakeDb({ 'config/global': value }).db).config()).rejects.toThrow(StoredDataError);
  });

  it('streams only the tiles of the requested version and regions, with their colours copied', async () => {
    const stored = colors(5);
    const { db, calls } = fakeDb({
      'tile_colors/v2_0_0': { canvas_version: 2, tx: 0, ty: 0, region: '0_0', colors: stored },
      'tile_colors/v1_0_0': { canvas_version: 1, tx: 0, ty: 0, region: '0_0', colors: colors() },
      'tile_colors/v2_16_0': { canvas_version: 2, tx: 16, ty: 0, region: '1_0', colors: colors() },
    });
    const tiles = await collect(createFirestoreRenderStore(db).tiles(2, { min_cx: 0, min_cy: 0, max_cx: 1, max_cy: 0 }));
    expect(calls.where).toEqual([['canvas_version', '==', 2], ['region', 'in', ['0_0']]]);
    expect(calls.select).toEqual(['tx', 'ty', 'colors']);
    expect(tiles).toHaveLength(1);
    expect(tiles[0]).toMatchObject({ tx: 0, ty: 0 });
    expect(tiles[0].colors[0]).toBe(5);
    expect(tiles[0].colors.buffer).not.toBe(stored.buffer);
  });

  it.each([
    ['a mismatched document id', 'tile_colors/v2_9_9', { canvas_version: 2, tx: 0, ty: 0, colors: colors() }],
    ['non-integer coordinates', 'tile_colors/v2_0_0', { canvas_version: 2, tx: '0', ty: 0, colors: colors() }],
    ['truncated colours', 'tile_colors/v2_0_0', { canvas_version: 2, tx: 0, ty: 0, colors: Buffer.alloc(10) }],
  ])('refuses %s', async (_case, path, data) => {
    const range = { min_cx: 0, min_cy: 0, max_cx: 0, max_cy: 0 };
    await expect(collect(createFirestoreRenderStore(fakeDb({ [path]: { ...data, region: '0_0' } }).db).tiles(2, range))).rejects.toThrow(StoredDataError);
  });

  it('queries the regions of a large range by groups of 30, never the whole canvas', async () => {
    const { db, calls } = fakeDb({});
    // 8 × 8 regions of 16 × 16 tiles.
    await collect(createFirestoreRenderStore(db).tiles(2, { min_cx: -64, min_cy: 0, max_cx: 63, max_cy: 127 }));
    const regions = calls.where.filter(([field]) => field === 'region').map(([, , value]) => value as string[]);
    expect(regions.map((group) => group.length)).toEqual([30, 30, 4]);
    expect(regions.flat()).toContain('-4_7');
    expect(regions.flat()).toContain('3_0');
  });
});
