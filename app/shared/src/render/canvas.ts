import type { Firestore } from '@google-cloud/firestore';
import {
  COLLECTIONS, MAX_REGIONS_PER_QUERY, REGION_SIDE, TILE_SIDE, assertCanvasVersion, regionId, tileId, validateGridSize,
  validateTileColors, type Bounds, type GridSize,
} from '../grid';
import { OVERVIEW_LEVELS, OVERVIEW_SIDE, overviewObjectName, overviewScale, overviewVersionPrefix } from '../overview';
import {
  GET_RENDER_OPTIONS, RenderTooLargeError, renderAreaPng, tileSource, type CellRange, type RasterSource, type RenderOptions,
  type RenderedArea,
} from './compose';
import { decodeIndexedPng } from './png';

// Node only, with Firestore: rendering of the painted area shared by /get (render-worker)
// and /snapshot (snapshot-worker). Kept out of ./render, which has no Firestore dependency.

/** What /get shows: the painted area (ADR-0007), nothing painted yet, or an area beyond the read budget. */
export type RenderResult =
  | { kind: 'image'; image: RenderedArea; canvas_version: number }
  | { kind: 'empty' }
  | { kind: 'too_large'; cells: number };

export interface RenderConfig { canvas_version: number; size: GridSize | null; bounds: Bounds | null }
export interface StoredTile { tx: number; ty: number; colors: Uint8Array }
/** Read-only port: the runtime identity only has roles/datastore.viewer. */
export interface RenderStore {
  config(): Promise<RenderConfig>;
  /**
   * Tiles of one canvas version in the regions that overlap a tile range (a few tiles around
   * it may come too); the renderer keeps those of the range.
   */
  tiles(version: number, range: CellRange): AsyncIterable<StoredTile>;
}

/**
 * Read-only port on the far-view pyramid (DATA-05c, overview bucket): images of 256 × 256 at
 * scales 4, 16 and 64, kept up to date every minute by the overview-worker.
 */
export interface OverviewImages {
  /** Object names under a prefix. */
  list(prefix: string): Promise<string[]>;
  /** null when the object no longer exists (removed since the listing). */
  read(name: string): Promise<Uint8Array | null>;
}

const TILES_PER_REGION = REGION_SIDE / TILE_SIDE;
const OVERVIEW_READS_AT_ONCE = 16;

/** Regions holding the tiles of a range, row by row. */
export function regionsOfTiles(range: CellRange): string[] {
  const regions: string[] = [];
  for (let ry = Math.floor(range.min_cy / TILES_PER_REGION); ry <= Math.floor(range.max_cy / TILES_PER_REGION); ry += 1) {
    for (let rx = Math.floor(range.min_cx / TILES_PER_REGION); rx <= Math.floor(range.max_cx / TILES_PER_REGION); rx += 1) {
      regions.push(regionId(rx, ry));
    }
  }
  return regions;
}

export class StoredDataError extends Error {
  constructor(message: string) { super(message); this.name = 'StoredDataError'; }
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

function parseBounds(value: unknown): Bounds | null {
  if (value === null) return null;
  if (!record(value) || !integer(value.min_x) || !integer(value.min_y) || !integer(value.max_x) || !integer(value.max_y)) {
    throw new StoredDataError('Invalid bounds');
  }
  return { min_x: value.min_x, min_y: value.min_y, max_x: value.max_x, max_y: value.max_y };
}

export function createFirestoreRenderStore(db: Firestore, options: { root?: string } = {}): RenderStore {
  const path = (value: string) => options.root ? `${options.root}/${value}` : value;
  return {
    async config() {
      const data = (await db.doc(path(`${COLLECTIONS.config}/global`)).get()).data();
      // A missing configuration is a technical failure (DATA-02): never invent defaults.
      if (!record(data)) throw new StoredDataError('Global configuration is missing');
      try {
        assertCanvasVersion(data.canvas_version as number);
        const size = data.size === null ? null : { width: (data.size as GridSize).width, height: (data.size as GridSize).height };
        validateGridSize(size);
        return { canvas_version: data.canvas_version as number, size, bounds: parseBounds(data.bounds) };
      } catch (error) {
        throw error instanceof StoredDataError ? error : new StoredDataError('Invalid global configuration');
      }
    },
    async *tiles(version, range) {
      // Only the regions of the area, never the whole canvas: composite index
      // tile_colors(canvas_version, region), the one of the overview-worker.
      const regions = regionsOfTiles(range);
      for (let start = 0; start < regions.length; start += MAX_REGIONS_PER_QUERY) {
        const query = db.collection(path(COLLECTIONS.colors)).where('canvas_version', '==', version)
          .where('region', 'in', regions.slice(start, start + MAX_REGIONS_PER_QUERY)).select('tx', 'ty', 'colors');
        for await (const document of query.stream() as AsyncIterable<{ id: string; data(): Record<string, unknown> }>) {
          const data = document.data();
          const { tx, ty } = data;
          try {
            if (!integer(tx) || !integer(ty) || document.id !== tileId(version, tx, ty)) throw new Error();
            // Firestore returns Buffer values: copy instead of sharing snapshot memory.
            const colors = Uint8Array.from(data.colors as Uint8Array);
            validateTileColors(colors);
            yield { tx, ty, colors };
          } catch { throw new StoredDataError('Inconsistent tile document'); }
        }
      }
    },
  };
}

const OVERVIEW_NAME = /^v[0-9]+\/[123]\/(-?[0-9]+)_(-?[0-9]+)\.png$/;

/**
 * The 3 levels of the pyramid as sparse sources: each lists the images of its level and reads
 * only those of the range. A level is at most one minute behind the tiles.
 */
export function overviewSources(images: OverviewImages, version: number): RasterSource[] {
  return OVERVIEW_LEVELS.map((level) => ({
    scale: overviewScale(level),
    side: OVERVIEW_SIDE,
    sparse: true,
    async *load(range: CellRange) {
      const cells: { cx: number; cy: number; name: string }[] = [];
      for (const name of await images.list(`${overviewVersionPrefix(version)}${level}/`)) {
        const match = OVERVIEW_NAME.exec(name);
        if (!match) continue;
        const cx = Number(match[1]); const cy = Number(match[2]);
        if (cx < range.min_cx || cx > range.max_cx || cy < range.min_cy || cy > range.max_cy) continue;
        // Exactly the name the overview-worker writes: anything else is not one of its images.
        try { if (overviewObjectName(version, level, cx, cy) !== name) continue; } catch { continue; }
        cells.push({ cx, cy, name });
      }
      for (let start = 0; start < cells.length; start += OVERVIEW_READS_AT_ONCE) {
        const read = await Promise.all(cells.slice(start, start + OVERVIEW_READS_AT_ONCE)
          .map(async (cell) => ({ ...cell, png: await images.read(cell.name) })));
        for (const cell of read) {
          if (!cell.png) continue; // Removed since the listing: nothing painted there any more.
          let indices: Uint8Array;
          try {
            const image = decodeIndexedPng(cell.png, OVERVIEW_SIDE);
            if (image.width !== OVERVIEW_SIDE || image.height !== OVERVIEW_SIDE) throw new Error();
            indices = image.indices;
          } catch { throw new StoredDataError('Invalid overview image'); }
          yield { cx: cell.cx, cy: cell.cy, indices };
        }
      }
    },
  }));
}

interface OverviewBucket {
  getFiles(query: { prefix: string }): Promise<[{ name: string }[], ...unknown[]]>;
  file(name: string): { download(): Promise<[Uint8Array, ...unknown[]]> };
}

/** The overview bucket through @google-cloud/storage (storage.objectViewer on it only). */
export function createGcsOverviewImages(bucket: OverviewBucket): OverviewImages {
  return {
    async list(prefix) { const [files] = await bucket.getFiles({ prefix }); return files.map((file) => file.name); },
    async read(name) {
      try { const [data] = await bucket.file(name).download(); return new Uint8Array(data); }
      catch (error) { if ((error as { code?: number }).code === 404) return null; throw error; }
    },
  };
}

/**
 * Renders the painted area of the current canvas version (DATA-05b). Small areas are read
 * from the tiles of their regions (tiles outside the range are skipped but still counted:
 * reads stay within maxCells). Larger ones, with the pyramid, from its levels (ADR-0007): the
 * image is then the one of the far view, at most a minute old.
 */
export async function renderCanvas(
  store: RenderStore, options: RenderOptions = GET_RENDER_OPTIONS, overview?: OverviewImages,
): Promise<RenderResult> {
  const config = await store.config();
  const source = tileSource(async function* (range: CellRange) {
    let reads = 0;
    for await (const tile of store.tiles(config.canvas_version, range)) {
      reads += 1;
      if (reads > options.maxCells) throw new RenderTooLargeError(reads, options.maxCells);
      if (tile.tx >= range.min_cx && tile.tx <= range.max_cx && tile.ty >= range.min_cy && tile.ty <= range.max_cy) yield tile;
    }
  });
  try {
    const sources = overview ? [source, ...overviewSources(overview, config.canvas_version)] : [source];
    const image = await renderAreaPng(config.bounds, config.size, sources, options);
    return image === null ? { kind: 'empty' } : { kind: 'image', image, canvas_version: config.canvas_version };
  } catch (error) {
    if (error instanceof RenderTooLargeError) return { kind: 'too_large', cells: error.cells };
    throw error;
  }
}
