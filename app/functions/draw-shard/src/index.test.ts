import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { http } from '@google-cloud/functions-framework';
import { getTestServer } from '@google-cloud/functions-framework/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DrawProcessingError, drawShardOf, type ShardBatchEvent, type ShardWriter } from '@pixelwar/shared/drawing';
import { webDrawEvent } from '../../../testing/draw-worker-fixtures';
import { batchLogger, createDrawShardHandler, lazySubmit, shardFromEnv } from './index';

const subscription = 'projects/demo-pixelwar-test/subscriptions/draw-shard';
const push = (event: unknown = webDrawEvent(), attributes: Record<string, string> = {}) => ({
  subscription,
  message: { messageId: '123', data: Buffer.from(JSON.stringify(event)).toString('base64'), attributes: {
    correlation_id: webDrawEvent().correlation_id, traceparent: `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`, ...attributes,
  } },
});

const submit = vi.fn<ShardWriter['submit']>(async () => ({ type: 'applied' }));
const lines: string[] = [];
const open = { value: 0 };
let server: Server;
let url: string;
beforeAll(async () => {
  http('draw-shard-test', createDrawShardHandler({ subscription, submit, write: (line) => lines.push(line), open }));
  http('draw-shard-routed', createDrawShardHandler({ subscription, submit, write: (line) => lines.push(line), shard: { index: 1, count: 4 } }));
  http('draw-shard-unconfigured', createDrawShardHandler({ subscription: 'nope', submit }));
  server = getTestServer('draw-shard-test');
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});
const send = (body: unknown, target = url) => fetch(`${target}/`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
const serve = async (name: string) => {
  const other = getTestServer(name);
  other.listen(0, '127.0.0.1'); await once(other, 'listening');
  return { server: other, url: `http://127.0.0.1:${(other.address() as AddressInfo).port}` };
};

describe('draw-shard handler', () => {
  it('acknowledges (204) only after the writer settled the pixel', async () => {
    let release!: () => void;
    submit.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ type: 'ignored' }); }));
    const pending = send(push());
    await vi.waitFor(() => expect(open.value).toBe(1));
    release();
    const response = await pending;
    expect(response.status).toBe(204);
    expect(open.value).toBe(0);
    expect(submit.mock.calls.at(-1)?.[0]).toMatchObject({ source: 'web', pixels: [{ x: 0, y: 0, color: 2 }] });
  });
  it('answers 400 to an invalid message or command, 503 to a write failure, without leaking errors', async () => {
    expect((await send({ ...push(), subscription: 'projects/demo-pixelwar-test/subscriptions/other' })).status).toBe(400);
    submit.mockRejectedValueOnce(new DrawProcessingError('invalid_command', 'synthetic-secret'));
    const invalid = await send(push());
    expect(invalid.status).toBe(400); expect(await invalid.text()).not.toContain('synthetic-secret');
    submit.mockRejectedValueOnce(Object.assign(new Error('synthetic-secret'), { code: 9 }));
    expect((await send(push())).status).toBe(503);
    expect(lines.join('')).not.toContain('synthetic-secret');
    expect(lines.slice(-3).map((line) => JSON.parse(line).event_type)).toEqual(['draw.shard.invalid', 'draw.shard.invalid', 'draw.shard.failed']);
  });
  it('restricts the path, method and body size', async () => {
    expect((await fetch(`${url}/other`, { signal: AbortSignal.timeout(3000) })).status).toBe(404);
    const response = await fetch(`${url}/`, { signal: AbortSignal.timeout(3000) });
    expect(response.status).toBe(405); expect(response.headers.get('allow')).toBe('POST');
    expect((await send({ ...push(), padding: 'x'.repeat(17_000) })).status).toBe(413);
  });
  it('is unavailable (503) without a valid subscription', async () => {
    const other = await serve('draw-shard-unconfigured');
    try { expect((await send(push(), other.url)).status).toBe(503); }
    finally { other.server.close(); }
  });
  it('step 3: warns on a misrouted pixel but still draws it', async () => {
    const other = await serve('draw-shard-routed');
    try {
      const event = webDrawEvent();
      const right = String(drawShardOf(0, 0, 4));
      lines.length = 0;
      expect((await send(push(event, { shard: right === '1' ? '1' : '2' }), other.url)).status).toBe(204);
      expect((await send(push(event), other.url)).status).toBe(204);
      const warnings = lines.map((line) => JSON.parse(line)).filter((line) => line.event_type === 'draw.shard.misrouted');
      expect(warnings.length).toBe(right === '1' ? 1 : 2);
    } finally { other.server.close(); }
  });
});

describe('draw-shard wiring', () => {
  it('logs one line per batch with the open requests', () => {
    const out: string[] = [];
    batchLogger((line) => out.push(line), { value: 7 })({ pixels: 3, applied: 3 } as ShardBatchEvent);
    expect(JSON.parse(out[0])).toMatchObject({ function: 'draw-shard', severity: 'INFO', event_type: 'draw.shard.batch', open_requests: 7, pixels: 3 });
    expect(() => batchLogger(() => { throw new Error('stdout closed'); }, { value: 0 })({} as ShardBatchEvent)).not.toThrow();
  });
  it('creates the writer once, on the first pixel', async () => {
    const writer = { submit: vi.fn(async () => ({ type: 'applied' as const })), stats: vi.fn() } as unknown as ShardWriter;
    const create = vi.fn(() => writer);
    const lazy = lazySubmit(create);
    expect(create).not.toHaveBeenCalled();
    await lazy(webDrawEvent() as never); await lazy(webDrawEvent() as never);
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('reads the routing check from the environment, only when complete and valid', () => {
    expect(shardFromEnv({})).toBeUndefined();
    expect(shardFromEnv({ DRAW_SHARD_INDEX: '1' })).toBeUndefined();
    expect(shardFromEnv({ DRAW_SHARD_INDEX: '1', DRAW_SHARDS: '4' })).toEqual({ index: 1, count: 4 });
    expect(shardFromEnv({ DRAW_SHARD_INDEX: '4', DRAW_SHARDS: '4' })).toBeUndefined();
    expect(shardFromEnv({ DRAW_SHARD_INDEX: '0', DRAW_SHARDS: '65' })).toBeUndefined();
  });
});
