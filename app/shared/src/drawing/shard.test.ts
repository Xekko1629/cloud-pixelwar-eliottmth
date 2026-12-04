import { randomUUID } from 'node:crypto';
import { FieldPath, Timestamp, type Firestore } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';
import { decodeDelta, regionId, tileId, type DrawPixel } from '../grid';
import { MAX_DRAW_AGE_MS, type DrawCommand } from './command';
import {
  MAX_BATCH_CORRELATION_IDS, SHARD_COMMIT_ATTEMPTS, SHARD_RETRY_MAX_MS, createShardWriter, drawShardOf, failureReason, retryDelayMs,
  type ShardBatchEvent, type ShardOptions,
} from './shard';

const now = Date.parse('2026-12-01T10:00:30.000Z');
let sequence = 0;
const id = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
const pixel = (p: DrawPixel, time = now - 1000, changes: Partial<DrawCommand> = {}): DrawCommand => ({
  event_id: id(), occurred_at: new Date(time).toISOString(), source: 'web',
  author: { uid: '123456789012345678', name: 'Test user' }, pixels: [p], ...changes,
});
const coded = (code: number) => Object.assign(new Error(`code ${code}`), { code });

/**
 * Unit-only Firestore double with update times, preconditions and atomic batches. The real
 * guarantees are proved on the emulator (shard.integration.test.ts).
 */
function fakeStore(config: Record<string, unknown> = {}) {
  const docs = new Map<string, { data: Record<string, unknown>; time: Timestamp }>();
  let clock = 1;
  const tick = () => Timestamp.fromMillis(clock++);
  const put = (path: string, data: Record<string, unknown>) => docs.set(path, { data, time: tick() });
  put('config/global', { paused: false, canvas_version: 1, size: null, bounds: null, default_limit_per_minute: 20, ...config });
  const failures: unknown[] = [];
  const reads: string[] = [];
  const commits: number[] = [];
  const snapshot = (path: string) => {
    const doc = docs.get(path);
    return { exists: Boolean(doc), data: () => doc?.data, updateTime: doc?.time, get: (field: string) => doc?.data[field] };
  };
  const applyUpdate = (path: string, args: unknown[]) => {
    const doc = docs.get(path);
    if (!doc) throw coded(5);
    let precondition: { lastUpdateTime?: Timestamp } | undefined;
    const next = { ...doc.data };
    if (typeof args[0] === 'object' && !(args[0] instanceof FieldPath)) {
      Object.assign(next, args[0]);
      precondition = args[1] as typeof precondition;
    } else {
      const pairs = [...args];
      if (pairs.length % 2) precondition = pairs.pop() as typeof precondition;
      for (let i = 0; i < pairs.length; i += 2) {
        const field = pairs[i];
        if (field instanceof FieldPath) {
          const [head, key] = String(field).replaceAll('`', '').split('.');
          next[head] = { ...(next[head] as Record<string, unknown>), [key]: pairs[i + 1] };
        } else next[field as string] = pairs[i + 1];
      }
    }
    if (precondition?.lastUpdateTime && !precondition.lastUpdateTime.isEqual(doc.time)) throw coded(9);
    return next;
  };
  const db = {
    doc: (path: string) => ({
      path, get: async () => snapshot(path),
      update: async (data: Record<string, unknown>) => { put(path, applyUpdate(path, [data])); },
    }),
    getAll: async (...refs: { path: string }[]) => { reads.push(...refs.map((ref) => ref.path)); return refs.map((ref) => snapshot(ref.path)); },
    batch: () => {
      const ops: { path: string; run: () => Record<string, unknown> }[] = [];
      const batch = {
        create: (ref: { path: string }, data: Record<string, unknown>) => {
          ops.push({ path: ref.path, run: () => { if (docs.has(ref.path)) throw coded(6); return data; } });
          return batch;
        },
        update: (ref: { path: string }, ...args: unknown[]) => { ops.push({ path: ref.path, run: () => applyUpdate(ref.path, args) }); return batch; },
        commit: async () => {
          if (failures.length) throw failures.shift();
          const staged = ops.map((op) => ({ path: op.path, data: op.run() })); // All or nothing.
          commits.push(ops.length);
          return staged.map(({ path, data }) => { put(path, data); return { writeTime: docs.get(path)!.time }; });
        },
      };
      return batch;
    },
    runTransaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const updates: (() => void)[] = [];
      const result = await work({
        get: async (ref: { path: string }) => snapshot(ref.path),
        update: (ref: { path: string }, data: Record<string, unknown>) => { updates.push(() => put(ref.path, { ...docs.get(ref.path)!.data, ...data })); },
      });
      if (failures.length) throw failures.shift();
      for (const update of updates) update();
      return result;
    },
  } as unknown as Firestore;
  /** Another writer (a second instance): changes a document and its update time. */
  const touch = (path: string) => { const doc = docs.get(path)!; put(path, { ...doc.data }); };
  return { db, docs, failures, reads, commits, touch };
}

function setup(config: Record<string, unknown> = {}, options: ShardOptions = {}) {
  const store = fakeStore(config);
  const events: ShardBatchEvent[] = [];
  let clock = now;
  const shard = createShardWriter(store.db, {
    now: () => clock, window_ms: 1, sleep: async () => {}, random: () => 0.5,
    onBatch: (event) => events.push(event), ...options,
  });
  return { ...store, shard, events, setClock: (value: number) => { clock = value; } };
}
const colors = (store: ReturnType<typeof fakeStore>, tx = 0, ty = 0) => [...store.docs.get(`tile_colors/${tileId(1, tx, ty)}`)!.data.colors as Buffer];
const deltaDocs = (store: ReturnType<typeof fakeStore>) => [...store.docs].filter(([path]) => path.startsWith('deltas/'));

describe('drawShardOf', () => {
  it('is stable per region and spreads regions over shards', () => {
    expect(drawShardOf(0, 0, 4)).toBe(drawShardOf(1023, 1023, 4));
    const shards = new Set(Array.from({ length: 64 }, (_, i) => drawShardOf(i * 1024, 0, 4)));
    expect(shards.size).toBe(4);
    expect(drawShardOf(-5, 7, 1)).toBe(0);
  });
  it('refuses a shard count outside 1..64', () => {
    expect(() => drawShardOf(0, 0, 0)).toThrow(RangeError);
    expect(() => drawShardOf(0, 0, 65)).toThrow(RangeError);
    expect(() => drawShardOf(0, 0, 1.5)).toThrow(RangeError);
  });
});

describe('createShardWriter settings', () => {
  it('refuses invalid settings', () => {
    const { db } = fakeStore();
    expect(() => createShardWriter(db, { window_ms: 0 })).toThrow('positive');
    expect(() => createShardWriter(db, { max_pending: 100_001 })).toThrow('max_pending');
    expect(() => createShardWriter(db, { root: 'bad' })).toThrow('root');
  });
  it('rejects a malformed command before queueing it (400)', async () => {
    const { shard } = setup();
    await expect(shard.submit(pixel({ x: 0, y: 0, color: 99 }))).rejects.toMatchObject({ code: 'invalid_command' });
    await expect(shard.submit({ ...pixel({ x: 0, y: 0, color: 1 }), pixels: [{ x: 0, y: 0, color: 1 }, { x: 1, y: 0, color: 1 }] }))
      .rejects.toMatchObject({ code: 'invalid_command' });
    expect(shard.stats().queued).toBe(0);
  });
  it('uses its root for every document', async () => {
    const store = fakeStore();
    store.docs.set('t/1/config/global', store.docs.get('config/global')!);
    const shard = createShardWriter(store.db, { root: 't/1', now: () => now, window_ms: 1 });
    await shard.submit(pixel({ x: 0, y: 0, color: 1 }));
    expect(store.docs.has(`t/1/tile_colors/${tileId(1, 0, 0)}`)).toBe(true);
  });
});

describe('createShardWriter batches', () => {
  it('writes new tiles with create, then updates them with field paths and preconditions', async () => {
    const store = setup();
    expect(await store.shard.submit(pixel({ x: 0, y: 0, color: 3 }))).toMatchObject({ type: 'applied' });
    expect(await store.shard.submit(pixel({ x: 1, y: 0, color: 4 }))).toMatchObject({ type: 'applied' });
    expect(colors(store).slice(0, 3)).toEqual([3, 4, 0]);
    const metadata = store.docs.get(`tile_metadata/${tileId(1, 0, 0)}`)!.data;
    expect(Object.keys(metadata.pixels as object).sort()).toEqual(['0', '1']);
    expect(metadata).toMatchObject({ canvas_version: 1, tx: 0, ty: 0, region: regionId(0, 0) });
    // One read for the first batch only: the second batch used the cache.
    expect(store.reads).toHaveLength(2);
    expect(deltaDocs(store)).toHaveLength(2);
    expect(store.events.map((e) => e.applied)).toEqual([1, 1]);
  });

  it('batches what arrives within the window, and flushes at once at max_pending', async () => {
    const store = setup({}, { window_ms: 60_000, max_pending: 3 });
    const outcomes = await Promise.all([0, 1, 2].map((x) => store.shard.submit(pixel({ x, y: 0, color: 1 }))));
    expect(outcomes).toMatchObject(Array(3).fill({ type: 'applied' }));
    expect(store.events).toHaveLength(1);
    expect(store.events[0]).toMatchObject({ pixels: 3, tiles: 1, packets: 1, deltas: 1, queue_depth: 0 });
    expect(store.events[0].age_ms).toEqual({ p50: 1000, p95: 1000, max: 1000 });
  });

  it('reports how many pixels are still queued when a batch ends', async () => {
    const store = setup({}, { window_ms: 60_000, max_pending: 1 });
    await Promise.all([0, 1, 2].map((x) => store.shard.submit(pixel({ x, y: 0, color: 1 }))));
    expect(store.events.map((event) => event.queue_depth)).toEqual([2, 1, 0]);
  });

  it('lists the distinct correlation ids of a batch, up to 100, so that a stroke is traced to its write', async () => {
    const store = setup({}, { window_ms: 60_000, max_pending: 103 });
    const stroke = randomUUID();
    const others = Array.from({ length: 101 }, () => randomUUID());
    await Promise.all([
      store.shard.submit(pixel({ x: 0, y: 0, color: 1 }), { correlation_id: stroke }),
      store.shard.submit(pixel({ x: 1, y: 0, color: 1 }), { correlation_id: stroke }),
      ...others.map((id, x) => store.shard.submit(pixel({ x: x + 2, y: 0, color: 1 }), { correlation_id: id })),
    ]);
    expect(store.events).toHaveLength(1);
    expect(store.events[0].correlation_ids).toHaveLength(MAX_BATCH_CORRELATION_IDS);
    expect(store.events[0].correlation_ids.slice(0, 2)).toEqual([stroke, others[0]]);
    expect(store.events[0].correlation_ids_omitted).toBe(2);
    const plain = setup();
    await plain.shard.submit(pixel({ x: 0, y: 0, color: 1 }));
    expect(plain.events[0]).toMatchObject({ correlation_ids: [], correlation_ids_omitted: 0 });
  });

  it('keeps the most recent event of a pixel, in event order, and ignores replays', async () => {
    const store = setup({}, { window_ms: 60_000, max_pending: 3 });
    const newer = pixel({ x: 0, y: 0, color: 5 }, now - 100);
    const older = pixel({ x: 0, y: 0, color: 6 }, now - 200);
    const results = await Promise.all([newer, older, pixel({ x: 1, y: 0, color: 7 })].map((c) => store.shard.submit(c)));
    // Event order: the older one is applied first, then overwritten by the newer one.
    expect(results.map((r) => r.type)).toEqual(['applied', 'applied', 'applied']);
    expect(colors(store).slice(0, 2)).toEqual([5, 7]);
    const [, delta] = deltaDocs(store)[0];
    expect(decodeDelta(delta.data.pixels as Uint8Array).sort((p, q) => p.x - q.x)).toEqual([{ x: 0, y: 0, color: 5 }, { x: 1, y: 0, color: 7 }]);
    const late = createShardWriter(store.db, { now: () => now, window_ms: 1 });
    expect(await late.submit(older)).toMatchObject({ type: 'ignored' });
    expect(await late.submit(newer)).toMatchObject({ type: 'ignored' });
  });

  it('acknowledges refusals without writing; a future event is an error (503)', async () => {
    const store = setup({ paused: true });
    expect(await store.shard.submit(pixel({ x: 0, y: 0, color: 1 }))).toMatchObject({ type: 'rejected', reason: 'paused' });
    const sized = setup({ size: { width: 10_000, height: 10_000 } });
    expect(await sized.shard.submit(pixel({ x: 10_000, y: 0, color: 1 }))).toMatchObject({ type: 'rejected', reason: 'out_of_bounds' });
    expect(await sized.shard.submit(pixel({ x: 0, y: 0, color: 1 }, now - MAX_DRAW_AGE_MS - 1))).toMatchObject({ type: 'rejected', reason: 'expired' });
    await expect(sized.shard.submit(pixel({ x: 0, y: 0, color: 1 }, now + 60_000))).rejects.toMatchObject({ code: 'future_event' });
    expect(sized.events.at(-1)).toMatchObject({ failed: 1 });
    expect(sized.events.slice(0, 2).map((e) => e.rejected_reasons)).toEqual([{ out_of_bounds: 1 }, { expired: 1 }]);
    expect(sized.events.at(-1)!.age_ms).toBeNull();
    expect(deltaDocs(sized)).toHaveLength(0);
  });

  it('stamps each outcome with its batch time and canvas version, and an applied pixel with its region', async () => {
    const store = setup();
    expect(await store.shard.submit(pixel({ x: 1500, y: 3, color: 1 }))).toEqual({
      type: 'applied', region: regionId(1, 0), processed_at: new Date(now).toISOString(), canvas_version: 1,
    });
    const paused = setup({ paused: true, canvas_version: 4 });
    expect(await paused.shard.submit(pixel({ x: 0, y: 0, color: 1 }))).toEqual({
      type: 'rejected', reason: 'paused', processed_at: new Date(now).toISOString(), canvas_version: 4,
    });
  });

  it('records the most recent refusal of each user once per batch, and skips a missing user', async () => {
    const store = setup({ paused: true }, { window_ms: 60_000, max_pending: 3 });
    const uid = '123456789012345678';
    store.docs.set(`users/${uid}`, { data: { used_pixels: 2 }, time: Timestamp.fromMillis(9_999) });
    const older = pixel({ x: 0, y: 0, color: 1 }, now - 2000);
    const newer = pixel({ x: 1, y: 0, color: 1 }, now - 1000);
    const stranger = pixel({ x: 2, y: 0, color: 1 }, now - 1000, { author: { uid: '223456789012345678', name: 'Other' } });
    const outcomes = await Promise.all([store.shard.submit(newer), store.shard.submit(older), store.shard.submit(stranger)]);
    expect(outcomes.map((outcome) => outcome.type)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(store.docs.get(`users/${uid}`)!.data).toEqual({
      used_pixels: 2, updated_at: Timestamp.fromMillis(now),
      last_rejection: { event_id: newer.event_id, reason: 'paused', at: Timestamp.fromMillis(now) },
    });
    expect(store.docs.has('users/223456789012345678')).toBe(false);
    expect(store.events).toHaveLength(1);
    expect(store.events[0]).toMatchObject({ rejected: 3, rejection_writes: 1, failed: 0 });
  });

  it('fails every pixel of a batch when config/global is invalid', async () => {
    const store = setup({ canvas_version: 0 });
    await expect(store.shard.submit(pixel({ x: 0, y: 0, color: 1 }))).rejects.toMatchObject({ code: 'invalid_state' });
  });

  it('cuts one region into packets that fit a WriteBatch, and deltas at 500 pixels', async () => {
    // 256 tiles of region 0,0, one pixel each: 2 x 249 + 1 delta = 499 writes, then the rest.
    const store = setup({}, { window_ms: 60_000, max_pending: 256 });
    const commands = Array.from({ length: 256 }, (_, i) => pixel({ x: (i % 16) * 64, y: Math.floor(i / 16) * 64, color: 1 }));
    await Promise.all(commands.map((c) => store.shard.submit(c)));
    expect(store.events[0]).toMatchObject({ tiles: 256, packets: 2, deltas: 2 });
    expect(Math.max(...store.commits)).toBeLessThanOrEqual(500);
    const big = setup({}, { window_ms: 60_000, max_pending: 1001 });
    await Promise.all(Array.from({ length: 1001 }, (_, i) => big.shard.submit(pixel({ x: i % 64, y: Math.floor(i / 64), color: 2 }))));
    expect(deltaDocs(big).map(([, d]) => decodeDelta(d.data.pixels as Uint8Array, 500).length).sort()).toEqual([1, 500, 500]);
  });

  it('grows the bounds once, only when the batch extends them', async () => {
    const store = setup({ bounds: { min_x: 0, min_y: 0, max_x: 10, max_y: 10 } });
    await store.shard.submit(pixel({ x: 5, y: 5, color: 1 }));
    expect(store.docs.get('config/global')!.data.bounds).toEqual({ min_x: 0, min_y: 0, max_x: 10, max_y: 10 });
    await store.shard.submit(pixel({ x: 20, y: -3, color: 1 }));
    expect(store.docs.get('config/global')!.data.bounds).toEqual({ min_x: 0, min_y: -3, max_x: 20, max_y: 10 });
  });

  it('answers 503 when the bounds update fails, and grows them on the redelivery', async () => {
    const store = setup();
    const command = pixel({ x: 7, y: 8, color: 1 });
    // The tile commit succeeds, then the bounds transaction fails once.
    const original = store.db.runTransaction.bind(store.db);
    let fail = true;
    (store.db as unknown as { runTransaction: unknown }).runTransaction = async (...args: Parameters<typeof original>) => {
      if (fail) { fail = false; throw new Error('bounds unavailable'); }
      return original(...args);
    };
    await expect(store.shard.submit(command)).rejects.toThrow('bounds unavailable');
    expect(colors(store)[8 * 64 + 7]).toBe(1); // Written, not acknowledged.
    expect(await store.shard.submit(command)).toMatchObject({ type: 'ignored' });
    expect(store.docs.get('config/global')!.data.bounds).toEqual({ min_x: 7, min_y: 8, max_x: 7, max_y: 8 });
  });

  it('does not grow bounds of a canvas cleared meanwhile', async () => {
    const store = setup();
    await store.shard.submit(pixel({ x: 0, y: 0, color: 1 }));
    store.docs.get('config/global')!.data = { ...store.docs.get('config/global')!.data, canvas_version: 2, bounds: null };
    await store.shard.submit(pixel({ x: 50, y: 50, color: 1 }));
    expect(store.docs.get('config/global')!.data.bounds).toBeNull();
  });
});

describe('createShardWriter conflicts and failures', () => {
  it('a stale cache (another writer) conflicts, re-reads and retries', async () => {
    const store = setup();
    await store.shard.submit(pixel({ x: 0, y: 0, color: 1 }));
    store.touch(`tile_colors/${tileId(1, 0, 0)}`);
    expect(await store.shard.submit(pixel({ x: 1, y: 0, color: 2 }))).toMatchObject({ type: 'applied' });
    expect(store.events.at(-1)).toMatchObject({ conflicts: 1, tile_reads: 1 });
    expect(colors(store).slice(0, 2)).toEqual([1, 2]);
  });

  it('a tile created meanwhile (ALREADY_EXISTS) is retried as an update', async () => {
    const store = setup();
    const other = createShardWriter(store.db, { now: () => now, window_ms: 1 });
    const first = store.shard.submit(pixel({ x: 0, y: 0, color: 1 }));
    await other.submit(pixel({ x: 1, y: 0, color: 2 }));
    expect(await first).toMatchObject({ type: 'applied' });
    expect(colors(store).slice(0, 2)).toEqual([1, 2]);
  });

  it('outlasts a second instance: five conflicts in a row, then the pixel is written without a 503', async () => {
    const store = setup();
    store.failures.push(coded(9), coded(9), coded(9), coded(9), coded(9));
    expect(await store.shard.submit(pixel({ x: 0, y: 0, color: 1 }))).toMatchObject({ type: 'applied' });
    expect(store.events.at(-1)).toMatchObject({ applied: 1, failed: 0, conflicts: 5 });
  });

  it('pauses a random time, doubling up to a cap, before each retry', async () => {
    const pauses: number[] = [];
    const store = setup({}, { sleep: async (ms) => { pauses.push(ms); }, random: () => 0.999 });
    store.failures.push(...Array.from({ length: SHARD_COMMIT_ATTEMPTS }, () => coded(9)));
    await expect(store.shard.submit(pixel({ x: 0, y: 0, color: 1 }))).rejects.toMatchObject({ code: 9 });
    expect(pauses).toEqual([99, 199, 399, 499, 499, 499, 499]);
    expect(pauses.reduce((a, b) => a + b, 0)).toBeLessThan(3_000);
    expect(retryDelayMs(1, () => 0)).toBe(0);
    expect(retryDelayMs(20, () => 0.5)).toBe(SHARD_RETRY_MAX_MS / 2);
  });

  it('names the gRPC status of a failure, never its message', () => {
    expect([4, 6, 8, 9, 10, 13, 14].map((code) => failureReason(coded(code))))
      .toEqual(['deadline_exceeded', 'conflict', 'resource_exhausted', 'conflict', 'aborted', 'internal', 'unavailable']);
    expect(failureReason(new Error('secret detail'))).toBe('unknown');
    expect(failureReason(null)).toBe('unknown');
  });

  it('gives up after commit_attempts and answers 503 for the packet only', async () => {
    const store = setup({}, { commit_attempts: 2 });
    store.failures.push(coded(14), coded(14));
    await expect(store.shard.submit(pixel({ x: 0, y: 0, color: 1 }))).rejects.toMatchObject({ code: 14 });
    expect(store.events.at(-1)).toMatchObject({ failed: 1, conflicts: 0 });
    expect(await store.shard.submit(pixel({ x: 0, y: 0, color: 1 }))).toMatchObject({ type: 'applied' });
  });

  it('a corrupt tile fails its own pixels only, without retrying', async () => {
    const store = setup({}, { window_ms: 60_000, max_pending: 2 });
    store.docs.set(`tile_colors/${tileId(1, 0, 0)}`, { data: { canvas_version: 1, tx: 0, ty: 0, region: regionId(0, 0) }, time: Timestamp.fromMillis(9) });
    const results = await Promise.allSettled([pixel({ x: 0, y: 0, color: 1 }), pixel({ x: 64, y: 0, color: 1 })].map((c) => store.shard.submit(c)));
    expect(results[0]).toMatchObject({ status: 'rejected', reason: { code: 'invalid_state' } });
    expect(results[1]).toMatchObject({ status: 'fulfilled', value: { type: 'applied' } });
  });

  it('refuses a pixel that would bring the metadata document over its limit (tile_full)', async () => {
    // One empty tile is about 200 estimated bytes and one entry about 100: room for two.
    const store = setup({}, { max_metadata_bytes: 420 });
    const first = pixel({ x: 0, y: 0, color: 1 }, now - 300);
    expect(await store.shard.submit(first)).toMatchObject({ type: 'applied' });
    expect(await store.shard.submit(pixel({ x: 1, y: 0, color: 1 }))).toMatchObject({ type: 'applied' });
    expect(await store.shard.submit(pixel({ x: 2, y: 0, color: 1 }))).toMatchObject({ type: 'rejected', reason: 'tile_full' });
    // Replacing an entry by one of the same size does not grow the document.
    expect(await store.shard.submit(pixel({ x: 0, y: 0, color: 9 }, now - 200))).toMatchObject({ type: 'applied' });
    expect(colors(store).slice(0, 3)).toEqual([9, 1, 0]);
    expect(store.events.at(-2)).toMatchObject({ rejected: 1 });
  });
});

describe('createShardWriter cache', () => {
  it('evicts least recently used tiles above its byte budget and reads them again', async () => {
    const store = setup({}, { cache_bytes: 1 });
    await store.shard.submit(pixel({ x: 0, y: 0, color: 1 }));
    expect(store.shard.stats().cached_tiles).toBe(0);
    await store.shard.submit(pixel({ x: 1, y: 0, color: 2 }));
    expect(store.reads).toHaveLength(4);
    expect(colors(store).slice(0, 2)).toEqual([1, 2]);
  });

  it('reloads config/global after its TTL and clears the tiles of a cleared canvas', async () => {
    const store = setup({}, { config_ttl_ms: 1000 });
    await store.shard.submit(pixel({ x: 0, y: 0, color: 1 }));
    expect(store.shard.stats().cached_tiles).toBe(1);
    store.docs.get('config/global')!.data = { ...store.docs.get('config/global')!.data, canvas_version: 2 };
    store.setClock(now + 2000);
    await store.shard.submit(pixel({ x: 0, y: 0, color: 4 }, now + 1000));
    expect(store.docs.has(`tile_colors/${tileId(2, 0, 0)}`)).toBe(true);
    expect(store.shard.stats().cached_tiles).toBe(1);
  });

  it('an observability error never fails a pixel', async () => {
    const store = setup({}, { onBatch: () => { throw new Error('exporter down'); } });
    expect(await store.shard.submit(pixel({ x: 0, y: 0, color: 1 }))).toMatchObject({ type: 'applied' });
  });
});
