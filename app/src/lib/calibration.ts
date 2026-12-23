/**
 * Two-tap coin calibration math.
 *
 * The user taps two opposite points on the coin's edge in the live viewport.
 * We measure the pixel distance and divide by the known diameter to derive a
 * pixels-per-centimeter scale we can reuse for measuring everything else.
 */

export type Point = { x: number; y: number };

export type CoinPreset = {
  id: string;
  label: string;
  /** Diameter in centimeters. */
  cm: number;
};

export const COIN_PRESETS: CoinPreset[] = [
  { id: 'us-quarter', label: 'US quarter', cm: 2.426 },
  { id: 'us-penny', label: 'US penny', cm: 1.905 },
  { id: 'us-dime', label: 'US dime', cm: 1.791 },
  { id: 'euro-1', label: 'Euro 1 €', cm: 2.325 },
  { id: 'credit-card', label: 'credit-card (short edge)', cm: 5.4 },
];

export const DEFAULT_COIN: CoinPreset = COIN_PRESETS[0];

export function distancePx(a: Point, b: Point): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Pixel-per-centimeter scale derived from two viewport-space points on a
 * reference object of known real-world diameter.
 *
 * Returns null when the input is degenerate (zero distance or non-positive
 * known length) so callers can keep the UI in an "uncalibrated" state instead
 * of producing infinity / NaN downstream.
 */
export function pxPerCmFromTwoPoints(
  p1: Point,
  p2: Point,
  knownCm: number,
): number | null {
  if (!Number.isFinite(knownCm) || knownCm <= 0) return null;
  const px = distancePx(p1, p2);
  if (!Number.isFinite(px) || px <= 0) return null;
  return px / knownCm;
}
