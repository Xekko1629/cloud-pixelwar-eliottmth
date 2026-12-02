import { randomUUID } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';
import { PubSub, type Message, type Subscription } from '@google-cloud/pubsub';
import type { HttpFunction } from '@google-cloud/functions-framework';
import { createQuotaReservation, createShardWriter, type DrawResult } from '@pixelwar/shared/drawing';
import type { DrawResultEvent } from '@pixelwar/shared/events';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDiscordProxyHandler } from '../functions/discord-proxy/src/index';
import { commandEvent } from '../functions/discord-proxy/src/event';
import { createCommandPublisher } from '../functions/discord-proxy/src/publisher';
import { createCommandWorkerHandler } from '../functions/command-worker/src/index';
import { createEventPublisher } from '../functions/command-worker/src/publisher';
import { createDrawShardHandler } from '../functions/draw-shard/src/index';
import { createResultPublisher } from '../functions/draw-shard/src/publisher';
import { createDiscordNotifierHandler } from '../functions/discord-notifier/src/index';
import { createOriginalResponseUpdater } from '../functions/discord-notifier/src/discord';
import { drawInteraction, signedRequest, testApplication, testNow, testPublicKey } from './discord-proxy-fixtures';
import { noAdmins } from './command-worker-fixtures';
import { startFakeDiscord } from './fake-discord';
import { testProjectId } from './emulator-environment';

/*
 * ADR-0018: a signed /draw through the draw shards, on the emulators. The command-worker
 * reserves the quota (quota-reserver logic on Firestore), publishes the pixel with its shard,
 * the shard writes it in a batch and publishes the result, the notifier edits the response.
 */
const db = new Firestore({ projectId: testProjectId });
const client = new PubSub({ projectId: testProjectId });
const names = ['command', 'draw', 'processed', 'rejected'].map((kind) => `test-shard-pipeline-${kind}-${randomUUID()}`);
const topics = names.map((name) => client.topic(name));
const subscriptions = topics.map((topic) => topic.subscription(`test-shard-pipeline-consumer-${randomUUID()}`));
const roots: string[] = [];
const inbox = new Map<Subscription, Message[]>();
let subscriptionError: Error | undefined;
const logs = vi.fn();
const recorded: DrawResult[] = [];
let api: Awaited<ReturnType<typeof startFakeDiscord>>;
let root: string;
let serial = 0;
const ref = (path: string) => db.doc(`${root}/${path}`);
const now = testNow + 2000;

beforeAll(async () => {
  api = await startFakeDiscord();
  for (let i = 0; i < topics.length; i++) {
    await topics[i].create(); await subscriptions[i].create();
    inbox.set(subscriptions[i], []);
    subscriptions[i].on('error', (error) => { subscriptionError = error; });
    subscriptions[i].on('message', (message: Message) => { message.ack(); inbox.get(subscriptions[i])!.push(message); });
  }
});
beforeEach(async () => {
  root = `discord_shard_pipeline_tests/${randomUUID()}`; roots.push(root);
  api.requests.length = 0; api.messages.clear(); api.responses.length = 0; logs.mockClear(); recorded.length = 0;
  await ref('config/global').set({ paused: false, canvas_version: 1, size: null, bounds: null, default_limit_per_minute: 20 });
});
afterAll(async () => {
  try {
    for (const subscription of subscriptions) {
      await subscription.close();
      await subscription.delete().catch((error: { code?: number }) => { if (error.code !== 5) throw error; });
    }
    for (const topic of topics) await topic.delete().catch((error: { code?: number }) => { if (error.code !== 5) throw error; });
    for (const path of roots) await db.recursiveDelete(db.doc(path));
  } finally {
    if (api) await api.close(); await client.close(); await db.terminate();
  }
});

async function receive(subscription: Subscription, correlationId: string) {
  const messages = inbox.get(subscription)!;
  await vi.waitFor(() => {
    if (subscriptionError) throw subscriptionError;
    expect(messages.some((message) => message.attributes.correlation_id === correlationId)).toBe(true);
  }, { timeout: 10_000, interval: 20 });
  return messages.splice(messages.findIndex((message) => message.attributes.correlation_id === correlationId), 1)[0];
}
function response() {
  const res = { status: vi.fn(), json: vi.fn(), send: vi.fn(), set: vi.fn() };
  res.status.mockReturnValue(res); res.set.mockReturnValue(res); return res;
}
async function push(handler: HttpFunction, subscription: Subscription, message: Message) {
  const body = { subscription: subscription.name, message: {
    messageId: message.id, data: message.data.toString('base64'), attributes: message.attributes,
  } };
  const res = response();
  await handler({ path: '/', method: 'POST', body, rawBody: Buffer.from(JSON.stringify(body)) } as Parameters<HttpFunction>[0],
    res as unknown as Parameters<HttpFunction>[1]);
  expect(res.status).toHaveBeenCalledWith(204);
}
function interaction() {
  const value = drawInteraction(); value.id = String(BigInt(value.id) + BigInt(++serial)); return value;
}

/** The whole path; `drawn: false` when the quota-reserver refuses (no message for the shard). */
async function pipeline(input: ReturnType<typeof drawInteraction>, expectedType: DrawResultEvent['type'], drawn = true) {
  const correlationId = commandEvent(input, testApplication).correlation_id;
  const proxyResponse = response();
  await createDiscordProxyHandler({ publicKey: testPublicKey, applicationId: testApplication, now: () => testNow, log: logs,
    publish: createCommandPublisher(testProjectId, topics[0].name, client) })(signedRequest(input), proxyResponse as unknown as Parameters<HttpFunction>[1]);
  expect(proxyResponse.json).toHaveBeenCalledWith({ type: 5 });

  const reserve = createQuotaReservation(db, { root, now: () => now });
  await push(createCommandWorkerHandler({ applicationId: testApplication, subscription: subscriptions[0].name, permissions: noAdmins, write: logs,
    publish: createEventPublisher(testProjectId, { 'pixel-draw': names[1], 'pixel-rejected': names[3] }, client),
    draw: { shards: 1, reserve, now: () => now },
  }), subscriptions[0], await receive(subscriptions[0], correlationId));

  if (drawn) {
    const message = await receive(subscriptions[1], correlationId);
    expect(message.attributes.shard).toBe('0');
    const writer = createShardWriter(db, { root, now: () => now, window_ms: 1 });
    await push(createDrawShardHandler({ subscription: subscriptions[1].name, submit: (command) => writer.submit(command),
      shard: { index: 0, count: 1 }, applicationId: testApplication, write: logs, record: (result) => { recorded.push(result); },
      publish: createResultPublisher(testProjectId, { 'pixel-processed': names[2], 'pixel-rejected': names[3] }, client),
    }), subscriptions[1], message);
  }

  const resultIndex = expectedType === 'pixel-processed' ? 2 : 3;
  const message = await receive(subscriptions[resultIndex], correlationId);
  await push(createDiscordNotifierHandler({ applicationId: testApplication,
    subscriptions: { 'pixel-processed': subscriptions[2].name, 'pixel-rejected': subscriptions[3].name },
    update: createOriginalResponseUpdater({ fetch: api.fetch, now: () => now }), write: logs,
  }), subscriptions[resultIndex], message);
  expect(JSON.stringify(logs.mock.calls)).not.toMatch(/synthetic-interaction-token|Synthetic user|webhooks/);
  expect(JSON.stringify(message.attributes)).not.toContain('synthetic-interaction-token');
  return JSON.parse(message.data.toString()) as DrawResultEvent;
}

describe('signed /draw through the draw shards (ADR-0018)', () => {
  it('reserves the quota, draws in a shard batch and answers the interaction', async () => {
    const result = await pipeline(interaction(), 'pixel-processed');
    expect(result.payload.result).toMatchObject({ applied_pixels: 1, ignored_pixels: 0, requested_pixels: 1 });
    expect(api.requests[0].body).toMatchObject({ content: expect.stringContaining('Pixels appliqués : 1'), allowed_mentions: { parse: [] } });
    expect((await ref(`users/${result.actor.uid}`).get()).get('used_pixels')).toBe(1);
    expect((await db.collection(`${root}/tile_colors`).get()).size).toBe(1);
    expect((await db.collection(`${root}/deltas`).get()).size).toBe(1);
    expect((await db.collection(`${root}/processed_events`).get()).empty).toBe(true);
    expect(recorded).toMatchObject([{ type: 'pixel-processed', source: 'discord', applied_pixels: 1 }]);
  });
  it('a replay of the whole interaction counts the quota once and draws once; its answer says ignored (known limit)', async () => {
    const input = interaction();
    await pipeline(input, 'pixel-processed');
    const second = await pipeline(input, 'pixel-processed');
    expect(second.payload.result).toMatchObject({ applied_pixels: 0, ignored_pixels: 1 });
    expect((await ref(`users/${second.actor.uid}`).get()).get('used_pixels')).toBe(1);
    expect((await db.collection(`${root}/deltas`).get()).size).toBe(1);
    expect(api.messages.size).toBe(1);
  });
  it.each([
    [{ paused: true }, 'paused', 'pause'],
    [{ default_limit_per_minute: 0 }, 'rate_limit', 'Quota dépassé'],
  ] as const)('answers a quota refusal from the command-worker, without reaching a shard: %s', async (config, reason, text) => {
    await ref('config/global').update(config);
    const result = await pipeline(interaction(), 'pixel-rejected', false);
    expect(result.payload.result).toMatchObject({ reason, canvas_version: 1, applied_pixels: 0 });
    expect(api.requests[0].body).toMatchObject({ content: expect.stringContaining(text) });
    expect(inbox.get(subscriptions[1])).toHaveLength(0);
    expect((await db.collection(`${root}/tile_colors`).get()).empty).toBe(true);
  });
  it('answers a shard refusal and records it in users/{uid}.last_rejection', async () => {
    await ref('config/global').update({ size: { width: 10_000, height: 10_000 } });
    const result = await pipeline(interaction(), 'pixel-rejected');
    expect(result.payload.result.reason).toBe('out_of_bounds');
    expect(api.requests[0].body).toMatchObject({ content: expect.stringContaining('Coordonnées hors') });
    expect((await ref(`users/${result.actor.uid}`).get()).get('last_rejection')).toMatchObject({
      event_id: result.payload.result.event_id, reason: 'out_of_bounds',
    });
  });
});
