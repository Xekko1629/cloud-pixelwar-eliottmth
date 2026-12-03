import { describe, expect, it } from 'vitest';
import type { RunRecord } from './send';
import { overlapSeconds, shardLogFilter, summarizeShard } from './shard-report';

const run: RunRecord = {
  schema_version: 1, started_at: '2026-12-03T10:00:00.000Z', finished_at: '2026-12-03T10:00:05.000Z',
  strokes: 1, pixels_per_stroke: 3, origin: { x: 0, y: 0 },
  results: [{ index: 0, status: 202, sent_at: '2026-12-03T10:00:00.000Z', duration_ms: 10, correlation_id: 'c', event_ids: ['a', 'b', 'c'] }],
};
const line = (at: string, fields: Record<string, unknown>) => ({ timestamp: at, jsonPayload: { event_type: 'draw.shard.batch', ...fields } });

describe('summarizeShard', () => {
  it('sums the batches of the run and derives the rates', () => {
    const report = summarizeShard(run, [
      line('2026-12-03T10:00:01.000Z', { pixels: 1000, applied: 1000, ignored: 0, rejected: 0, failed: 0, conflicts: 0, batch_ms: 300, open_requests: 900, age_ms: { p50: 400, p95: 900, max: 1000 } }),
      line('2026-12-03T10:00:02.000Z', { pixels: 2000, applied: 1990, ignored: 5, rejected: 5, failed: 2, conflicts: 1, batch_ms: 500, open_requests: 1000, age_ms: { p50: 500, p95: 1500, max: 2000 } }),
      line('2026-12-03T09:59:00.000Z', { pixels: 50, applied: 50 }), // Before the run.
      { timestamp: '2026-12-03T10:00:03.000Z', jsonPayload: { event_type: 'draw.shard.failed' } },
      null,
    ]);
    expect(report).toMatchObject({
      published_pixels: 3, batches: 2,
      pixels: { settled: 3000, applied: 2990, ignored: 5, rejected: 5, failed: 2 },
      drain_seconds: 2, applied_per_second: 1495, steady_applied_per_second: 1990,
      batch_size: { p50: 1000, max: 2000 }, batch_ms: { p50: 300, p95: 500, max: 500 },
      age_seconds: { worst_batch_p95: 1.5, max: 2 }, conflicts: 1, max_open_requests: 1000,
      first_batch_at: '2026-12-03T10:00:01.000Z', last_batch_at: '2026-12-03T10:00:02.000Z',
    });
  });
  it('shows, per shard, a second instance writing at the same time and how it coped', () => {
    const at = (s: number) => new Date(Date.parse(run.started_at) + s * 1000).toISOString();
    const batch = (service: string, instance: string, s: number, fields: Record<string, unknown> = {}) => ({
      timestamp: at(s), resource: { labels: { service_name: service } }, labels: { instanceId: instance },
      jsonPayload: { event_type: 'draw.shard.batch', applied: 100, conflicts: 0, ...fields },
    });
    const report = summarizeShard(run, [
      batch('draw-shard-10', 'a', 1), batch('draw-shard-10', 'a', 2),
      batch('draw-shard-6', 'a', 1), batch('draw-shard-6', 'b', 2, { conflicts: 3 }), batch('draw-shard-6', 'a', 5),
      batch('draw-shard-6', 'b', 6), batch('draw-shard-6', 'a', 12),
      { timestamp: at(4), resource: { labels: { service_name: 'draw-shard-6' } }, jsonPayload: { event_type: 'draw.shard.failed', reason: 'conflict' } },
      { timestamp: at(4), resource: { labels: { service_name: 'draw-shard-6' } }, jsonPayload: { event_type: 'draw.shard.failed' } },
    ]);
    expect(report.shards.map((s) => s.service)).toEqual(['draw-shard-6', 'draw-shard-10']);
    expect(report.shards[0]).toEqual({
      service: 'draw-shard-6', instances: 2, overlap_seconds: 4, applied: 500, conflicts: 3,
      failed_requests: 2, failure_reasons: { conflict: 1, unknown: 1 }, longest_pause_seconds: 6, pauses_over_3s: 1,
    });
    expect(report.shards[1]).toMatchObject({ instances: 1, overlap_seconds: 0, failed_requests: 0, pauses_over_3s: 0 });
  });
  it('measures the time covered by two spans or more', () => {
    expect(overlapSeconds([])).toBe(0);
    expect(overlapSeconds([[0, 10_000]])).toBe(0);
    expect(overlapSeconds([[0, 10_000], [4_000, 6_000], [5_000, 20_000]])).toBe(6);
  });
  it('reports nothing measured without batches', () => {
    expect(summarizeShard(run, [])).toMatchObject({
      batches: 0, drain_seconds: null, applied_per_second: null, steady_applied_per_second: null,
      batch_size: null, batch_ms: null, age_seconds: null, max_open_requests: 0,
    });
  });
  it('filters the draw-shard batch logs of the run', () => {
    expect(shardLogFilter(run)).toBe('resource.type="cloud_run_revision" AND resource.labels.service_name=~"^draw-shard-" AND jsonPayload.event_type=~"^draw.shard.(batch|failed)$" AND timestamp>="2026-12-03T10:00:00.000Z"');
  });
});
