import { MAX_DRAW_BATCH_BASE64_CHARS } from '@pixelwar/shared/events';
import { describe, expect, it } from 'vitest';
import { webDrawEvents } from '../../web-proxy/src/request';
import { drawNow, discordDrawEvent, webDrawEvent } from '../../../testing/draw-fixtures';
import { testApplication } from '../../../testing/discord-proxy-fixtures';
import { InvalidShardMessage, parseShardPush } from './message';

const subscription = 'projects/demo-pixelwar-test/subscriptions/draw-shard';
const push = (event: unknown = webDrawEvent(), attributes: Record<string, unknown> = {}) => ({
  subscription,
  message: {
    messageId: '123', data: Buffer.from(JSON.stringify(event)).toString('base64'),
    attributes: {
      correlation_id: (event as { correlation_id?: string } | null)?.correlation_id ?? webDrawEvent().correlation_id,
      traceparent: `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`, ...attributes,
    },
  },
});
/** null: no application id configured. */
const reason = (body: unknown, applicationId: string | null = testApplication) => {
  try { parseShardPush(body, subscription, applicationId ?? undefined); } catch (error) { return error instanceof InvalidShardMessage ? error.reason : 'other'; }
  return 'accepted';
};

describe('parseShardPush', () => {
  it('reads one web pixel, with or without the shard attribute', () => {
    const command = { event_id: webDrawEvent().event_id, occurred_at: new Date(drawNow).toISOString(), source: 'web' as const,
      author: { uid: '423456789012345678', name: 'Synthetic user' }, pixels: [{ x: 0, y: 0, color: 2 }] };
    expect(parseShardPush(push(), subscription)).toEqual({
      commands: [command], correlations: [webDrawEvent().correlation_id], command,
      discord: undefined, message_id: '123', correlation_id: webDrawEvent().correlation_id,
      traceparent: `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`, shard: undefined,
    });
    expect(parseShardPush(push(webDrawEvent(), { shard: '3' }), subscription).shard).toBe('3');
  });
  it('accepts every event the web-proxy publishes (same contract as pixel-draw)', () => {
    const { events } = webDrawEvents([{ x: 5, y: 6, color: 3 }, { x: 7, y: 8, color: 4 }], { uid: '423456789012345678', name: 'Synthetic user' }, drawNow);
    for (const event of events) expect(parseShardPush(push(event), subscription).command.pixels).toHaveLength(1);
  });
  it('reads the web-proxy batching prototype, one command per event', () => {
    const { events, correlation_id } = webDrawEvents(
      [{ x: 5, y: 6, color: 3 }, { x: 7, y: 8, color: 4 }], { uid: '423456789012345678', name: 'Synthetic user' }, drawNow,
    );
    const batch = { schema_version: 1, type: 'pixel-draw-batch', events };
    const parsed = parseShardPush(push(batch, { correlation_id }), subscription);
    expect(parsed.commands.map((command) => command.pixels[0])).toEqual([{ x: 5, y: 6, color: 3 }, { x: 7, y: 8, color: 4 }]);
    expect(parsed.commands.map((command) => command.event_id)).toEqual(events.map((event) => event.event_id));
    expect(parsed.correlations).toEqual(events.map((event) => event.correlation_id));
    expect(parsed.command).toEqual(parsed.commands[0]);
    expect(parsed.discord).toBeUndefined();
    expect(parsed.correlation_id).toBe(correlation_id);
  });
  it('refuses an empty, oversized, mixed or duplicate batch', () => {
    const { events, correlation_id } = webDrawEvents(
      [{ x: 5, y: 6, color: 3 }, { x: 7, y: 8, color: 4 }], { uid: '423456789012345678', name: 'Synthetic user' }, drawNow,
    );
    const batch = { schema_version: 1, type: 'pixel-draw-batch', events };
    expect(reason(push({ ...batch, events: [] }, { correlation_id }))).toBe('invalid_event');
    expect(reason(push({ ...batch, events: Array.from({ length: 101 }, () => events[0]) }, { correlation_id }))).toBe('invalid_event');
    expect(reason(push({ ...batch, events: [discordDrawEvent()] }, { correlation_id }))).toBe('invalid_event');
    expect(reason(push({ ...batch, events: [events[0], events[0]] }, { correlation_id }))).toBe('invalid_event');
    expect(reason(push(batch, { correlation_id: webDrawEvent().correlation_id }))).toBe('invalid_attributes');
  });
  it('refuses another subscription, a malformed envelope or data', () => {
    expect(reason({ ...push(), subscription: 'projects/demo-pixelwar-test/subscriptions/other' })).toBe('invalid_envelope');
    expect(reason(null)).toBe('invalid_envelope');
    expect(reason({ ...push(), message: { ...push().message, messageId: '0' } })).toBe('invalid_envelope');
    expect(reason({ ...push(), message: { ...push().message, data: 'a'.repeat(MAX_DRAW_BATCH_BASE64_CHARS + 1) } })).toBe('invalid_envelope');
    expect(reason({ ...push(), message: { ...push().message, data: 'not base64!' } })).toBe('invalid_data');
    expect(reason({ ...push(), message: { ...push().message, data: Buffer.from('{').toString('base64') } })).toBe('invalid_data');
  });
  it('reads one Discord pixel with its interaction context (ADR-0018)', () => {
    const event = discordDrawEvent();
    const parsed = parseShardPush(push(event, { shard: '0' }), subscription, testApplication);
    expect(parsed.command).toMatchObject({ event_id: event.event_id, source: 'discord', pixels: event.payload.pixels });
    expect(parsed.discord).toEqual(event.source === 'discord' ? event.payload.discord : undefined);
  });
  it('needs the application id for a Discord pixel (503), and refuses a forged context', () => {
    expect(reason(push(discordDrawEvent()), null)).toBe('other');
    const event = discordDrawEvent() as Extract<ReturnType<typeof discordDrawEvent>, { source: 'discord' }>;
    expect(reason(push({ ...event, payload: { ...event.payload, discord: { ...event.payload.discord, interaction_id: '1' } } }))).toBe('invalid_notification');
    expect(reason(push({ ...event, payload: { ...event.payload, discord: { ...event.payload.discord, interaction_token: '' } } }))).toBe('invalid_notification');
    expect(reason(push(event), '999999999999999999')).toBe('invalid_notification');
    expect(reason(push({ ...webDrawEvent(), payload: { ...webDrawEvent().payload, discord: {} } }))).toBe('invalid_notification');
  });
  it('refuses strokes and malformed events', () => {
    const event = webDrawEvent();
    expect(reason(push({ ...event, payload: { pixels: [...event.payload.pixels, { x: 1, y: 0, color: 2 }] } }))).toBe('invalid_event');
    expect(reason(push({ ...event, source: 'other' }))).toBe('invalid_event');
    expect(reason(push({ ...event, actor: { uid: '0', name: 'x' } }))).toBe('invalid_event');
    expect(reason(push({ ...event, event_id: 'AAAAAAAA-1111-4111-8111-111111111111' }))).toBe('invalid_event');
    expect(reason(push({ ...event, schema_version: 2 }))).toBe('invalid_event');
  });
  it('refuses unknown, missing or inconsistent attributes', () => {
    expect(reason(push(webDrawEvent(), { other: 'x' }))).toBe('invalid_attributes');
    expect(reason(push(webDrawEvent(), { correlation_id: '33333333-3333-4333-8333-333333333333' }))).toBe('invalid_attributes');
    expect(reason(push(webDrawEvent(), { traceparent: `00-${'0'.repeat(32)}-${'2'.repeat(16)}-01` }))).toBe('invalid_attributes');
    expect(reason(push(webDrawEvent(), { shard: 3 }))).toBe('invalid_attributes');
    expect(reason({ ...push(), message: { ...push().message, attributes: undefined } })).toBe('invalid_attributes');
  });
});
