import { MAX_ZOOM, MIN_ZOOM } from './camera';
import { MinusIcon, PlusIcon } from '../ui/icons';

// Zoom of the canvas as a slider between its two ends, like on a map: where the thumb sits
// says how close the view is, without a number to decode. Log scale: each step multiplies.
const MIN = Math.log2(MIN_ZOOM);
const MAX = Math.log2(MAX_ZOOM);
const number = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 });

/** What one grid pixel looks like at this zoom, for the tooltip and screen readers. */
export function zoomText(zoom: number): string {
  if (number.format(zoom) === '1') return '1 pixel de la grille = 1 pixel d’écran';
  if (zoom >= 1) {
    const side = number.format(zoom);
    return `1 pixel de la grille = ${side} × ${side} pixels d’écran`;
  }
  const side = number.format(1 / zoom);
  return `1 pixel d’écran = ${side} × ${side} pixels de la grille`;
}

interface ZoomControlProps {
  zoom: number | null;
  onZoom: (zoom: number) => void;
  onStep: (direction: 'in' | 'out') => void;
}

export function ZoomControl({ zoom, onZoom, onStep }: ZoomControlProps) {
  if (zoom === null) return null;
  const text = zoomText(zoom);
  return (
    <div className="zoom-control" title={text}>
      <button type="button" className="tool" aria-label="Zoomer" onClick={() => onStep('in')}>
        <PlusIcon />
      </button>
      <input
        type="range"
        className="zoom-control__slider"
        aria-label="Zoom"
        aria-valuetext={text}
        min={MIN}
        max={MAX}
        step={0.25}
        value={Math.log2(zoom)}
        onChange={(event) => onZoom(2 ** Number(event.target.value))}
      />
      <button type="button" className="tool" aria-label="Dézoomer" onClick={() => onStep('out')}>
        <MinusIcon />
      </button>
    </div>
  );
}
