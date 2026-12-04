import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { http } from '@google-cloud/functions-framework';
import { getTestServer } from '@google-cloud/functions-framework/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DrawProcessingError, drawShardOf, resultEventId, type DrawResult, type ShardBatchEvent, type ShardWriter } from '@pixelwar/shared/drawing';
import type { DrawResultEvent } from '@pixelwar/shared/events';
import { drawNow, discordDrawEvent, webDrawEvent } from '../../../testing/draw-fixtures';
import { testApplication } from '../../../testing/discord-proxy-fixtures';
import { webDrawEvents } from '../../web-proxy/src/request';
import { batchLogger, createDrawShardHandler, lazySubmit, shardFromEnv } from './index';

const subscription = 'projects/demo-pixelwar-test/subscriptions/draw-shard';
const traceparent = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
const push = (event: { correlation_id: string } = webDrawEvent(), attributes: Record<string, string> = {}) => ({
  subscription,
  message: { messageId: '123', data: Buffer.from(JSON.stringify(event)).toString('base64'), attributes: {
    correlation_id: event.correlation_id, traceparent, ...attributes,
  } },
});
const stamp = { processed_at: '2026-11-19T10:00:31.000Z', canvas_version: 1 };

const submit = vi.fn<ShardWriter['submit']>(async () => ({ type: 'applied', region: '0_0', ...stamp }));
const publish = vi.fn(async (_event: DrawResultEvent, _attributes: unknown) => 'ok');
const recorded: DrawResult[] = [];
const lines: string[] = [];
const open = { value: 0 };
let server: Server;
let url: string;
beforeAll(async () => {
  http('draw-shard-test', createDrawShardHandler({
    subscription, submit, write: (line) => lines.push(line), open, applicationId: testApplication, publish,
    record: (result) => { recorded.push(result); },
  }));
  http('draw-shard-no-publisher', createDrawShardHandler({ subscription, submit, applicationId: testApplication, write: () => {} }));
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
    submit.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({ type: 'ignored', ...stamp }); }));
    const pending = send(push());
    await vi.waitFor(() => expect(open.value).toBe(1));
    release();
    const response = await pending;
    expect(response.status).toBe(204);
    expect(open.value).toBe(0);
    expect(submit.mock.calls.at(-1)?.[0]).toMatchObject({ source: 'web', pixels: [{ x: 0, y: 0, color: 2 }] });
    // The correlation id goes to the batch line (subject §4: a web stroke traced to its write).
    expect(submit.mock.calls.at(-1)?.[1]).toEqual({ correlation_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(recorded.at(-1)).toMatchObject({ type: 'pixel-processed', source: 'web', ignored_pixels: 1 });
    expect(publish).not.toHaveBeenCalled(); // A web pixel has no result event.
  });
  it('submits every event of a prototype batch and acknowledges once', async () => {
    const { events } = webDrawEvents([{ x: 1, y: 2, color: 3 }, { x: 4, y: 5, color: 6 }],
      { uid: '423456789012345678', name: 'Synthetic user' }, drawNow);
    const batch = { schema_version: 1 as const, type: 'pixel-draw-batch' as const, events };
    const body = { subscription, message: { messageId: '123', data: Buffer.from(JSON.stringify(batch)).toString('base64'),
      attributes: { correlation_id: events[0]!.correlation_id, traceparent } } };
    submit.mockClear();
    expect((await send(body)).status).toBe(204);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls.map(([command]) => command.pixels[0])).toEqual([{ x: 1, y: 2, color: 3 }, { x: 4, y: 5, color: 6 }]);
    expect(submit.mock.calls.map(([, trace]) => trace?.correlation_id)).toEqual(events.map((event) => event.correlation_id));
  });
  it('refuses only the invalid pixels of a prototype batch, then acknowledges the valid ones', async () => {
    const { events } = webDrawEvents([{ x: 1, y: 2, color: 3 }, { x: 4, y: 5, color: 6 }],
      { uid: '423456789012345678', name: 'Synthetic user' }, drawNow);
    const batch = { schema_version: 1 as const, type: 'pixel-draw-batch' as const, events };
    const body = { subscription, message: { messageId: '123', data: Buffer.from(JSON.stringify(batch)).toString('base64'),
      attributes: { correlation_id: events[0]!.correlation_id, traceparent } } };
    submit.mockClear();
    lines.length = 0;
    submit.mockImplementationOnce(async () => { throw new DrawProcessingError('invalid_command', 'synthetic-secret'); });
    expect((await send(body)).status).toBe(204);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(lines.map((line) => JSON.parse(line)).filter((line) => line.event_type === 'draw.shard.invalid')).toHaveLength(1);
    expect(lines.join('')).not.toContain('synthetic-secret');
  });
  it('publishes the result of a Discord pixel after it settled, then acknowledges', async () => {
    const event = discordDrawEvent();
    submit.mockResolvedValueOnce({ type: 'rejected', reason: 'tile_full', ...stamp });
    expect((await send(push(event))).status).toBe(204);
    const [published, attributes] = publish.mock.calls.at(-1)!;
    expect(attributes).toEqual({ correlation_id: event.correlation_id, traceparent });
    expect(published).toMatchObject({
      type: 'pixel-rejected', event_id: resultEventId(event.event_id), occurred_at: stamp.processed_at, source: 'discord',
      payload: { result: { type: 'pixel-rejected', reason: 'tile_full', requested_pixels: 1 }, discord: event.source === 'discord' ? event.payload.discord : {} },
    });
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ event_type: 'draw.shard.result_published', result_type: 'pixel-rejected' });
    expect(lines.at(-1)).not.toContain('interaction_token');
  });
  it('answers 503 when the result of a Discord pixel cannot be published', async () => {
    publish.mockRejectedValueOnce(new Error('synthetic-outage'));
    expect((await send(push(discordDrawEvent()))).status).toBe(503);
    const other = await serve('draw-shard-no-publisher');
    try { expect((await send(push(discordDrawEvent()), other.url)).status).toBe(503); }
    finally { other.server.close(); }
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
    // A failure of a parsed message keeps its correlation id; an unparsed one has none.
    expect(JSON.parse(lines.at(-1)!).correlation_id).toMatch(/^[0-9a-f-]{36}$/);
    // The write failure says what failed (here a conflict with another instance), not the message.
    expect(JSON.parse(lines.at(-1)!).reason).toBe('conflict');
    expect(JSON.parse(lines.at(-2)!).reason).toBe('invalid_command');
    expect(JSON.parse(lines.at(-3)!)).not.toHaveProperty('correlation_id');
  });
  it('restricts the path, method and body size', async () => {
    expect((await fetch(`${url}/other`, { signal: AbortSignal.timeout(3000) })).status).toBe(404);
    const response = await fetch(`${url}/`, { signal: AbortSignal.timeout(3000) });
    expect(response.status).toBe(405); expect(response.headers.get('allow')).toBe('POST');
    expect((await send({ ...push(), padding: 'x'.repeat(140_000) })).status).toBe(413);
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
  it('exports a configured entry point that refuses (400) a push of another subscription and logs it to stdout', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'demo-pixelwar-test');
    vi.stubEnv('PIXEL_DRAW_WEB_SUBSCRIPTION', subscription);
    vi.resetModules();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const { handleDrawShard } = await import('./index');
      http('draw-shard-entry', handleDrawShard);
      const other = await serve('draw-shard-entry');
      try { expect((await send({ ...push(), subscription: 'projects/demo-pixelwar-test/subscriptions/other' }, other.url)).status).toBe(400); }
      finally { other.server.close(); }
      expect(String(stdout.mock.calls.at(-1)?.[0])).toContain('draw.shard.invalid');
    } finally { stdout.mockRestore(); vi.unstubAllEnvs(); }
  });
  it('logs one line per batch with the open requests, then flushes the metrics', () => {
    const out: string[] = [];
    const flush = vi.fn(async () => { throw new Error('export failed'); });
    batchLogger((line) => out.push(line), { value: 7 }, flush)({ pixels: 3, applied: 3, queue_depth: 4 } as ShardBatchEvent);
    expect(JSON.parse(out[0])).toMatchObject({ function: 'draw-shard', severity: 'INFO', event_type: 'draw.shard.batch', open_requests: 7, pixels: 3, queue_depth: 4 });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(() => batchLogger(() => { throw new Error('stdout closed'); }, { value: 0 })({} as ShardBatchEvent)).not.toThrow();
  });
  it('creates the writer once, on the first pixel', async () => {
    const writer = { submit: vi.fn(async () => ({ type: 'ignored' as const, ...stamp })), stats: vi.fn() } as unknown as ShardWriter;
    const create = vi.fn(() => writer);
    const lazy = lazySubmit(create);
    expect(create).not.toHaveBeenCalled();
    await lazy(webDrawEvent() as never); await lazy(webDrawEvent() as never);
    expect(create).toHaveBeenCalledTimes(1);
  });
  it('forwards the correlation id to the writer, so the batch line can list it', async () => {
    const writer = { submit: vi.fn(async () => ({ type: 'ignored' as const, ...stamp })), stats: vi.fn() } as unknown as ShardWriter;
    const command = webDrawEvent() as never;
    await lazySubmit(() => writer)(command, { correlation_id: 'stroke-1' });
    expect(writer.submit).toHaveBeenCalledWith(command, { correlation_id: 'stroke-1' });
  });
  it('reads the routing check from the environment, only when complete and valid', () => {
    expect(shardFromEnv({})).toBeUndefined();
    expect(shardFromEnv({ DRAW_SHARD_INDEX: '1' })).toBeUndefined();
    expect(shardFromEnv({ DRAW_SHARD_INDEX: '1', DRAW_SHARDS: '4' })).toEqual({ index: 1, count: 4 });
    expect(shardFromEnv({ DRAW_SHARD_INDEX: '4', DRAW_SHARDS: '4' })).toBeUndefined();
    expect(shardFromEnv({ DRAW_SHARD_INDEX: '0', DRAW_SHARDS: '65' })).toBeUndefined();
  });
});
