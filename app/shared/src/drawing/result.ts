import { createHash } from 'node:crypto';
import type { DiscordContext, DrawResultEvent } from '../events';
import type { DrawCommand, DrawResult } from './command';
import type { ShardOutcome } from './shard';

/** Canonical UUIDv8 for a namespace + key. No clock/randomness on retries. */
export function stableId(namespace: string, key: string): string {
  const bytes = createHash('sha256').update(`${namespace}:${key}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Id of the result event of a command: stable, so that a redelivery republishes the same event. */
export const resultEventId = (commandId: string): string => stableId('pixelwar:draw-result:v1', commandId);

/**
 * pixel-processed / pixel-rejected event of one command (ARCH-03), as the discord-notifier
 * validates it: published by the draw shards for Discord pixels, and by the command-worker for a quota refusal.
 */
export function resultEvent(result: DrawResult, command: DrawCommand, correlationId: string, discord?: DiscordContext): DrawResultEvent {
  return {
    schema_version: 1, type: result.type,
    event_id: resultEventId(result.event_id),
    correlation_id: correlationId, occurred_at: result.processed_at, source: result.source,
    actor: { uid: result.uid, name: command.author.name },
    payload: { result, ...(discord ? { discord: { ...discord } } : {}) },
  };
}

/**
 * DrawResult of one pixel settled by a shard (one event = one pixel, ADR-0014). Without
 * processed_events, a redelivery after the commit settles as "ignored": the Discord answer then
 * says 0 applied, 1 ignored (ADR-0018, known limit).
 */
export function shardResult(command: DrawCommand, outcome: ShardOutcome): DrawResult {
  const base: DrawResult = {
    schema_version: 1, result_id: `draw-result:${command.event_id}`,
    event_id: command.event_id, occurred_at: command.occurred_at,
    processed_at: outcome.processed_at, source: command.source, uid: command.author.uid,
    canvas_version: outcome.canvas_version, type: 'pixel-processed',
    requested_pixels: 1, applied_pixels: 0, ignored_pixels: 0, regions: [],
  };
  if (outcome.type === 'rejected') return { ...base, type: 'pixel-rejected', reason: outcome.reason };
  if (outcome.type === 'applied') return { ...base, applied_pixels: 1, regions: [outcome.region] };
  return { ...base, ignored_pixels: 1 };
}
