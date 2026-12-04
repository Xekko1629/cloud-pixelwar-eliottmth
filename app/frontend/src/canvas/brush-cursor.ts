import { brushStart } from '../brush/stroke';
import { screenX, screenY, type Camera, type Point, type Viewport } from './camera';

export interface Footprint {
  left: number;
  top: number;
  side: number;
}

/**
 * Screen square covered by a brush of `size` pixels on `pixel`, at the camera zoom; at
 * least `minSide` CSS pixels, grown around the same centre.
 */
export function brushFootprint(camera: Camera, viewport: Viewport, pixel: Point, size: number, minSide = 0): Footprint {
  const start = brushStart(size);
  const real = size * camera.zoom;
  const side = Math.max(real, minSide);
  return {
    left: screenX(camera, viewport, pixel.x + start) - (side - real) / 2,
    top: screenY(camera, viewport, pixel.y + start) - (side - real) / 2,
    side,
  };
}
