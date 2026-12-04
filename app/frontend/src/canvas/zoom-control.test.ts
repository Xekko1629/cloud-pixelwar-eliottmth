import { describe, expect, it } from 'vitest';
import { MAX_ZOOM, MIN_ZOOM } from './camera';
import { zoomText } from './ZoomControl';

describe('zoomText', () => {
  it('tells how big a grid pixel is on screen, or how many fit in a screen pixel', () => {
    expect(zoomText(MAX_ZOOM)).toBe('1 pixel de la grille = 64 × 64 pixels d’écran');
    expect(zoomText(1)).toBe('1 pixel de la grille = 1 pixel d’écran');
    expect(zoomText(MIN_ZOOM)).toBe('1 pixel d’écran = 64 × 64 pixels de la grille');
  });
});
