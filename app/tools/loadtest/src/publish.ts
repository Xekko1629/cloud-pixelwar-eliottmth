import { randomBytes } from 'node:crypto';
import { PubSub } from '@google-cloud/pubsub';
import { MAX_DRAW_SHARDS, drawShardOf } from '@pixelwar/shared/grid';
import { webDrawEvents, type WebDrawEvent } from '../../../functions/web-proxy/src/request';
import type { RunRecord, StrokeOutcome } from './send';

// Multi-account load of the draw-worker (docs/draw-throughput.md): synthetic web pixels
// published straight on pixel-draw, as the web-proxy would after its quota reservation.
// The web-proxy, the OAuth session and the quota-reserver are bypassed: this measures the
// draw-worker and Firestore only. Dev only, run by a person with their own gcloud identity.

/** The only project this tool publishes to: never prd. */
export const LOAD_PROJECT = 'cloud-pixelwar-dev';
export const LOAD_TOPIC = 'pixel-draw';
/** pixel-draw-web: the draw-shards experiment (one owner per zone, web pixels only). */
export const LOAD_TOPICS = ['pixel-draw', 'pixel-draw-web'] as const;
export type LoadTopic = typeof LOAD_TOPICS[number];
export const MAX_ACCOUNTS = 100_000;
/** All accounts together: the events are built in memory (about 80 MB) and their ids saved in the run file. */
export const MAX_TOTAL_PIXELS = 200_000;
/**
 * 20 000: the "one account, one block" scenario of the draw-shards experiment (as 40 strokes
 * of 500 pixels through the web-proxy). A real browser stroke stays at 500 pixels.
 */
export const MAX_PIXELS_PER_ACCOUNT = 20_000;
export const MAX_RATE = 2000;
/** Synthetic uids 900000000000000001 to 900000000000100000: valid snowflakes, far from real Discord ids. */
export const LOAD_UID_PREFIX = '900000000000';
const pad = (account: number) => String(account + 1).padStart(6, '0');
const ROW = 20; // Pixels per row of an account's stroke.

export interface PublishSettings {
  project: string;
  accounts: number;
  pixels: number;
  /** Pixels per second, all accounts together. */
  rate: number;
  x: number;
  y: number;
  /** Distance between two accounts' zones, in pixels (64: one tile each). */
  spread: number;
  /** Default pixel-draw. */
  topic?: LoadTopic;
  /** pixel-draw-web only (required there): the shard count, for the `shard` attribute. */
  shards?: number;
}

export function validatePublishSettings(settings: PublishSettings): void {
  if (settings.project !== LOAD_PROJECT) throw new Error(`--project must be ${LOAD_PROJECT}.`);
  const bounded = (value: number, min: number, max: number) => Number.isSafeInteger(value) && value >= min && value <= max;
  if (!bounded(settings.accounts, 1, MAX_ACCOUNTS)) throw new Error(`--accounts must be between 1 and ${MAX_ACCOUNTS}.`);
  if (!bounded(settings.pixels, 1, MAX_PIXELS_PER_ACCOUNT)) throw new Error(`--pixels must be between 1 and ${MAX_PIXELS_PER_ACCOUNT}.`);
  if (settings.accounts * settings.pixels > MAX_TOTAL_PIXELS) throw new Error(`--accounts x --pixels must be at most ${MAX_TOTAL_PIXELS}.`);
  if (!bounded(settings.rate, 1, MAX_RATE)) throw new Error(`--rate must be between 1 and ${MAX_RATE}.`);
  if (!bounded(settings.spread, ROW, 100_000)) throw new Error(`--spread must be between ${ROW} and 100000.`);
  if (!Number.isSafeInteger(settings.x) || !Number.isSafeInteger(settings.y)) throw new Error('--x and --y must be integers.');
  if (settings.topic !== undefined && !LOAD_TOPICS.includes(settings.topic)) throw new Error(`--topic must be one of ${LOAD_TOPICS.join(', ')}.`);
  if (settings.topic === 'pixel-draw-web' ? !bounded(settings.shards ?? Number.NaN, 1, MAX_DRAW_SHARDS) : settings.shards !== undefined) {
    throw new Error(`--shards (1 to ${MAX_DRAW_SHARDS}) is required with --topic pixel-draw-web, and only there.`);
  }
}

export const loadUid = (account: number) => `${LOAD_UID_PREFIX}${pad(account)}`;

/** Accounts on a square grid, `spread` pixels apart; each one paints rows of 20 pixels in its zone. */
export function accountStrokes(settings: PublishSettings, nowMs: number, newId?: () => string) {
  const side = Math.ceil(Math.sqrt(settings.accounts));
  return Array.from({ length: settings.accounts }, (_, account) => {
    const zone = { x: settings.x + (account % side) * settings.spread, y: settings.y + Math.floor(account / side) * settings.spread };
    const pixels = Array.from({ length: settings.pixels }, (_, i) => ({
      x: zone.x + (i % ROW), y: zone.y + Math.floor(i / ROW), color: 1 + ((account + i) % 16),
    }));
    return webDrawEvents(pixels, { uid: loadUid(account), name: `load-${pad(account)}` }, nowMs, newId);
  });
}

/** Round robin over the accounts: every instance sees a mix of users, as with real browsers. */
export function interleave<T>(lists: T[][]): T[] {
  const result: T[] = [];
  for (let i = 0; result.length < lists.reduce((n, list) => n + list.length, 0); i++) {
    for (const list of lists) if (i < list.length) result.push(list[i]);
  }
  return result;
}

/** W3C traceparent of a new sampled trace, as the web-proxy telemetry would produce. */
export const newTraceparent = () => `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;

export type PublishOne = (event: WebDrawEvent, attributes: Record<string, string>) => Promise<unknown>;

export function createLoadPublisher(project: string, client?: PubSub, topicName: LoadTopic = LOAD_TOPIC, shards?: number): PublishOne {
  if (project !== LOAD_PROJECT) throw new Error(`--project must be ${LOAD_PROJECT}.`);
  if (!LOAD_TOPICS.includes(topicName)) throw new Error(`--topic must be one of ${LOAD_TOPICS.join(', ')}.`);
  const topic = (client ?? new PubSub({ projectId: project })).topic(topicName, {
    batching: { maxMessages: 100, maxMilliseconds: 10 },
  });
  // As the web-proxy does for pixel-draw-web: the subscriptions of the shards filter on it.
  return (event, attributes) => {
    const [pixel] = event.payload.pixels;
    return topic.publishMessage({
      data: Buffer.from(JSON.stringify(event)),
      attributes: shards ? { ...attributes, shard: String(drawShardOf(pixel.x, pixel.y, shards)) } : attributes,
    });
  };
}

export interface PublishDeps {
  publish: PublishOne;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Publishes every account's stroke at `rate` pixels per second, in slices of 100 ms. One
 * outcome per account: 202 when all its pixels are published (same meaning as an accepted
 * stroke of `loadtest send`, so that `loadtest report` reads both), else 0.
 */
export async function publishAccounts(settings: PublishSettings, deps: PublishDeps): Promise<RunRecord> {
  validatePublishSettings(settings);
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const started = now();
  const strokes = accountStrokes(settings, started);
  const owner = new Map<string, number>();
  strokes.forEach((stroke, account) => { for (const event of stroke.events) owner.set(event.event_id, account); });
  const failed = new Set<number>();
  const published: string[][] = strokes.map(() => []);
  // Per account, when its first pixel left: the latency of the report starts there, not at the run start.
  const firstAt: (number | undefined)[] = strokes.map(() => undefined);
  const slice = Math.max(1, Math.round(settings.rate / 10));
  const events = interleave(strokes.map((stroke) => stroke.events));
  for (let index = 0; index < events.length; index += slice) {
    const tick = now();
    await Promise.all(events.slice(index, index + slice).map(async (event) => {
      const account = owner.get(event.event_id)!;
      firstAt[account] ??= tick;
      try {
        await deps.publish(event, { correlation_id: event.correlation_id, traceparent: newTraceparent() });
        published[account].push(event.event_id);
      } catch { failed.add(account); } // Never the SDK error: it may carry the message.
    }));
    const wait = 100 - (now() - tick);
    if (wait > 0 && index + slice < events.length) await sleep(wait);
  }
  const results: StrokeOutcome[] = strokes.map((stroke, account) => ({
    index: account, status: failed.has(account) ? 0 : 202, sent_at: new Date(firstAt[account] ?? started).toISOString(),
    duration_ms: now() - (firstAt[account] ?? started), correlation_id: stroke.correlation_id, event_ids: published[account],
    ...(failed.has(account) ? { error: 'publish_failed' } : {}),
  }));
  return {
    schema_version: 1, started_at: new Date(started).toISOString(), finished_at: new Date(now()).toISOString(),
    strokes: settings.accounts, pixels_per_stroke: settings.pixels, origin: { x: settings.x, y: settings.y }, results,
  };
}
