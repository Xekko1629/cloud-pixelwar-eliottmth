import { randomUUID } from 'node:crypto';
import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';
import {
  assertNotFuture, drawOptions, firestorePixel, MAX_FUTURE_SKEW_MS,
  prepareDraw, processingTime, RESULT_RETENTION_MS, type DrawCommand,
} from './command';

const now = Date.parse('2026-11-19T10:00:30.000Z');
const input = (): DrawCommand => ({
  event_id: randomUUID(), occurred_at: new Date(now).toISOString(), source: 'web',
  author: { uid: '123456789012345678', name: 'Test user' }, pixels: [{ x: 0, y: 0, color: 2 }],
});
describe('draw command preparation', () => {
  it('canonicalizes pixel order and copies business input', () => {
    const command = input(); command.pixels = [{ x: 64, y: 0, color: 1 }, { x: 0, y: 1, color: 2 }];
    const prepared = prepareDraw(command, 500);
    expect(prepared.pixels.map(({ x, y }) => [x, y])).toEqual([[0, 1], [64, 0]]);
    command.author.name = 'Changed';
    command.pixels[0].color = 3;
    expect(prepared.author.name).toBe('Test user');
    expect(prepared.pixels.find((p) => p.x === 64)?.color).toBe(1);
    expect(Buffer.isBuffer(firestorePixel(prepared.metadata).eid)).toBe(true);
  });
  it.each([
    { event_id: 'invalid' }, { occurred_at: 'invalid' }, { source: 'other' },
    { author: { uid: 'invalid', name: 'User' } }, { author: { uid: '123', name: '' } },
    { pixels: [] }, { pixels: [{ x: 0.5, y: 0, color: 1 }] },
    { pixels: [{ x: 0, y: 0, color: 0 }] },
    { pixels: [{ x: 0, y: 0, color: 1 }, { x: 0, y: 0, color: 2 }] },
  ])('rejects malformed commands without forwarding input in the error: %j', (changes) => {
    expect(() => prepareDraw({ ...input(), ...changes } as DrawCommand, 500)).toThrow('Malformed draw command');
  });
  it('keeps no transport metadata of the input', () => {
    expect(JSON.stringify(prepareDraw({ ...input(), token: 'synthetic-secret' } as DrawCommand, 500))).not.toContain('synthetic-secret');
  });
});

describe('drawing options and clock', () => {
  it('provides bounded defaults', () => {
    expect(drawOptions({})).toMatchObject({ root: '', max_pixels: 500, delta_ttl_ms: 3_600_000 });
    expect(drawOptions({ root: 'tests/id' }).root).toBe('tests/id');
  });
  it.each(['odd', '/leading/slash', 'tests/id/trailing', 'tests/a.b'])('rejects invalid root %s', (root) => {
    expect(() => drawOptions({ root })).toThrow('root');
  });
  it.each([0, -1, 1.5, Infinity, NaN])('rejects invalid budgets %s', (value) => {
    for (const key of ['max_pixels', 'delta_ttl_ms']) {
      expect(() => drawOptions({ [key]: value })).toThrow('positive safe integers');
    }
  });
  it.each([-1, NaN, Infinity, Number.MAX_SAFE_INTEGER])('rejects invalid processing time %s', (value) => {
    expect(() => processingTime(() => value, 1000)).toThrow('Worker time');
  });
  it('allows the exact future skew boundary, not one millisecond beyond', () => {
    const command = prepareDraw(input(), 500);
    expect(processingTime(() => now, RESULT_RETENTION_MS * 2)).toBe(now);
    expect(() => assertNotFuture(command, now - MAX_FUTURE_SKEW_MS)).not.toThrow();
    expect(() => assertNotFuture(command, now - MAX_FUTURE_SKEW_MS - 1)).toThrow('clock tolerance');
    expect(Timestamp.fromMillis(now).toMillis()).toBe(now);
  });
});
