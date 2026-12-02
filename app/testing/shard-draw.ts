import type { Firestore } from '@google-cloud/firestore';
import { createQuotaReservation, createShardWriter, shardResult, type DrawCommand, type DrawResult } from '@pixelwar/shared/drawing';

/**
 * Test helper: draws a command as production does since ADR-0018. The quota-reserver logic
 * reserves its pixels first (reservation_id = event_id, ADR-0017); the granted ones, the first
 * of the stroke, go one pixel per event through the draw-shards writer. The outcomes are summed
 * like a single result. Nothing granted: pixel-rejected (paused or rate_limit).
 */
export async function shardDraw(db: Firestore, options: { root: string; now: () => number }, command: DrawCommand): Promise<DrawResult> {
  const reservation = await createQuotaReservation(db, options)({
    reservation_id: command.event_id, uid: command.author.uid, pixel_count: command.pixels.length,
  });
  if (reservation.granted === 0) {
    return {
      schema_version: 1, result_id: `draw-result:${command.event_id}`, event_id: command.event_id, occurred_at: command.occurred_at,
      processed_at: new Date(options.now()).toISOString(), source: command.source, uid: command.author.uid,
      canvas_version: reservation.canvas_version ?? 1, type: 'pixel-rejected', requested_pixels: command.pixels.length,
      applied_pixels: 0, ignored_pixels: 0, regions: [], reason: reservation.reason === 'paused' ? 'paused' : 'rate_limit',
    };
  }
  const writer = createShardWriter(db, { ...options, window_ms: 1 });
  const results = await Promise.all(command.pixels.slice(0, reservation.granted).map((pixel, index) => {
    const single = { ...command, pixels: [pixel], event_id: index === 0 ? command.event_id : crypto.randomUUID() };
    return writer.submit(single).then((outcome) => shardResult(single, outcome));
  }));
  const applied = results.reduce((sum, result) => sum + result.applied_pixels, 0);
  const ignored = results.reduce((sum, result) => sum + result.ignored_pixels, 0);
  if (applied + ignored === 0) return { ...results[0], requested_pixels: command.pixels.length };
  return {
    ...results[0], type: 'pixel-processed', requested_pixels: command.pixels.length, applied_pixels: applied, ignored_pixels: ignored,
    regions: [...new Set(results.flatMap((result) => result.regions))].sort(), reason: undefined,
  };
}
