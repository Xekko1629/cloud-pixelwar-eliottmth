import type { RunRecord } from './send';

// draw-shards experiment (plan of 01/12/2026): the draw-shard service logs one line per batch
// (draw.shard.batch), not one per pixel. This report reads those lines: throughput, latency
// (age of the pixels when their batch ended), batch sizes and durations, conflicts, and the
// concurrency in use (open_requests).

interface BatchLine {
  pixels: number; applied: number; ignored: number; rejected: number; failed: number;
  conflicts: number; batch_ms: number; open_requests: number; age_ms: { p50: number; p95: number; max: number } | null;
}

export interface ShardReport {
  started_at: string;
  published_pixels: number;
  batches: number;
  /** Settled = applied + ignored + rejected. Redeliveries are counted again (ignored). */
  pixels: { settled: number; applied: number; ignored: number; rejected: number; failed: number };
  first_batch_at: string | null;
  last_batch_at: string | null;
  /** From the run start to the last batch: what a user waits for. */
  drain_seconds: number | null;
  /** Applied pixels divided by drain_seconds (cold start included). */
  applied_per_second: number | null;
  /** Applied pixels between the first and the last batch end: the rate once the shard runs. */
  steady_applied_per_second: number | null;
  batch_size: { p50: number; max: number } | null;
  batch_ms: { p50: number; p95: number; max: number } | null;
  /** Highest per-batch p95 and max of the pixel ages: a bound, not an exact global p95. */
  age_seconds: { worst_batch_p95: number; max: number } | null;
  conflicts: number;
  max_open_requests: number;
  /** Per draw-shard-<i>: its instances, and how they coped (ADR-0018, limit 11). */
  shards: ShardServiceReport[];
}

export interface ShardServiceReport {
  service: string;
  /** Distinct Cloud Run instances that wrote batches (labels.instanceId). */
  instances: number;
  /** Seconds during which two instances or more wrote batches: the duplicate of limit 11. */
  overlap_seconds: number;
  applied: number;
  conflicts: number;
  /** draw.shard.failed lines (503, redelivered by Pub/Sub), by reason. */
  failed_requests: number;
  failure_reasons: Record<string, number>;
  /** Longest time without a batch between the first and the last one. */
  longest_pause_seconds: number;
  pauses_over_3s: number;
}

/** Seconds covered by two spans or more (spans in ms). */
export function overlapSeconds(spans: [number, number][]): number {
  const points = spans.flatMap(([from, to]) => [[from, 1], [to, -1]] as [number, number][]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let active = 0; let since = 0; let total = 0;
  for (const [at, change] of points) {
    if (active >= 2) total += at - since;
    active += change; since = at;
  }
  return round(total / 1000);
}

function serviceReports(entries: unknown[], started: number): ShardServiceReport[] {
  const services = new Map<string, { batches: { at: number; instance: string; applied: number; conflicts: number }[]; failed: string[] }>();
  for (const entry of entries) {
    const e = (entry ?? {}) as { timestamp?: string; jsonPayload?: Record<string, unknown>; labels?: Record<string, unknown>; resource?: { labels?: Record<string, unknown> } };
    const at = Date.parse(e.timestamp ?? '');
    const service = e.resource?.labels?.service_name;
    const type = e.jsonPayload?.event_type;
    if (typeof service !== 'string' || Number.isNaN(at) || at < started) continue;
    const current = services.get(service) ?? { batches: [], failed: [] };
    services.set(service, current);
    if (type === 'draw.shard.batch') {
      current.batches.push({
        at, instance: typeof e.labels?.instanceId === 'string' ? e.labels.instanceId : '?',
        applied: count(e.jsonPayload!.applied), conflicts: count(e.jsonPayload!.conflicts),
      });
    } else if (type === 'draw.shard.failed') {
      current.failed.push(typeof e.jsonPayload!.reason === 'string' ? e.jsonPayload!.reason : 'unknown');
    }
  }
  return [...services].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true })).map(([service, { batches, failed }]) => {
    batches.sort((a, b) => a.at - b.at);
    const spans = new Map<string, [number, number]>();
    for (const b of batches) {
      const span = spans.get(b.instance);
      spans.set(b.instance, span ? [span[0], b.at] : [b.at, b.at]);
    }
    const pauses = batches.slice(1).map((b, i) => (b.at - batches[i].at) / 1000);
    const reasons: Record<string, number> = {};
    for (const reason of failed) reasons[reason] = (reasons[reason] ?? 0) + 1;
    return {
      service, instances: spans.size, overlap_seconds: overlapSeconds([...spans.values()]),
      applied: batches.reduce((n, b) => n + b.applied, 0), conflicts: batches.reduce((n, b) => n + b.conflicts, 0),
      failed_requests: failed.length, failure_reasons: reasons,
      longest_pause_seconds: round(pauses.reduce((m, p) => Math.max(m, p), 0)), pauses_over_3s: pauses.filter((p) => p > 3).length,
    };
  });
}

const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;
const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

export function summarizeShard(run: RunRecord, entries: unknown[]): ShardReport {
  const started = Date.parse(run.started_at);
  const batches: (BatchLine & { at: number })[] = [];
  for (const entry of entries) {
    const { timestamp, jsonPayload: p } = (entry ?? {}) as { timestamp?: string; jsonPayload?: Record<string, unknown> };
    const at = Date.parse(timestamp ?? '');
    if (p?.event_type !== 'draw.shard.batch' || Number.isNaN(at) || at < started) continue;
    const age = p.age_ms as BatchLine['age_ms'];
    batches.push({
      at, pixels: count(p.pixels), applied: count(p.applied), ignored: count(p.ignored), rejected: count(p.rejected),
      failed: count(p.failed), conflicts: count(p.conflicts), batch_ms: count(p.batch_ms), open_requests: count(p.open_requests),
      age_ms: age && typeof age === 'object' ? { p50: count(age.p50), p95: count(age.p95), max: count(age.max) } : null,
    });
  }
  batches.sort((a, b) => a.at - b.at);
  const sum = (field: 'applied' | 'ignored' | 'rejected' | 'failed' | 'conflicts') => batches.reduce((n, b) => n + b[field], 0);
  const applied = sum('applied');
  const first = batches[0]?.at;
  const last = batches.at(-1)?.at;
  const drain = last === undefined ? null : (last - started) / 1000;
  const sizes = batches.map((b) => b.pixels).sort((a, b) => a - b);
  const durations = batches.map((b) => b.batch_ms).sort((a, b) => a - b);
  const ages = batches.flatMap((b) => (b.age_ms ? [b.age_ms] : []));
  return {
    started_at: run.started_at,
    published_pixels: run.results.reduce((n, s) => n + s.event_ids.length, 0),
    batches: batches.length,
    pixels: { settled: applied + sum('ignored') + sum('rejected'), applied, ignored: sum('ignored'), rejected: sum('rejected'), failed: sum('failed') },
    first_batch_at: first === undefined ? null : new Date(first).toISOString(),
    last_batch_at: last === undefined ? null : new Date(last).toISOString(),
    drain_seconds: drain === null ? null : round(drain),
    applied_per_second: drain ? round(applied / drain) : null,
    // The first batch's pixels were applied before `first`: only the later ones count.
    steady_applied_per_second: batches.length > 1 && last! > first! ? round((applied - batches[0].applied) / ((last! - first!) / 1000)) : null,
    batch_size: sizes.length ? { p50: quantile(sizes, 0.5), max: sizes.at(-1)! } : null,
    batch_ms: durations.length ? { p50: quantile(durations, 0.5), p95: quantile(durations, 0.95), max: durations.at(-1)! } : null,
    age_seconds: ages.length
      ? { worst_batch_p95: round(Math.max(...ages.map((a) => a.p95)) / 1000), max: round(Math.max(...ages.map((a) => a.max)) / 1000) }
      : null,
    conflicts: sum('conflicts'),
    max_open_requests: batches.reduce((n, b) => Math.max(n, b.open_requests), 0),
    shards: serviceReports(entries, started),
  };
}

/** Logging filter for the run: the batches and failures of every draw-shard-<i> since its start. */
export function shardLogFilter(run: RunRecord): string {
  return [
    'resource.type="cloud_run_revision"', 'resource.labels.service_name=~"^draw-shard-"',
    'jsonPayload.event_type=~"^draw.shard.(batch|failed)$"', `timestamp>="${run.started_at}"`,
  ].join(' AND ');
}
