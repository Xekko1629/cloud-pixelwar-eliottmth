import { describe, expect, it } from 'vitest';
import { brushFootprint } from './brush-cursor';

const viewport = { width: 200, height: 100 };

describe('brushFootprint', () => {
  it('covers the stamp around the pixel, scaled by the zoom', () => {
    const camera = { x: 0, y: 0, zoom: 4 };
    // Size 3 is centred: pixels -1 to 1, so 12 screen pixels from x -1.
    expect(brushFootprint(camera, viewport, { x: 0, y: 0 }, 3)).toEqual({ left: 96, top: 46, side: 12 });
    // Size 4 has one more pixel to the right and below: pixels -1 to 2.
    expect(brushFootprint(camera, viewport, { x: 0, y: 0 }, 4)).toEqual({ left: 96, top: 46, side: 16 });
  });

  it('shrinks with the zoom', () => {
    expect(brushFootprint({ x: 0, y: 0, zoom: 0.5 }, viewport, { x: 10, y: 0 }, 100).side).toBe(50);
  });

  it('stays visible zoomed far out, around the same centre', () => {
    // Size 1 at zoom 1/64: 1/64 CSS pixel, drawn 6 pixels wide around it.
    const footprint = brushFootprint({ x: 0, y: 0, zoom: 1 / 64 }, viewport, { x: 0, y: 0 }, 1, 6);
    expect(footprint.side).toBe(6);
    expect(footprint.left + footprint.side / 2).toBeCloseTo(100 + 1 / 128);
  });
});
