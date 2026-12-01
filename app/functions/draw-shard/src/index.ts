import type { HttpFunction } from '@google-cloud/functions-framework';
import { Firestore } from '@google-cloud/firestore';
import {
  DrawProcessingError, createShardWriter, drawShardOf, type ShardBatchEvent, type ShardWriter,
} from '@pixelwar/shared/drawing';
import { InvalidShardMessage, MAX_PUSH_BYTES, parseShardPush } from './message';

type Submit = ShardWriter['submit'];
interface Options {
  subscription?: string;
  /** Lazily created writer: one per instance, it owns the tile cache. */
  submit?: Submit;
  /** Step 3 (N shards): this service's index and the shard count, to check the routing. */
  shard?: { index: number; count: number };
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
    try {
      const message = parseShardPush(req.body, options.subscription);
      if (options.shard) {
        // A wrong attribute only costs speed (two writers on a zone), never data: the
        // lastUpdateTime preconditions protect the tiles. Warn and draw anyway.
        const { x, y } = message.command.pixels[0];
        const expected = String(drawShardOf(x, y, options.shard.count));
        if (message.shard !== String(options.shard.index) || expected !== message.shard) {
          log(write, { severity: 'WARNING', event_type: 'draw.shard.misrouted', message_id: message.message_id, correlation_id: message.correlation_id });
        }
      }
      await options.submit(message.command);
    } catch (error) {
      const invalid = error instanceof InvalidShardMessage || error instanceof DrawProcessingError && error.code === 'invalid_command';
      log(write, {
        severity: 'WARNING', event_type: invalid ? 'draw.shard.invalid' : 'draw.shard.failed',
        ...(error instanceof InvalidShardMessage ? { reason: error.reason } : {}),
        ...(error instanceof DrawProcessingError ? { reason: error.code } : {}),
      });
      res.status(invalid ? 400 : 503).json({ error: 'Draw processing unavailable.' }); return;
    } finally {
      open.value -= 1;
    }
    res.status(204).send();
  };
}

/** One line per batch: what docs/draw-throughput.md measures (no span per message). */
export function batchLogger(write: (line: string) => void, open: { value: number }) {
  return (event: ShardBatchEvent) => log(write, { severity: 'INFO', event_type: 'draw.shard.batch', open_requests: open.value, ...event });
}

/** No Firestore client before the first push: a probe or a refused request creates nothing. */
export function lazySubmit(create: () => ShardWriter): Submit {
  let writer: ShardWriter | undefined;
  return (command) => (writer ??= create()).submit(command);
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
export const handleDrawShard = createDrawShardHandler({
  subscription: process.env.PIXEL_DRAW_WEB_SUBSCRIPTION,
  submit: projectId ? lazySubmit(() => createShardWriter(new Firestore({ projectId }), { onBatch: batchLogger(stdout, requests) })) : undefined,
  shard: shardFromEnv(process.env),
  write: stdout,
  open: requests,
});
