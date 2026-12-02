import { describe, expect, it } from 'vitest';
import type { DrawCommand } from './command';
import { resultEvent, resultEventId, shardResult, stableId } from './result';

const command: DrawCommand = {
  event_id: '00000000-0000-4000-8000-000000000001', occurred_at: '2026-12-02T10:00:00.000Z', source: 'discord',
  author: { uid: '123456789012345678', name: 'Discord user' }, pixels: [{ x: 1, y: 2, color: 3 }],
};
const stamp = { processed_at: '2026-12-02T10:00:01.000Z', canvas_version: 2 };
const base = {
  schema_version: 1, result_id: `draw-result:${command.event_id}`, event_id: command.event_id, occurred_at: command.occurred_at,
  processed_at: stamp.processed_at, source: 'discord', uid: command.author.uid, canvas_version: 2, requested_pixels: 1,
};

describe('shardResult', () => {
  it('maps an applied pixel to pixel-processed with its region', () => {
    expect(shardResult(command, { type: 'applied', region: 'r_0_0', ...stamp }))
      .toEqual({ ...base, type: 'pixel-processed', applied_pixels: 1, ignored_pixels: 0, regions: ['r_0_0'] });
  });
  it('maps an ignored pixel (older, or a redelivery) to pixel-processed with nothing applied', () => {
    expect(shardResult(command, { type: 'ignored', ...stamp }))
      .toEqual({ ...base, type: 'pixel-processed', applied_pixels: 0, ignored_pixels: 1, regions: [] });
  });
  it('maps a refusal to pixel-rejected with its reason', () => {
    expect(shardResult(command, { type: 'rejected', reason: 'tile_full', ...stamp }))
      .toEqual({ ...base, type: 'pixel-rejected', applied_pixels: 0, ignored_pixels: 0, regions: [], reason: 'tile_full' });
  });
});

describe('resultEvent', () => {
  it('has a stable id distinct from the command and occurs at the processing time', () => {
    const result = shardResult(command, { type: 'ignored', ...stamp });
    const event = resultEvent(result, command, command.event_id);
    expect(event.event_id).toBe(resultEventId(command.event_id));
    expect(event.event_id).toBe(stableId('pixelwar:draw-result:v1', command.event_id));
    expect(event.event_id).not.toBe(command.event_id);
    expect(event.occurred_at).toBe(stamp.processed_at);
    expect(event.payload).toEqual({ result });
  });
  it('copies the Discord context into the payload only', () => {
    const discord = { application_id: '1', interaction_id: '2', channel_id: '3', guild_id: '4', interaction_token: 't' };
    const event = resultEvent(shardResult(command, { type: 'ignored', ...stamp }), command, command.event_id, discord);
    discord.interaction_token = 'changed';
    expect(event.payload.discord?.interaction_token).toBe('t');
  });
});
