import { describe, expect, it } from 'vitest';
import { brushSizeText, brushSummary } from './PixelPanel';

const plain = (text: string) => text.replace(/\s/g, ' ');

describe('brush texts', () => {
  it('gives the size on the grid', () => {
    expect(brushSizeText(8, 'square')).toBe('8 × 8');
    expect(brushSizeText(8, 'round')).toBe('Ø 8');
  });

  it('counts the pixels one click colours', () => {
    expect(brushSummary(1, 'round')).toBe('1 pixel colorié par clic');
    expect(brushSummary(4, 'round')).toBe('12 pixels coloriés par clic');
    expect(plain(brushSummary(100, 'square'))).toBe('10 000 pixels coloriés par clic');
  });
});
