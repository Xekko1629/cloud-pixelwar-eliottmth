import { describe, expect, it } from 'vitest';
import { TILE_SIDE } from '@pixelwar/shared/grid';
import { GET_RENDER_OPTIONS, SNAPSHOT_RENDER_OPTIONS, decodeIndexedPng, encodeIndexedPng } from '@pixelwar/shared/render';
import {
  StoredDataError, createGcsOverviewImages, renderCanvas, type OverviewImages, type RenderConfig, type RenderStore, type StoredTile,
} from './render';

function tile(tx: number, ty: number, painted: [number, number, number][]): StoredTile {
  const colors = new Uint8Array(TILE_SIDE * TILE_SIDE);
  for (const [x, y, color] of painted) colors[y * TILE_SIDE + x] = color;
  return { tx, ty, colors };
}
function store(config: RenderConfig, tiles: StoredTile[]): RenderStore & { reads: number[] } {
  const reads: number[] = [];
  return {
    reads,
    async config() { return config; },
    async *tiles(version) { reads.push(version); for (const item of tiles) yield item; },
  };
}
const config = (overrides: Partial<RenderConfig> = {}): RenderConfig =>
  ({ canvas_version: 2, size: null, bounds: { min_x: 0, min_y: 0, max_x: 70, max_y: 3 }, ...overrides });

describe('renderCanvas (/get, DATA-05b)', () => {
  it('renders the painted area of the current canvas version as a PNG', async () => {
    const source = store(config(), [tile(0, 0, [[0, 0, 3]]), tile(1, 0, [[6, 3, 5]])]);
    const result = await renderCanvas(source);
    expect(source.reads).toEqual([2]);
    expect(result.kind).toBe('image');
    if (result.kind !== 'image') return;
    expect(result.canvas_version).toBe(2);
    expect(result.image).toMatchObject({ width: 71, height: 4, scale: 1, area: { min_x: 0, min_y: 0, max_x: 70, max_y: 3 } });
    expect(Array.from(result.image.png.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it('answers empty when nothing is painted, without reading tiles', async () => {
    const source = store(config({ bounds: null }), []);
    expect(await renderCanvas(source)).toEqual({ kind: 'empty' });
    expect(source.reads).toEqual([]);
  });

  it('answers empty when the painted area lies outside a reduced grid', async () => {
    const source = store(config({ size: { width: 10_000, height: 10_000 }, bounds: { min_x: 20_000, min_y: 0, max_x: 20_001, max_y: 0 } }), []);
    expect(await renderCanvas(source)).toEqual({ kind: 'empty' });
  });

  it('refuses an area beyond the read budget before reading any tile', async () => {
    const source = store(config({ bounds: { min_x: -1_000_000_000, min_y: 0, max_x: 1_000_000_000, max_y: 0 } }), []);
    const result = await renderCanvas(source, { ...GET_RENDER_OPTIONS, maxCells: 4 });
    expect(result.kind).toBe('too_large');
    expect(source.reads).toEqual([]);
  });

  it('stops reading once the stored tiles exceed the budget (pixels left outside a reduced grid)', async () => {
    // The grid is cut to 10 000 px (157 tiles of 64 px at scale 8); 200 painted tiles lie beyond it.
    const outside = Array.from({ length: 200 }, (_, i) => tile(1000 + i, 0, [[0, 0, 1]]));
    const source = store(config({ size: { width: 10_000, height: 10_000 }, bounds: { min_x: 0, min_y: 0, max_x: 100_000, max_y: 0 } }),
      [tile(0, 0, [[0, 0, 3]]), ...outside]);
    expect((await renderCanvas(source, { ...GET_RENDER_OPTIONS, maxCells: 201 })).kind).toBe('image');
    expect(await renderCanvas(source, { ...GET_RENDER_OPTIONS, maxCells: 160 })).toEqual({ kind: 'too_large', cells: 161 });
  });
});

// Far-view pyramid (DATA-05c): 256 × 256 images named v<version>/<level>/<cx>_<cy>.png.
function pyramid(images: Record<string, Uint8Array | null>): OverviewImages & { reads: string[]; lists: string[] } {
  const reads: string[] = []; const lists: string[] = [];
  return {
    reads, lists,
    async list(prefix) { lists.push(prefix); return Object.keys(images).filter((name) => name.startsWith(prefix)); },
    async read(name) { reads.push(name); return images[name] ?? null; },
  };
}
const overviewPng = (color: number) => {
  const indices = new Uint8Array(256 * 256); indices[0] = color;
  return encodeIndexedPng({ width: 256, height: 256, indices });
};

describe('renderCanvas with the far-view pyramid (subject §3.2: /get and /snapshot on an infinite grid)', () => {
  // The painted area of dev on 02/12/2026: 172 672 × 58 258 px, far beyond 65 536 tiles.
  const devBounds = { min_x: -26_220, min_y: -6_858, max_x: 146_451, max_y: 51_399 };

  it('renders a huge painted area from level 3, reading only its existing images and no tile', async () => {
    const tiles = store(config({ bounds: devBounds }), []);
    const images = pyramid({
      'v2/3/0_0.png': overviewPng(5), 'v2/3/8_3.png': overviewPng(6),
      'v2/3/100_0.png': overviewPng(7), // outside the area: never read
      'v1/3/0_0.png': overviewPng(9), 'v2/3/state.json': new Uint8Array(1),
    });
    const result = await renderCanvas(tiles, SNAPSHOT_RENDER_OPTIONS, images);
    expect(result.kind).toBe('image');
    if (result.kind !== 'image') return;
    expect(result.image.scale).toBe(64);
    expect(result.image.width).toBe(Math.ceil(172_672 / 64));
    expect(tiles.reads).toEqual([]);
    expect(images.lists).toEqual(['v2/3/']);
    expect(images.reads.sort()).toEqual(['v2/3/0_0.png', 'v2/3/8_3.png']);
    const decoded = decodeIndexedPng(result.image.png, 4096);
    // Grid (0, 0) is image ((0 + 26 220) / 64, (0 + 6 858) / 64).
    expect(decoded.indices[Math.floor(6_858 / 64) * decoded.width + Math.floor(26_220 / 64)]).toBe(5);
  });

  it('keeps the exact tiles for a small area, and the pyramid level of its scale otherwise', async () => {
    const small = store(config(), [tile(0, 0, [[0, 0, 3]])]);
    const images = pyramid({});
    expect((await renderCanvas(small, GET_RENDER_OPTIONS, images)).kind).toBe('image');
    expect(small.reads).toEqual([2]);
    expect(images.lists).toEqual([]);

    const medium = store(config({ bounds: { min_x: 0, min_y: 0, max_x: 9_999, max_y: 9_999 } }), []);
    await renderCanvas(medium, GET_RENDER_OPTIONS, images); // scale 8: level 1 (scale 4)
    expect(images.lists).toEqual(['v2/1/']);
  });

  it('skips an image removed since the listing and refuses a corrupt one', async () => {
    const bounds = { min_x: 0, min_y: 0, max_x: 300_000, max_y: 10 };
    expect((await renderCanvas(store(config({ bounds }), []), SNAPSHOT_RENDER_OPTIONS, pyramid({ 'v2/3/0_0.png': null }))).kind).toBe('image');
    await expect(renderCanvas(store(config({ bounds }), []), SNAPSHOT_RENDER_OPTIONS, pyramid({ 'v2/3/0_0.png': new Uint8Array(8) })))
      .rejects.toThrow(StoredDataError);
  });

  it('still answers too_large when the area holds more images than the budget', async () => {
    const images = pyramid(Object.fromEntries(Array.from({ length: 5 }, (_, cx) => [`v2/3/${cx}_0.png`, overviewPng(1)])));
    const result = await renderCanvas(store(config({ bounds: { min_x: 0, min_y: 0, max_x: 300_000, max_y: 0 } }), []),
      { ...SNAPSHOT_RENDER_OPTIONS, maxCells: 4 }, images);
    expect(result).toEqual({ kind: 'too_large', cells: 5 });
  });
});

describe('createGcsOverviewImages', () => {
  it('lists names, reads bytes and answers null for an object removed meanwhile', async () => {
    const bucket = {
      getFiles: async ({ prefix }: { prefix: string }) => [[{ name: `${prefix}0_0.png` }]] as [{ name: string }[]],
      file: (name: string) => ({
        download: async (): Promise<[Uint8Array]> => {
          if (name === 'gone') throw Object.assign(new Error('Not found'), { code: 404 });
          if (name === 'broken') throw Object.assign(new Error('Forbidden'), { code: 403 });
          return [Buffer.from([1, 2])];
        },
      }),
    };
    const images = createGcsOverviewImages(bucket);
    expect(await images.list('v2/3/')).toEqual(['v2/3/0_0.png']);
    expect(Array.from((await images.read('v2/3/0_0.png'))!)).toEqual([1, 2]);
    expect(await images.read('gone')).toBeNull();
    await expect(images.read('broken')).rejects.toThrow('Forbidden');
  });
});
