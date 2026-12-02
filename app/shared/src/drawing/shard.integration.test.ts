import { randomUUID } from 'node:crypto';
import { Firestore, Timestamp } from '@google-cloud/firestore';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { testProjectId } from '../../../testing/emulator-environment';
import { compareEvents, decodeDelta, locatePixel, tileId, type DrawPixel } from '../grid';
import type { DrawCommand } from './command';
import { createGroupDrawProcessor } from './group';
import { createShardWriter, type ShardBatchEvent, type ShardOptions } from './shard';

const db = new Firestore({ projectId: testProjectId });
const roots: string[] = [];
let root: string;
const ref = (path: string) => db.doc(`${root}/${path}`);

const now = Date.parse('2026-12-01T10:00:30.000Z');
const pixel = (p: DrawPixel, time = now - Math.floor(Math.random() * 5000), event_id: string = randomUUID()): DrawCommand => ({
  event_id, occurred_at: new Date(time).toISOString(), source: 'web',
  author: { uid: '123456789012345678', name: 'Test user' }, pixels: [p],
});
const writer = (events: ShardBatchEvent[] = [], options: ShardOptions = {}) =>
  createShardWriter(db, { root, now: () => now, window_ms: 20, onBatch: (e) => events.push(e), ...options });
const colorsOf = async (tx: number, ty: number) => [...(await ref(`tile_colors/${tileId(1, tx, ty)}`).get()).get('colors') as Buffer];
const deltas = async () => (await db.collection(`${root}/deltas`).get()).docs;

beforeEach(async () => {
  root = `shard_tests/${randomUUID()}`;
  roots.push(root);
  await ref('config/global').set({ paused: false, canvas_version: 1, size: null, bounds: null, default_limit_per_minute: 20 });
});
afterAll(async () => {
  try { for (const path of roots) await db.recursiveDelete(db.doc(path)); }
  finally { await db.terminate(); }
});

// draw-shards rests on these four behaviours: without them, the two-instance test proves
// nothing (plan 2026-12-01, point 2). They are checked first, on the emulator itself.
describe('Firestore emulator guarantees used by draw-shards', () => {
  it('refuses an update whose lastUpdateTime precondition is stale (FAILED_PRECONDITION)', async () => {
    const doc = ref('tile_colors/probe');
    const first = await doc.create({ value: 1 });
    await doc.update({ value: 2 }); // Another writer: the cached time is now stale.
    await expect(doc.update({ value: 3 }, { lastUpdateTime: first.writeTime })).rejects.toMatchObject({ code: 9 });
    expect((await doc.get()).get('value')).toBe(2);
  });

  it('accepts an update whose lastUpdateTime matches, and returns the new update time', async () => {
    const doc = ref('tile_colors/probe');
    const first = await doc.create({ value: 1 });
    const second = await doc.update({ value: 2 }, { lastUpdateTime: first.writeTime });
    const snapshot = await doc.get();
    expect(snapshot.get('value')).toBe(2);
    expect(snapshot.updateTime!.isEqual(second.writeTime)).toBe(true);
    expect(second.writeTime.isEqual(first.writeTime)).toBe(false);
  });

  it('fails a whole WriteBatch when one precondition fails: nothing is written', async () => {
    const colors = ref('tile_colors/probe');
    const metadata = ref('tile_metadata/probe');
    const colorsTime = (await colors.create({ value: 1 })).writeTime;
    const metadataTime = (await metadata.create({ value: 1 })).writeTime;
    await metadata.update({ value: 2 });
    const batch = db.batch();
    batch.update(colors, { value: 3 }, { lastUpdateTime: colorsTime });
    batch.update(metadata, { value: 3 }, { lastUpdateTime: metadataTime });
    batch.create(ref('deltas/probe'), { at: Timestamp.now() });
    await expect(batch.commit()).rejects.toMatchObject({ code: 9 });
    expect((await colors.get()).get('value')).toBe(1);
    expect((await ref('deltas/probe').get()).exists).toBe(false);
  });

  it('refuses to create a tile that another writer created first (ALREADY_EXISTS)', async () => {
    await ref('tile_colors/probe').create({ value: 1 });
    const batch = db.batch();
    batch.create(ref('tile_colors/probe'), { value: 2 });
    await expect(batch.commit()).rejects.toMatchObject({ code: 6 });
    expect((await ref('tile_colors/probe').get()).get('value')).toBe(1);
  });
});

describe('draw-shards writer on the Firestore emulator', () => {
  it('writes a batch: tiles, deltas of at most 500 pixels, bounds; no processed_events', async () => {
    const events: ShardBatchEvent[] = [];
    // 1 200 pixels of one region over 3 tiles, sent as one batch: one packet, three delta chunks.
    const shard = writer(events, { max_pending: 1200, window_ms: 60_000 });
    const stroke = Array.from({ length: 1200 }, (_, i) => pixel({ x: i % 192, y: Math.floor(i / 192), color: 1 + (i % 16) }));
    const outcomes = await Promise.all(stroke.map((command) => shard.submit(command)));
    expect(outcomes.every((outcome) => outcome.type === 'applied')).toBe(true);
    const docs = await deltas();
    expect(docs.length).toBe(3);
    const decoded = docs.flatMap((doc) => decodeDelta(doc.get('pixels'), 500));
    expect(decoded.length).toBe(1200);
    expect(docs.map((doc) => doc.id.slice(-1)).sort()).toEqual(['0', '1', '2']);
    for (const doc of docs) expect(doc.id.startsWith(`v1_${doc.get('event_id')}_${doc.get('region')}_`)).toBe(true);
    expect(events).toHaveLength(1);
    expect((await colorsOf(1, 0)).slice(0, 3)).toEqual([1 + (64 % 16), 1 + (65 % 16), 1 + (66 % 16)]);
    expect((await ref('config/global').get()).get('bounds')).toEqual({ min_x: 0, min_y: 0, max_x: 191, max_y: 6 });
    expect((await db.collection(`${root}/processed_events`).get()).size).toBe(0);
    expect(events.reduce((sum, e) => sum + e.applied, 0)).toBe(1200);
  });

  it('ignores a redelivered pixel and an older one: no second delta, the newest colour stays', async () => {
    const shard = writer();
    const first = pixel({ x: 5, y: 5, color: 3 }, now - 1000);
    expect(await shard.submit(first)).toMatchObject({ type: 'applied' });
    expect(await shard.submit(first)).toMatchObject({ type: 'ignored' });
    expect(await shard.submit(pixel({ x: 5, y: 5, color: 9 }, now - 2000))).toMatchObject({ type: 'ignored' });
    // A new instance (empty cache) reads the tile and still ignores the replay.
    expect(await writer().submit(first)).toMatchObject({ type: 'ignored' });
    expect((await colorsOf(0, 0))[5 * 64 + 5]).toBe(3);
    expect((await deltas()).length).toBe(1);
  });

  it('replaying a whole batch already written changes nothing: no write, no duplicate delta', async () => {
    // 300 pixels over 2 tiles of one region, as one batch; then the same 300 messages again
    // (Pub/Sub redelivery), to the same instance and to a fresh one (restart, empty cache).
    const batch = Array.from({ length: 300 }, (_, i) => pixel({ x: i % 100, y: Math.floor(i / 100), color: 1 + (i % 16) }));
    const options = { max_pending: 300, window_ms: 60_000 };
    const shard = writer([], options);
    expect((await Promise.all(batch.map((c) => shard.submit(c)))).every((o) => o.type === 'applied')).toBe(true);
    const snapshot = async () => Promise.all([0, 1].flatMap((tx) => [`tile_colors/${tileId(1, tx, 0)}`, `tile_metadata/${tileId(1, tx, 0)}`])
      .map(async (path) => { const doc = await ref(path).get(); return { path, time: doc.updateTime!.toMillis(), data: JSON.stringify(doc.data()) }; }));
    const before = await snapshot();
    const deltasBefore = (await deltas()).map((doc) => doc.id).sort();
    for (const replayer of [shard, writer([], options)]) {
      const events: ShardBatchEvent[] = [];
      const again = createShardWriter(db, { root, now: () => now, ...options, onBatch: (e) => events.push(e) });
      for (const target of [replayer, again]) {
        expect((await Promise.all(batch.map((c) => target.submit(c)))).every((o) => o.type === 'ignored')).toBe(true);
      }
      expect(events[0]).toMatchObject({ applied: 0, ignored: 300, deltas: 0 });
    }
    expect(await snapshot()).toEqual(before);
    expect((await deltas()).map((doc) => doc.id).sort()).toEqual(deltasBefore);
  });

  it('two instances on the same tile: a stale cache conflicts, re-reads, and loses no pixel', async () => {
    const a: ShardBatchEvent[] = []; const b: ShardBatchEvent[] = [];
    const shardA = writer(a); const shardB = writer(b);
    // Both instances cache the tile, then A writes: B's cached update times are now stale.
    await shardA.submit(pixel({ x: 0, y: 0, color: 1 }));
    await shardB.submit(pixel({ x: 1, y: 0, color: 2 }));
    await shardA.submit(pixel({ x: 2, y: 0, color: 3 }));
    expect(await shardB.submit(pixel({ x: 3, y: 0, color: 4 }))).toMatchObject({ type: 'applied' });
    expect(b.reduce((sum, e) => sum + e.conflicts, 0)).toBeGreaterThanOrEqual(1);
    expect((await colorsOf(0, 0)).slice(0, 5)).toEqual([1, 2, 3, 4, 0]);
  });

  it('two instances writing the same pixels at once converge to the most recent event of each pixel', async () => {
    const shards = [writer(), writer()];
    const commands = Array.from({ length: 400 }, (_, i) => pixel({ x: i % 16, y: 0, color: 1 + (i % 16) }, now - Math.floor(Math.random() * 10_000)));
    const outcomes = await Promise.allSettled(commands.map((command, i) => shards[i % 2].submit(command)));
    // A pixel may get a 503 after its retries (Pub/Sub would redeliver it): replay those.
    const failed = commands.filter((_, i) => outcomes[i].status === 'rejected');
    for (const command of failed) await shards[0].submit(command);
    const expected = new Map<number, DrawCommand>();
    for (const command of commands) {
      const x = command.pixels[0].x;
      const best = expected.get(x);
      if (!best || compareEvents(command, best) > 0) expected.set(x, command);
    }
    const colors = await colorsOf(0, 0);
    for (const [x, command] of expected) expect(colors[x]).toBe(command.pixels[0].color);
    const metadata = (await ref(`tile_metadata/${tileId(1, 0, 0)}`).get()).get('pixels');
    for (const [x, command] of expected) expect(Buffer.from(metadata[String(locatePixel(x, 0).index)].eid).toString('hex')).toBe(command.event_id.replaceAll('-', ''));
  });

  it('two instances creating the same new tile: one creates, the other retries as an update', async () => {
    const b: ShardBatchEvent[] = [];
    const results = await Promise.all([writer().submit(pixel({ x: 70, y: 0, color: 5 })), writer(b).submit(pixel({ x: 71, y: 0, color: 6 }))]);
    expect(results).toMatchObject([{ type: 'applied' }, { type: 'applied' }]);
    expect((await colorsOf(1, 0)).slice(6, 8)).toEqual([5, 6]);
  });

  it('writes tiles that the existing draw path reads and extends (same documents)', async () => {
    await writer().submit(pixel({ x: 0, y: 0, color: 4 }, now - 5000));
    const group = createGroupDrawProcessor(db, { root, now: () => now, reserved_sources: ['web'] });
    const [result] = await group([pixel({ x: 1, y: 0, color: 7 })]);
    expect(result.type).toBe('pixel-processed');
    // And back: the shard reads the tile the transaction wrote.
    expect(await writer().submit(pixel({ x: 2, y: 0, color: 8 }))).toMatchObject({ type: 'applied' });
    expect((await colorsOf(0, 0)).slice(0, 3)).toEqual([4, 7, 8]);
  });

  it('acknowledges refusals without writing: pause and bounds', async () => {
    await ref('config/global').update({ paused: true });
    expect(await writer().submit(pixel({ x: 0, y: 0, color: 1 }))).toMatchObject({ type: 'rejected', reason: 'paused' });
    await ref('config/global').update({ paused: false, size: { width: 10_000, height: 10_000 } });
    expect(await writer().submit(pixel({ x: 20_000, y: 0, color: 1 }))).toMatchObject({ type: 'rejected', reason: 'out_of_bounds' });
    expect((await db.collection(`${root}/tile_colors`).get()).size).toBe(0);
  });
});
