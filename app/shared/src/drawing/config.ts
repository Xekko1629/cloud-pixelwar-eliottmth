import { assertCanvasVersion, validateGridSize, type Bounds, type GlobalConfigDocument } from '../grid';
import { DrawProcessingError, type PreparedDraw } from './command';

/** config/global as read by the draw shards and the quota-reserver. */
export function validateConfig(config: GlobalConfigDocument): void {
  try {
    if (!config || typeof config.paused !== 'boolean') throw new Error();
    assertCanvasVersion(config.canvas_version);
    validateGridSize(config.size);
    if (config.bounds !== null) {
      const b = config.bounds;
      if (![b.min_x, b.min_y, b.max_x, b.max_y].every(Number.isSafeInteger) || b.min_x > b.max_x || b.min_y > b.max_y) throw new Error();
    }
  } catch {
    throw new DrawProcessingError('invalid_state', 'Missing or invalid global canvas configuration');
  }
}

/** Bounds that also cover the newly drawn pixels (config/global.bounds). */
export function expandedBounds(bounds: Bounds | null, pixels: PreparedDraw['pixels']): Bounds {
  const result = bounds ? { ...bounds } : { min_x: pixels[0].x, min_y: pixels[0].y, max_x: pixels[0].x, max_y: pixels[0].y };
  for (const pixel of pixels) {
    result.min_x = Math.min(result.min_x, pixel.x);
    result.min_y = Math.min(result.min_y, pixel.y);
    result.max_x = Math.max(result.max_x, pixel.x);
    result.max_y = Math.max(result.max_y, pixel.y);
  }
  return result;
}
