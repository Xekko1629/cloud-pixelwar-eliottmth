import { execFile } from 'node:child_process';
import { MAX_DRAW_SHARDS, REGION_SIDE, drawShardOf } from '@pixelwar/shared/grid';
import { webDrawEvents } from '../../../functions/web-proxy/src/request';
import { LOAD_PROJECT, MAX_PIXELS_PER_ACCOUNT, MAX_TOTAL_PIXELS, loadUid, newTraceparent, type PublishOne } from './publish';
import type { RunRecord, StrokeOutcome } from './send';

// Cold burst (ADR-0018, limit 11): every draw shard is hit at once, while it has no instance,
// by a burst of pixels published as fast as possible. Cloud Run sometimes starts a second
// instance of a shard in that case, despite max_instances = 1 (seen once in 13 cold starts on
// 02/12): this run makes it likely, so that `shard-report` can show how the shards cope.
// Dev only, like `publish`: synthetic accounts, straight on pixel-draw-web.

/** A shard with no batch for this long has scaled to zero (Cloud Run idle timeout ≈ 15 min). */
export const COLD_IDLE_MINUTES = 15;
/** Publications awaited together: enough to burst, bounded for the client's memory. */
export const BURST_CHUNK = 2_000;
const ROW = 20;

export interface ColdBurstSettings {
  project: string;
  /** draw_shard_count of the environment: every shard gets its own region. */
  shards: number;
  /** Pixels per shard. */
  pixels: number;
  /** Where the search for regions starts (any pixel of the first region). */
  x: number;
  y: number;
}

export function validateColdBurstSettings(settings: ColdBurstSettings): void {
  if (settings.project !== LOAD_PROJECT) throw new Error(`--project must be ${LOAD_PROJECT}.`);
  const bounded = (value: number, min: number, max: number) => Number.isSafeInteger(value) && value >= min && value <= max;
  if (!bounded(settings.shards, 1, MAX_DRAW_SHARDS)) throw new Error(`--shards must be between 1 and ${MAX_DRAW_SHARDS}.`);
  if (!bounded(settings.pixels, 1, MAX_PIXELS_PER_ACCOUNT)) throw new Error(`--pixels must be between 1 and ${MAX_PIXELS_PER_ACCOUNT}.`);
  if (settings.shards * settings.pixels > MAX_TOTAL_PIXELS) throw new Error(`--shards x --pixels must be at most ${MAX_TOTAL_PIXELS}.`);
  if (!Number.isSafeInteger(settings.x) || !Number.isSafeInteger(settings.y)) throw new Error('--x and --y must be integers.');
}

/**
 * One region per shard: the regions of the row of (x, y), going right, until every shard has
 * one. Returns the top-left pixel of each, indexed by shard.
 */
export function shardRegions(settings: Pick<ColdBurstSettings, 'shards' | 'x' | 'y'>): { x: number; y: number }[] {
  const found = new Map<number, { x: number; y: number }>();
  const rx = Math.floor(settings.x / REGION_SIDE);
  const top = Math.floor(settings.y / REGION_SIDE) * REGION_SIDE;
  for (let step = 0; found.size < settings.shards; step++) {
    if (step > 100_000) throw new Error('--shards: no region found for every shard.');
    const left = (rx + step) * REGION_SIDE;
    const shard = drawShardOf(left, top, settings.shards);
    if (!found.has(shard)) found.set(shard, { x: left, y: top });
  }
  return Array.from({ length: settings.shards }, (_, shard) => found.get(shard)!);
}

/** One synthetic account per shard, painting rows of 20 pixels from the corner of its region. */
export function coldBurstStrokes(settings: ColdBurstSettings, nowMs: number, newId?: () => string) {
  return shardRegions(settings).map((corner, shard) => {
    const pixels = Array.from({ length: settings.pixels }, (_, i) => ({
      x: corner.x + (i % ROW), y: corner.y + Math.floor(i / ROW), color: 1 + ((shard + i) % 16),
    }));
    return webDrawEvents(pixels, { uid: loadUid(shard), name: `burst-${String(shard).padStart(2, '0')}` }, nowMs, newId);
  });
}

/** Logging filter: any batch of a draw shard in the last COLD_IDLE_MINUTES. */
export function recentBatchFilter(nowMs: number): string {
  return [
    'resource.type="cloud_run_revision"', 'resource.labels.service_name=~"^draw-shard-"',
    'jsonPayload.event_type="draw.shard.batch"',
    `timestamp>="${new Date(nowMs - COLD_IDLE_MINUTES * 60_000).toISOString()}"`,
  ].join(' AND ');
}

/** Shards with a batch in the last COLD_IDLE_MINUTES, read with the operator's gcloud (read only). */
export type ActiveShards = (project: string, nowMs: number) => Promise<string[]>;

export const gcloudActiveShards: ActiveShards = (project, nowMs) => new Promise((resolve, reject) => {
  // No shell: the filter is one argument. Only service names are printed.
  execFile('gcloud', [
    'logging', 'read', recentBatchFilter(nowMs), `--project=${project}`, '--limit=200',
    '--format=value(resource.labels.service_name)',
  ], { timeout: 120_000 }, (error, stdout) => {
    if (error) { reject(new Error('--project: could not read the draw-shard logs with gcloud.')); return; }
    resolve([...new Set(stdout.split('\n').map((line) => line.trim()).filter(Boolean))].sort());
  });
});

export interface ColdBurstDeps {
  publish: PublishOne;
  active: ActiveShards;
  now?: () => number;
}

/**
 * Checks that no shard ran in the last minutes, then publishes every pixel of every shard
 * without pacing, BURST_CHUNK at a time. One outcome per shard, as `publish` does per account.
 */
export async function coldBurst(settings: ColdBurstSettings, deps: ColdBurstDeps): Promise<RunRecord> {
  validateColdBurstSettings(settings);
  const now = deps.now ?? Date.now;
  const warm = await deps.active(settings.project, now());
  if (warm.length) {
    throw new Error(`--shards: not cold, ${warm.join(', ')} wrote in the last ${COLD_IDLE_MINUTES} minutes; try again later.`);
  }
  const started = now();
  const strokes = coldBurstStrokes(settings, started);
  const failed = new Set<number>();
  const published: string[][] = strokes.map(() => []);
  // Shard after shard inside each chunk, so that every shard is hit from the first chunk on.
  const events = strokes.flatMap((stroke, shard) => stroke.events.map((event, index) => ({ event, shard, index })))
    .sort((a, b) => a.index - b.index || a.shard - b.shard);
  for (let start = 0; start < events.length; start += BURST_CHUNK) {
    await Promise.all(events.slice(start, start + BURST_CHUNK).map(async ({ event, shard }) => {
      try {
        await deps.publish(event, { correlation_id: event.correlation_id, traceparent: newTraceparent() });
        published[shard].push(event.event_id);
      } catch { failed.add(shard); } // Never the SDK error: it may carry the message.
    }));
  }
  const finished = now();
  const results: StrokeOutcome[] = strokes.map((stroke, shard) => ({
    index: shard, status: failed.has(shard) ? 0 : 202, sent_at: new Date(started).toISOString(),
    duration_ms: finished - started, correlation_id: stroke.correlation_id, event_ids: published[shard],
    ...(failed.has(shard) ? { error: 'publish_failed' } : {}),
  }));
  const first = shardRegions(settings)[0];
  return {
    schema_version: 1, started_at: new Date(started).toISOString(), finished_at: new Date(finished).toISOString(),
    strokes: settings.shards, pixels_per_stroke: settings.pixels, origin: first, results,
  };
}
