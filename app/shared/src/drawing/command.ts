import { Timestamp } from '@google-cloud/firestore';
import {
  DEFAULT_MAX_BATCH_PIXELS, canonicalEventId, createPixelMetadata, groupPixelsByTile,
  parseOccurredAt, type DrawPixel, type PixelMetadata, type RateLimitDecision,
} from '../grid';

export const DAY_MS = 86_400_000;
export const MAX_DRAW_AGE_MS = 14 * DAY_MS;
export const RESULT_RETENTION_MS = 15 * DAY_MS;
export const MAX_FUTURE_SKEW_MS = 5_000;

export interface DrawCommand {
  event_id: string;
  occurred_at: string;
  source: 'web' | 'discord';
  author: { uid: string; name: string };
  pixels: readonly DrawPixel[];
}
export interface DrawResult {
  schema_version: 1;
  result_id: string;
  event_id: string;
  occurred_at: string;
  processed_at: string;
  source: 'web' | 'discord';
  uid: string;
  canvas_version: number;
  type: 'pixel-processed' | 'pixel-rejected';
  requested_pixels: number;
  applied_pixels: number;
  ignored_pixels: number;
  regions: string[];
  reason?: 'expired' | 'paused' | 'out_of_bounds' | 'batch_budget_exceeded' | 'rate_limit' | 'tile_full';
  quota?: RateLimitDecision;
}
export class DrawProcessingError extends Error {
  readonly code: 'invalid_command' | 'invalid_state' | 'invalid_clock' | 'event_id_conflict' | 'future_event';
  constructor(code: DrawProcessingError['code'], message: string) {
    super(message);
    this.name = 'DrawProcessingError';
    this.code = code;
  }
}

export interface DrawOptions {
  /** Optional document root for isolated tenants/tests, e.g. draw_tests/<uuid>. */
  root?: string;
  now?: () => number;
  max_pixels?: number;
  delta_ttl_ms?: number;
}

export function drawOptions(options: DrawOptions) {
  const result = {
    root: options.root ?? '', now: options.now ?? Date.now,
    max_pixels: options.max_pixels ?? DEFAULT_MAX_BATCH_PIXELS,
    delta_ttl_ms: options.delta_ttl_ms ?? 3_600_000,
  };
  for (const value of [result.max_pixels, result.delta_ttl_ms]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Draw budgets and TTL must be positive safe integers');
  }
  if (result.root && !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+)*$/.test(result.root)) {
    throw new Error('root must be an empty string or a safe Firestore document path');
  }
  return result;
}

export function prepareDraw(command: DrawCommand, maxPixels: number) {
  try {
    const event_id = canonicalEventId(command.event_id);
    const occurred_ms = parseOccurredAt(command.occurred_at);
    if (!['web', 'discord'].includes(command.source) || !Array.isArray(command.pixels)) throw new Error('Invalid source or pixels');
    const metadata = createPixelMetadata(command.author, { event_id, occurred_at: command.occurred_at }, Timestamp.fromMillis);
    // Validate bounds/palette/duplicates and take copies before any asynchronous work.
    const pixels = [...groupPixelsByTile(command.pixels, 1, maxPixels).values()]
      .flatMap((tile) => tile.pixels).sort((a, b) => a.x - b.x || a.y - b.y);
    const stable: DrawCommand = {
      event_id, occurred_at: command.occurred_at, source: command.source,
      author: { uid: command.author.uid, name: command.author.name }, pixels,
    };
    return { ...stable, occurred_ms, metadata };
  } catch {
    throw new DrawProcessingError('invalid_command', 'Malformed draw command; quarantine instead of partially drawing');
  }
}
export type PreparedDraw = ReturnType<typeof prepareDraw>;

export function processingTime(clock: () => number, deltaTtl: number): number {
  const now = clock();
  try {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error();
    Timestamp.fromMillis(now + Math.max(RESULT_RETENTION_MS, deltaTtl));
  } catch {
    throw new DrawProcessingError('invalid_clock', 'Worker time and retention must fit Firestore timestamps');
  }
  return now;
}

export function assertNotFuture(command: PreparedDraw, now: number): void {
  if (command.occurred_ms > now + MAX_FUTURE_SKEW_MS) {
    throw new DrawProcessingError('future_event', 'Draw timestamp exceeds worker clock tolerance');
  }
}

export function firestorePixel(metadata: PixelMetadata): PixelMetadata {
  return { ...metadata, eid: Buffer.from(metadata.eid) };
}
