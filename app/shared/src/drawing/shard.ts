import { FieldPath, Timestamp, type DocumentReference, type Firestore } from '@google-cloud/firestore';
import {
  COLLECTIONS, DEFAULT_MAX_BATCH_PIXELS, DELTA_ENCODING_VERSION, FIRESTORE_DOCUMENT_LIMIT, TILE_PIXELS,
  compareEvents, encodeDelta, isInsideGrid, locatePixel, pixelEntryBytes, regionId, tileId,
  type Bounds, type DrawPixel, type GlobalConfigDocument, type PixelMetadata,
  type TileColorsDocument, type TileMetadataDocument,
} from '../grid';
import {
  DrawProcessingError, MAX_DRAW_AGE_MS, assertNotFuture, drawOptions, firestorePixel, prepareDraw, processingTime,
  type DrawCommand, type PreparedDraw,
} from './command';
import { runDrawTransaction } from './retry';
import { isNewerThanStored, storedTileState } from './tiles';

export { drawShardOf } from '../grid';
import { expandedBounds, validateConfig } from './config';

/*
 * draw-shards (ADR-0018), the only draw path: ONE writer per zone of the canvas, web and
 * Discord pixels. The web-proxy and the command-worker route every pixel of a region to the same
 * shard; the shard keeps the tiles it owns in memory and writes them in batches, without
 * deduplication records (the draw-worker's processed_events are gone):
 *
 * - idempotence: last-write-wins (isNewerThanStored). A redelivered pixel is equal to the
 *   stored entry, so ignored; an older one is ignored too;
 * - safety: every write of an existing tile carries a lastUpdateTime precondition (a new tile
 *   is created), and the tiles and deltas of a packet are ONE atomic WriteBatch. A second
 *   instance of the same shard (a deployment) makes the commit fail instead of overwriting:
 *   the packet drops its cached tiles, reads them again, plans again and retries;
 * - acknowledgement: a submit() promise settles only after the commit that contains its pixel
 *   (and the bounds update) succeeded, so Pub/Sub never loses an acknowledged pixel.
 */

/** A batch leaves 100 ms after its first pixel, or at once with this many pixels waiting. */
export const SHARD_WINDOW_MS = 100;
export const SHARD_MAX_PENDING = 2_000;
/**
 * First attempt of a packet + 7 retries, then its pixels get a 503 and Pub/Sub redelivers them.
 * Cloud Run may run a second instance of a shard for a few seconds despite max_instances = 1
 * (cold start under a burst, seen in dev and prd on 02/12): both write the same tiles and
 * conflict. Retrying here, with a random pause, lets them take turns in a few hundred ms instead
 * of sending the pixels back to Pub/Sub for 1 to 10 s (ADR-0018).
 */
export const SHARD_COMMIT_ATTEMPTS = 8;
/** Pause before retry n: random between 0 and min(SHARD_RETRY_BASE_MS × 2^n, SHARD_RETRY_MAX_MS). */
export const SHARD_RETRY_BASE_MS = 50;
export const SHARD_RETRY_MAX_MS = 500;

/** Pause before the retry that follows a failed attempt (1 for the first failure). */
export function retryDelayMs(attempt: number, random: () => number): number {
  return Math.floor(random() * Math.min(SHARD_RETRY_BASE_MS * 2 ** attempt, SHARD_RETRY_MAX_MS));
}

/** Gives the gRPC status of a failed write as a name for the logs, never its message. */
export function failureReason(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  switch (code) {
    case 4: return 'deadline_exceeded';
    case 6: case 9: return 'conflict';
    case 8: return 'resource_exhausted';
    case 10: return 'aborted';
    case 13: return 'internal';
    case 14: return 'unavailable';
    default: return 'unknown';
  }
}
export const SHARD_CONFIG_TTL_MS = 5_000;
/** Budget of the tile cache, in estimated Firestore bytes (the JS heap is larger). */
export const SHARD_CACHE_BYTES = 256 * 1024 * 1024;
/** Firestore limit of one WriteBatch. */
export const MAX_BATCH_WRITES = 500;
/**
 * A pixel that would bring tile metadata within this margin of 1 MiB is refused (tile_full).
 * Valid entries (names of at most 128 bytes) keep a full tile near 930 KB: a safety net.
 */
export const TILE_FULL_MARGIN_BYTES = 16 * 1024;
/** The colors document and its framing, counted with the metadata in the cache budget. */
const COLORS_BYTES = TILE_PIXELS + 1024;
const FAILED_PRECONDITION = 9;
const ALREADY_EXISTS = 6;

export type ShardRejection = 'expired' | 'paused' | 'out_of_bounds' | 'tile_full';
/** What the batch decided for one pixel, before it is stamped with the batch time. */
type ShardDecision = { type: 'applied' } | { type: 'ignored' } | { type: 'rejected'; reason: ShardRejection };
/**
 * Settled outcome of one pixel. processed_at and canvas_version are those of its batch, so a
 * Discord result (shardResult) can be built from it; region is the one an applied pixel changed.
 */
export type ShardOutcome = ({ type: 'applied'; region: string } | { type: 'ignored' } | { type: 'rejected'; reason: ShardRejection })
  & { processed_at: string; canvas_version: number };

/** Most correlation ids written on one batch line; the others are only counted. */
export const MAX_BATCH_CORRELATION_IDS = 100;

/** One line per batch (not per pixel): what the experiment measures. */
export interface ShardBatchEvent {
  pixels: number;
  /**
   * Distinct correlation ids of the batch (one per web stroke or Discord command), so that a
   * request is found in Logs Explorer up to its write (subject §4): jsonPayload.correlation_ids:"<id>".
   */
  correlation_ids: string[];
  /** Distinct correlation ids beyond MAX_BATCH_CORRELATION_IDS, not written. */
  correlation_ids_omitted: number;
  applied: number;
  ignored: number;
  rejected: number;
  rejected_reasons: Partial<Record<ShardRejection, number>>;
  /**
   * Per settled pixel, from its occurred_at (set when the web-proxy or the load tool published
   * it) to the end of its batch: the end-to-end latency the experiment compares.
   */
  age_ms: { p50: number; p95: number; max: number } | null;
  /** Pixels answered with an error (503: redelivered by Pub/Sub). */
  failed: number;
  tiles: number;
  /** Tiles read from Firestore (cache misses and re-reads after a conflict). */
  tile_reads: number;
  packets: number;
  deltas: number;
  /** Commits refused by a precondition (another writer) or by a tile created meanwhile. */
  conflicts: number;
  /** users/{uid}.last_rejection written for the refusals of the batch (one per user, best effort). */
  rejection_writes: number;
  /** Pixels queued behind this batch when it ended; a growing value means the shard is behind. */
  queue_depth: number;
  /** How long the oldest pixel waited in the queue before its batch started. */
  wait_ms: number;
  /** Tile reads, summed over packets. */
  read_ms: number;
  /** Wall time of all packets of the batch (reads, commits and retries), bounds excluded. */
  write_ms: number;
  batch_ms: number;
  cached_tiles: number;
  cached_bytes: number;
}

export interface ShardOptions {
  /** Optional document root for tests, e.g. shard_tests/<uuid>. */
  root?: string;
  now?: () => number;
  window_ms?: number;
  max_pending?: number;
  commit_attempts?: number;
  config_ttl_ms?: number;
  cache_bytes?: number;
  delta_ttl_ms?: number;
  /** Largest estimated metadata document a pixel may produce (default: 1 MiB - 16 KiB). */
  max_metadata_bytes?: number;
  onBatch?: (event: ShardBatchEvent) => void;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

interface Item {
  command: PreparedDraw;
  pixel: DrawPixel;
  correlation_id?: string;
  queued_at: number;
  resolve: (outcome: ShardOutcome) => void;
  reject: (error: unknown) => void;
  outcome?: ShardDecision;
  error?: unknown;
}

interface CachedTile {
  id: string; tx: number; ty: number; region: string;
  colors: Uint8Array;
  pixels: Record<string, PixelMetadata>;
  /** undefined: the documents do not exist, the next write creates them. */
  colors_time?: Timestamp;
  metadata_time?: Timestamp;
  /** Estimated metadata bytes (estimateMetadataDocumentBytes), kept up to date entry by entry. */
  metadata_bytes: number;
}

/** One tile being planned: changes stay aside until the commit succeeds. */
interface TileWork {
  cached: CachedTile;
  colors?: Uint8Array;
  changes: Map<string, PixelMetadata>;
  metadata_bytes: number;
}

interface TileGroup { id: string; tx: number; ty: number; region: string; items: Item[]; error?: unknown }

const sameBounds = (a: Bounds | null, b: Bounds | null) => JSON.stringify(a) === JSON.stringify(b);
const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

export function createShardWriter(db: Firestore, options: ShardOptions = {}) {
  const base = drawOptions({ root: options.root, now: options.now, delta_ttl_ms: options.delta_ttl_ms });
  const settings = {
    window_ms: options.window_ms ?? SHARD_WINDOW_MS,
    max_pending: options.max_pending ?? SHARD_MAX_PENDING,
    commit_attempts: options.commit_attempts ?? SHARD_COMMIT_ATTEMPTS,
    config_ttl_ms: options.config_ttl_ms ?? SHARD_CONFIG_TTL_MS,
    cache_bytes: options.cache_bytes ?? SHARD_CACHE_BYTES,
    max_metadata_bytes: options.max_metadata_bytes ?? FIRESTORE_DOCUMENT_LIMIT - TILE_FULL_MARGIN_BYTES,
    sleep: options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); })),
    random: options.random ?? Math.random,
  };
  for (const value of [settings.window_ms, settings.max_pending, settings.commit_attempts, settings.config_ttl_ms, settings.cache_bytes, settings.max_metadata_bytes]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Shard settings must be positive safe integers');
  }
  // One tile and its deltas must always fit a WriteBatch: 2 + ceil(max_pending / 500) <= 500.
  if (settings.max_pending > 100_000) throw new Error('max_pending must be at most 100000');
  const ref = (path: string): DocumentReference => db.doc(base.root ? `${base.root}/${path}` : path);

  const cache = new Map<string, CachedTile>();
  let cachedBytes = 0;
  let config: { value: GlobalConfigDocument; loaded_at: number } | undefined;
  const queue: Item[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  const drop = (id: string) => {
    const tile = cache.get(id);
    if (!tile) return;
    cachedBytes -= tile.metadata_bytes + COLORS_BYTES;
    cache.delete(id);
  };
  const store = (tile: CachedTile) => {
    drop(tile.id);
    cache.set(tile.id, tile);
    cachedBytes += tile.metadata_bytes + COLORS_BYTES;
  };
  /** Least recently used first: Map keeps insertion order, a used tile is moved to the end. */
  const touch = (tile: CachedTile) => { cache.delete(tile.id); cache.set(tile.id, tile); };
  const evict = () => {
    for (const id of cache.keys()) {
      if (cachedBytes <= settings.cache_bytes) break;
      drop(id);
    }
  };

  const loadConfig = async (now: number): Promise<GlobalConfigDocument> => {
    if (config && now - config.loaded_at < settings.config_ttl_ms) return config.value;
    const value = (await ref(`${COLLECTIONS.config}/global`).get()).data() as GlobalConfigDocument;
    validateConfig(value);
    // /admin clear: the tiles of the previous canvas will not be written any more.
    if (config && config.value.canvas_version !== value.canvas_version) { cache.clear(); cachedBytes = 0; }
    config = { value, loaded_at: now };
    return value;
  };

  /** Reads the tiles of a packet that are not cached; a corrupt tile fails its own pixels only. */
  const loadTiles = async (tiles: TileGroup[], version: number, event: ShardBatchEvent) => {
    for (const tile of tiles) tile.error = undefined;
    const missing = tiles.filter((tile) => {
      const cached = cache.get(tile.id);
      if (cached) touch(cached);
      return !cached;
    });
    if (!missing.length) return;
    const started = performance.now();
    const snapshots = await db.getAll(...missing.flatMap((tile) => [
      ref(`${COLLECTIONS.colors}/${tile.id}`), ref(`${COLLECTIONS.metadata}/${tile.id}`),
    ]));
    event.read_ms += Math.round(performance.now() - started);
    event.tile_reads += missing.length;
    missing.forEach((tile, index) => {
      const colors = snapshots[index * 2];
      const metadata = snapshots[index * 2 + 1];
      try {
        const state = storedTileState({
          tx: tile.tx, ty: tile.ty,
          colors: colors.exists ? colors.data() as TileColorsDocument : undefined,
          metadata: metadata.exists ? metadata.data() as TileMetadataDocument : undefined,
        }, version);
        store({
          id: tile.id, tx: tile.tx, ty: tile.ty, region: tile.region,
          colors: state.colors, pixels: state.pixels, metadata_bytes: state.metadata_bytes,
          colors_time: colors.exists ? colors.updateTime : undefined,
          metadata_time: metadata.exists ? metadata.updateTime : undefined,
        });
      } catch (error) {
        tile.error = error;
      }
    });
  };

  /**
   * Plans, writes and caches one packet (tiles of one region that fit one WriteBatch), retrying
   * on any commit error with fresh reads. Sets the outcome (or the error) of each of its items.
   */
  const commitPacket = async (tiles: TileGroup[], cfg: GlobalConfigDocument, now: number, event: ShardBatchEvent) => {
    const version = cfg.canvas_version;
    for (let attempt = 1; ; attempt += 1) {
      for (const tile of tiles) for (const item of tile.items) { item.outcome = undefined; item.error = undefined; }
      try {
        await loadTiles(tiles, version, event);
        const usable = tiles.filter((tile) => !tile.error);
        for (const tile of tiles) if (tile.error) for (const item of tile.items) item.error = tile.error;
        // Event order: the same outcomes as one write per pixel, whatever the arrival order.
        const items = usable.flatMap((tile) => tile.items).sort((a, b) => compareEvents(a.command, b.command));
        const works = new Map<string, TileWork>(usable.map((tile) => {
          const cached = cache.get(tile.id)!;
          return [tile.id, { cached, changes: new Map(), metadata_bytes: cached.metadata_bytes }];
        }));
        // Last applied pixel of each coordinate: the one the delta must carry.
        const final = new Map<string, Item>();
        for (const item of items) {
          const located = locatePixel(item.pixel.x, item.pixel.y);
          const work = works.get(tileId(version, located.tx, located.ty))!;
          const key = String(located.index);
          const previous = work.changes.get(key) ?? work.cached.pixels[key];
          if (!isNewerThanStored(item.command, previous)) { item.outcome = { type: 'ignored' }; continue; }
          const entry = firestorePixel(item.command.metadata);
          const bytes = work.metadata_bytes + pixelEntryBytes(key, entry) - (previous ? pixelEntryBytes(key, previous) : 0);
          if (bytes > settings.max_metadata_bytes) {
            item.outcome = { type: 'rejected', reason: 'tile_full' }; continue;
          }
          work.metadata_bytes = bytes;
          work.colors ??= Uint8Array.from(work.cached.colors);
          work.colors[located.index] = item.pixel.color;
          work.changes.set(key, entry);
          final.set(`${item.pixel.x},${item.pixel.y}`, item);
          item.outcome = { type: 'applied' };
        }
        if (!final.size) return;

        const at = Timestamp.fromMillis(now);
        const batch = db.batch();
        const slots: { work: TileWork; colors: number; metadata: number }[] = [];
        let writes = 0;
        for (const work of works.values()) {
          if (!work.changes.size) continue;
          const { cached } = work;
          const header = { canvas_version: version, tx: cached.tx, ty: cached.ty, region: cached.region };
          const colors = { ...header, updated_at: at, colors: Buffer.from(work.colors!) };
          const colorsRef = ref(`${COLLECTIONS.colors}/${cached.id}`);
          const metadataRef = ref(`${COLLECTIONS.metadata}/${cached.id}`);
          if (cached.colors_time && cached.metadata_time) {
            // set() takes no precondition: a full update of colors, field paths of metadata.
            batch.update(colorsRef, colors, { lastUpdateTime: cached.colors_time });
            const fields: unknown[] = [];
            for (const [key, entry] of work.changes) fields.push(new FieldPath('pixels', key), entry);
            batch.update(metadataRef, 'updated_at', at, ...fields, { lastUpdateTime: cached.metadata_time });
          } else {
            batch.create(colorsRef, colors);
            batch.create(metadataRef, { ...header, updated_at: at, pixels: Object.fromEntries(work.changes) });
          }
          slots.push({ work, colors: writes, metadata: writes + 1 });
          writes += 2;
        }
        // Deltas of at most 500 pixels (decodeDelta of the frontend). The first event id of a
        // chunk belongs to one pixel, painted once: the id is unique across packets and shards.
        const ordered = [...final.values()];
        const region = tiles[0].region;
        for (let start = 0, n = 0; start < ordered.length; start += DEFAULT_MAX_BATCH_PIXELS, n += 1) {
          const chunk = ordered.slice(start, start + DEFAULT_MAX_BATCH_PIXELS);
          const first = chunk[0].command.event_id;
          batch.create(ref(`${COLLECTIONS.deltas}/v${version}_${first}_${region}_${n}`), {
            encoding_version: DELTA_ENCODING_VERSION, canvas_version: version, region, event_id: first,
            created_at: at, expire_at: Timestamp.fromMillis(now + base.delta_ttl_ms),
            pixels: Buffer.from(encodeDelta(chunk.map(({ pixel }) => {
              const located = locatePixel(pixel.x, pixel.y);
              return { x: located.regionX, y: located.regionY, color: pixel.color };
            }), DEFAULT_MAX_BATCH_PIXELS)),
          });
          event.deltas += 1;
        }
        const results = await batch.commit();
        for (const { work, colors, metadata } of slots) {
          const { cached } = work;
          cached.colors = work.colors!;
          for (const [key, entry] of work.changes) cached.pixels[key] = entry;
          cached.colors_time = results[colors].writeTime;
          cached.metadata_time = results[metadata].writeTime;
          cachedBytes += work.metadata_bytes - cached.metadata_bytes;
          cached.metadata_bytes = work.metadata_bytes;
        }
        return;
      } catch (error) {
        // Unknown state after any failure (even a timeout may have committed): read again.
        for (const tile of tiles) drop(tile.id);
        const code = errorCode(error);
        if (code === FAILED_PRECONDITION || code === ALREADY_EXISTS) event.conflicts += 1;
        if (error instanceof DrawProcessingError || attempt >= settings.commit_attempts) {
          for (const tile of tiles) for (const item of tile.items) item.error = error;
          return;
        }
        await settings.sleep(retryDelayMs(attempt, settings.random));
      }
    }
  };

  /** Tiles of each region, cut so that 2 writes per tile + the deltas fit one WriteBatch. */
  const packetsOf = (tiles: Iterable<TileGroup>): TileGroup[][] => {
    const regions = new Map<string, TileGroup[]>();
    for (const tile of tiles) regions.set(tile.region, [...regions.get(tile.region) ?? [], tile]);
    const packets: TileGroup[][] = [];
    for (const group of regions.values()) {
      let packet: TileGroup[] = [];
      let pixels = 0;
      for (const tile of group) {
        const fits = 2 * (packet.length + 1) + Math.ceil((pixels + tile.items.length) / DEFAULT_MAX_BATCH_PIXELS) <= MAX_BATCH_WRITES;
        if (!fits && packet.length) { packets.push(packet); packet = []; pixels = 0; }
        packet.push(tile);
        pixels += tile.items.length;
      }
      packets.push(packet);
    }
    return packets;
  };

  /** Grows config/global.bounds in a short transaction on that document only, if needed. */
  const growBounds = async (cfg: GlobalConfigDocument, pixels: DrawPixel[]) => {
    if (sameBounds(expandedBounds(cfg.bounds, pixels), cfg.bounds)) return;
    const configRef = ref(`${COLLECTIONS.config}/global`);
    const bounds = await runDrawTransaction(db, async (tx) => {
      const current = (await tx.get(configRef)).data() as GlobalConfigDocument;
      validateConfig(current);
      if (current.canvas_version !== cfg.canvas_version) return current.bounds; // Cleared meanwhile.
      const next = expandedBounds(current.bounds, pixels);
      if (!sameBounds(next, current.bounds)) tx.update(configRef, { bounds: next });
      return next;
    });
    if (config && config.value.canvas_version === cfg.canvas_version) config.value = { ...config.value, bounds };
  };

  /**
   * GET /api/state shows the last refusal of a user (DRAW-04). One update per user and batch,
   * with the most recent refused event: a refusal is already acknowledged, so a failed write
   * (missing user document, contention) is skipped, never retried by Pub/Sub. The quota-reserver
   * writes the quota and pause refusals before publication; the shard writes the others.
   */
  const recordRejections = async (refused: Item[], now: number, event: ShardBatchEvent) => {
    const latest = new Map<string, Item>();
    for (const item of refused) {
      const previous = latest.get(item.command.author.uid);
      if (!previous || compareEvents(previous.command, item.command) < 0) latest.set(item.command.author.uid, item);
    }
    if (!latest.size) return;
    const at = Timestamp.fromMillis(now);
    const writes = await Promise.allSettled([...latest.values()].map(async (item) => ref(`${COLLECTIONS.users}/${item.command.author.uid}`).update({
      last_rejection: { event_id: item.command.event_id, reason: (item.outcome as { reason: ShardRejection }).reason, at }, updated_at: at,
    })));
    event.rejection_writes += writes.filter((write) => write.status === 'fulfilled').length;
  };

  const correlationsOf = (items: Item[]) => {
    const ids = [...new Set(items.flatMap((item) => (item.correlation_id ? [item.correlation_id] : [])))];
    return { correlation_ids: ids.slice(0, MAX_BATCH_CORRELATION_IDS), correlation_ids_omitted: Math.max(0, ids.length - MAX_BATCH_CORRELATION_IDS) };
  };

  const runBatch = async (items: Item[]) => {
    const started = performance.now();
    const event: ShardBatchEvent = {
      pixels: items.length, ...correlationsOf(items), applied: 0, ignored: 0, rejected: 0, rejected_reasons: {}, age_ms: null, failed: 0, tiles: 0, tile_reads: 0, packets: 0,
      deltas: 0, conflicts: 0, rejection_writes: 0, wait_ms: Math.round(started - items[0].queued_at), queue_depth: 0, read_ms: 0, write_ms: 0,
      batch_ms: 0, cached_tiles: 0, cached_bytes: 0,
    };
    let stamp: { processed_at: string; canvas_version: number } | undefined;
    try {
      const now = processingTime(base.now, base.delta_ttl_ms);
      const cfg = await loadConfig(now);
      stamp = { processed_at: new Date(now).toISOString(), canvas_version: cfg.canvas_version };
      const tiles = new Map<string, TileGroup>();
      for (const item of items) {
        try { assertNotFuture(item.command, now); } catch (error) { item.error = error; continue; }
        // Refusals are acknowledged; the handler records them in users/{uid}.last_rejection.
        if (now - item.command.occurred_ms > MAX_DRAW_AGE_MS) item.outcome = { type: 'rejected', reason: 'expired' };
        else if (cfg.paused) item.outcome = { type: 'rejected', reason: 'paused' };
        else if (!isInsideGrid(item.pixel, cfg.size)) item.outcome = { type: 'rejected', reason: 'out_of_bounds' };
        else {
          const located = locatePixel(item.pixel.x, item.pixel.y);
          const id = tileId(cfg.canvas_version, located.tx, located.ty);
          const tile = tiles.get(id) ?? { id, tx: located.tx, ty: located.ty, region: regionId(located.rx, located.ry), items: [] };
          tile.items.push(item);
          tiles.set(id, tile);
        }
      }
      event.tiles = tiles.size;
      if (tiles.size) {
        const packets = packetsOf(tiles.values());
        event.packets = packets.length;
        const writing = performance.now();
        await Promise.all(packets.map((packet) => commitPacket(packet, cfg, now, event)));
        event.write_ms = Math.round(performance.now() - writing);
        // Applied AND ignored pixels: a pixel written by a batch whose bounds update failed is
        // ignored when redelivered, and must still grow the bounds then.
        const written = [...tiles.values()].flatMap((tile) => tile.items)
          .filter((item) => !item.error && (item.outcome?.type === 'applied' || item.outcome?.type === 'ignored'));
        if (written.length) {
          try { await growBounds(cfg, written.map((item) => item.pixel)); }
          catch (error) { for (const item of written) item.error = error; }
        }
      }
      await recordRejections(items.filter((item) => !item.error && item.outcome?.type === 'rejected'), now, event);
    } catch (error) {
      // Unexpected: nothing is acknowledged. A pixel already written is ignored when redelivered.
      for (const item of items) item.error ??= error;
    } finally {
      evict();
      const ended = base.now();
      const ages: number[] = [];
      for (const item of items) {
        if (item.error !== undefined || !item.outcome || !stamp) { event.failed += 1; item.reject(item.error ?? new Error('Pixel left unsettled')); continue; }
        if (item.outcome.type === 'rejected') {
          event.rejected += 1;
          event.rejected_reasons[item.outcome.reason] = (event.rejected_reasons[item.outcome.reason] ?? 0) + 1;
        } else event[item.outcome.type] += 1;
        ages.push(ended - item.command.occurred_ms);
        const { outcome } = item;
        if (outcome.type === 'applied') {
          const located = locatePixel(item.pixel.x, item.pixel.y);
          item.resolve({ type: 'applied', region: regionId(located.rx, located.ry), ...stamp });
        } else item.resolve({ ...outcome, ...stamp });
      }
      if (ages.length) {
        ages.sort((a, b) => a - b);
        const at = (q: number) => ages[Math.min(ages.length - 1, Math.ceil(q * ages.length) - 1)];
        event.age_ms = { p50: at(0.5), p95: at(0.95), max: ages.at(-1)! };
      }
      event.batch_ms = Math.round(performance.now() - started);
      event.cached_tiles = cache.size;
      event.cached_bytes = cachedBytes;
      event.queue_depth = queue.length;
      try { options.onBatch?.(event); } catch { /* Observability never fails a draw. */ }
    }
  };

  const schedule = () => {
    if (running || !queue.length) return;
    const waited = performance.now() - queue[0].queued_at;
    if (queue.length < settings.max_pending && waited < settings.window_ms) {
      timer ??= setTimeout(() => { timer = undefined; schedule(); }, Math.max(1, Math.ceil(settings.window_ms - waited)));
      return;
    }
    if (timer) { clearTimeout(timer); timer = undefined; }
    running = true;
    // One batch at a time: the cache has a single writer, and the pixels that arrive meanwhile
    // form the next batch.
    void runBatch(queue.splice(0, settings.max_pending)).finally(() => { running = false; schedule(); });
  };

  return {
    /**
     * Queues one pixel, web or Discord (ADR-0014: one event per pixel) and settles after the batch that
     * contains it: applied, ignored (not more recent than the stored one) or rejected. Throws
     * DrawProcessingError('invalid_command') for a malformed command (400), any other error
     * means "not written, redeliver" (503).
     */
    async submit(input: DrawCommand, trace: { correlation_id?: string } = {}): Promise<ShardOutcome> {
      const command = prepareDraw(input, 1);
      return new Promise<ShardOutcome>((resolve, reject) => {
        queue.push({ command, pixel: command.pixels[0], correlation_id: trace.correlation_id, queued_at: performance.now(), resolve, reject });
        schedule();
      });
    },
    /** For logs and tests: what this instance holds. */
    stats: () => ({ queued: queue.length, running, cached_tiles: cache.size, cached_bytes: cachedBytes }),
  };
}
export type ShardWriter = ReturnType<typeof createShardWriter>;
