import type { HttpFunction } from '@google-cloud/functions-framework';
import { Firestore } from '@google-cloud/firestore';
import {
  DrawProcessingError, createShardWriter, drawShardOf, failureReason, resultEvent, shardResult, type DrawResult, type ShardBatchEvent, type ShardWriter,
} from '@pixelwar/shared/drawing';
import { createResultMetrics } from '@pixelwar/shared/observability/function';
import { InvalidShardMessage, MAX_PUSH_BYTES, parseShardPush } from './message';
import { createResultPublisher, type PublishResult } from './publisher';

type Submit = ShardWriter['submit'];
interface Options {
  subscription?: string;
  /** Lazily created writer: one per instance, it owns the tile cache. */
  submit?: Submit;
  /** Step 3 (N shards): this service's index and the shard count, to check the routing. */
  shard?: { index: number; count: number };
  /** Discord pixels (ADR-0018): the application they must come from, and their result topics. */
  applicationId?: string;
  publish?: PublishResult;
  /** Every settled pixel as a draw result: pixelwar.draw.result_* (Grafana). */
  record?: (result: DrawResult) => void;
  write?: (line: string) => void;
  /** Requests waiting for their batch right now (the Cloud Run concurrency in use). */
  open?: { value: number };
}

const log = (write: (line: string) => void, fields: Record<string, unknown>) => {
  try { write(`${JSON.stringify({ function: 'draw-shard', ...fields })}\n`); } catch { /* Logs never fail a pixel. */ }
};

export function createDrawShardHandler(options: Options): HttpFunction {
  const write = options.write ?? ((line: string) => { process.stdout.write(line); });
  const open = options.open ?? { value: 0 };
  return async (req, res): Promise<void> => {
    if (!options.subscription || !/^projects\/[a-z][a-z0-9-]+\/subscriptions\/[a-zA-Z][a-zA-Z0-9._~+%-]{2,254}$/.test(options.subscription) || !options.submit) {
      res.status(503).json({ error: 'Draw shard unavailable.' }); return;
    }
    if (req.path !== '/') { res.status(404).json({ error: 'Not found.' }); return; }
    if (req.method !== 'POST') { res.set('Allow', 'POST').status(405).json({ error: 'Method not allowed.' }); return; }
    if (!Buffer.isBuffer(req.rawBody) || req.rawBody.length > MAX_PUSH_BYTES) {
      res.status(413).json({ error: 'Invalid push body size.' }); return;
    }
    open.value += 1;
    let correlationId: string | undefined;
    try {
      const message = parseShardPush(req.body, options.subscription, options.applicationId);
      correlationId = message.correlation_id;
      if (options.shard) {
        // A wrong attribute only costs speed (two writers on a zone), never data: the
        // lastUpdateTime preconditions protect the tiles. Warn and draw anyway.
        for (const [index, command] of message.commands.entries()) {
          const { x, y } = command.pixels[0]!;
          const expected = String(drawShardOf(x, y, options.shard.count));
          if (message.shard !== String(options.shard.index) || expected !== message.shard) {
            log(write, { severity: 'WARNING', event_type: 'draw.shard.misrouted', message_id: message.message_id,
              correlation_id: message.correlations[index] });
          }
        }
      }
      // A prototype batch can mix valid and out-of-bounds pixels. Refuse only the invalid ones
      // (Pub/Sub would redeliver them forever); a storage failure still 503s the whole batch,
      // and the redelivery ignores the pixels already written.
      const outcomes = await Promise.allSettled(message.commands.map((command, index) =>
        options.submit!(command, { correlation_id: message.correlations[index]! })));
      const failures: number[] = [];
      for (const [index, outcome] of outcomes.entries()) {
        if (outcome.status === 'rejected') {
          const error = outcome.reason;
          if (message.commands.length > 1 && error instanceof DrawProcessingError && error.code === 'invalid_command') {
            log(write, { severity: 'WARNING', event_type: 'draw.shard.invalid', message_id: message.message_id,
              correlation_id: message.correlations[index], reason: error.code });
          } else failures.push(index);
        }
      }
      if (failures.length > 0) {
        const index = failures[0]!;
        correlationId = message.correlations[index];
        throw (outcomes[index] as PromiseRejectedResult).reason;
      }
      for (const [index, outcome] of outcomes.entries()) {
        if (outcome.status !== 'fulfilled') continue;
        const command = message.commands[index]!;
        const result = shardResult(command, outcome.value);
        try { options.record?.(result); } catch { /* Metrics never fail a pixel. */ }
        if (message.discord) {
          // The notifier answers the interaction from this event. A failed publication is a 503:
          // the redelivered pixel is then ignored, and its answer says so (ADR-0018).
          if (!options.publish) throw new Error('Result publisher unavailable');
          const event = resultEvent(result, command, message.correlations[index]!, message.discord);
          await options.publish(event, { correlation_id: message.correlations[index]!, traceparent: message.traceparent });
          log(write, { severity: 'INFO', event_type: 'draw.shard.result_published', event_id: event.event_id,
            correlation_id: message.correlations[index]!, message_id: message.message_id, result_type: event.type });
        }
      }
    } catch (error) {
      const invalid = error instanceof InvalidShardMessage || error instanceof DrawProcessingError && error.code === 'invalid_command';
      log(write, {
        severity: 'WARNING', event_type: invalid ? 'draw.shard.invalid' : 'draw.shard.failed',
        ...(correlationId ? { correlation_id: correlationId } : {}),
        ...(error instanceof InvalidShardMessage ? { reason: error.reason } : {}),
        ...(error instanceof DrawProcessingError ? { reason: error.code } : {}),
        // A Firestore failure says which one (conflict between two instances, quota, timeout...).
        ...(!(error instanceof InvalidShardMessage) && !(error instanceof DrawProcessingError) ? { reason: failureReason(error) } : {}),
      });
      res.status(invalid ? 400 : 503).json({ error: 'Draw processing unavailable.' }); return;
    } finally {
      open.value -= 1;
    }
    res.status(204).send();
  };
}

/**
 * One line per batch: what docs/draw-throughput.md measures (no span per message). Then the
 * metrics of the batch are exported (at most every 10 s), while its requests hold the CPU.
 */
export function batchLogger(write: (line: string) => void, open: { value: number }, flush?: () => Promise<void>) {
  return (event: ShardBatchEvent) => {
    log(write, { severity: 'INFO', event_type: 'draw.shard.batch', open_requests: open.value, ...event });
    void flush?.().catch(() => { /* Logged by the telemetry itself. */ });
  };
}

/** No Firestore client before the first push: a probe or a refused request creates nothing. */
export function lazySubmit(create: () => ShardWriter): Submit {
  let writer: ShardWriter | undefined;
  // Forward the trace too: without it the batch line loses the web correlation ids.
  return (command, trace) => (writer ??= create()).submit(command, trace);
}

export function shardFromEnv(env: NodeJS.ProcessEnv): Options['shard'] {
  if (env.DRAW_SHARD_INDEX === undefined || env.DRAW_SHARDS === undefined) return undefined;
  const index = Number(env.DRAW_SHARD_INDEX); const count = Number(env.DRAW_SHARDS);
  if (!Number.isSafeInteger(count) || count < 1 || count > 64 || !Number.isSafeInteger(index) || index < 0 || index >= count) return undefined;
  return { index, count };
}

const projectId = process.env.GOOGLE_CLOUD_PROJECT;
const stdout = (line: string) => { process.stdout.write(line); };
const requests = { value: 0 };
const metrics = createResultMetrics('draw-shard', { writeLog: stdout });
export const handleDrawShard = createDrawShardHandler({
  subscription: process.env.PIXEL_DRAW_WEB_SUBSCRIPTION,
  submit: projectId ? lazySubmit(() => createShardWriter(new Firestore({ projectId }), {
    onBatch: batchLogger(stdout, requests, metrics.flush),
  })) : undefined,
  shard: shardFromEnv(process.env),
  applicationId: process.env.DISCORD_APPLICATION_ID,
  publish: projectId ? createResultPublisher(projectId, {
    'pixel-processed': process.env.PIXEL_PROCESSED_TOPIC, 'pixel-rejected': process.env.PIXEL_REJECTED_TOPIC,
  }) : undefined,
  record: metrics.record,
  write: stdout,
  open: requests,
});
