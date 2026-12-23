// Where a newly-placed piece lands.
//
// Every "place on my arm" path used to fall through to addLayer's defaults
// (angleDeg 0, y 6), so the second piece you placed landed exactly on top of
// the first, and the tenth landed on top of those. Nothing in the app computed
// a free spot.
//
// This lays pieces out in columns down the surface: fill the first column top
// to bottom, then start the next one. It is deliberately RELATIVE — it never
// asserts which anatomical side a given angle corresponds to, because that
// mapping is currently contradicted by three different sources in the codebase
// (see the arm3d-angle-mapping note). Column 0 is "wherever angle 0 already
// was", so this changes nothing about which way pieces face; it only stops
// them stacking.

import { layerRegion, type BodyRegion, type Layer } from './types';
import type { Arm } from './types';

/** Breathing room between stacked pieces, and how far below the shoulder /
 *  C7 the first piece sits. */
const GAP_CM = 2;
const TOP_CM = 4;
/** Keep the last piece clear of the wrist / panel edge. */
const BOTTOM_MARGIN_CM = 2;

/** Column centres, tried in order. Arm columns are angleDeg around the
 *  cylinder; back columns are xNorm (−100..+100 from the spine), which is what
 *  Back3D reuses angleDeg for. */
const ARM_COLUMNS = [0, 90, -90, 180];
const BACK_COLUMNS = [0, -45, 45, -85, 85];

/** Two pieces share a column when they're within this much of its centre. */
const ARM_COLUMN_TOLERANCE_DEG = 45;
const BACK_COLUMN_TOLERANCE = 30;

/** Back3D's fixed panel (there is no per-user back measurement yet). */
const BACK_PANEL_HEIGHT_CM = 50;

/** Total drawable length down the arm, shoulder to wrist. */
export function armSurfaceLengthCm(arm: Arm): number {
  return arm.length.shoulderToElbow + arm.length.elbowToWrist;
}

/** Shortest signed distance between two angles on a circle, in degrees.
 *  Exported — src/lib/sleeve/place.ts reuses it rather than growing a third
 *  copy of this math (Arm3D.tsx's wrapDU is the UV-space version). */
export function angularDelta(a: number, b: number): number {
  let d = (a - b) % 360;
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

export type Spot = { angleDeg: number; y: number };

/**
 * First free slot for a piece of `heightCm` on `region`, given what's already
 * placed. Walks the columns in order and returns the first gap tall enough.
 *
 * Falls back to the top of the first column when the surface is genuinely full
 * — an overlap the user can drag apart beats refusing to place the piece.
 */
export function nextFreeSpot(opts: {
  layers: Layer[];
  region: BodyRegion;
  heightCm: number;
  arm: Arm;
}): Spot {
  const { layers, region, heightCm, arm } = opts;
  const isBack = region === 'back';
  const columns = isBack ? BACK_COLUMNS : ARM_COLUMNS;
  const tolerance = isBack ? BACK_COLUMN_TOLERANCE : ARM_COLUMN_TOLERANCE_DEG;
  const surfaceHeight = isBack ? BACK_PANEL_HEIGHT_CM : armSurfaceLengthCm(arm);
  const maxBottom = surfaceHeight - BOTTOM_MARGIN_CM;

  // Hidden layers still occupy space — they're part of the plan, just not
  // currently drawn, and un-hiding one shouldn't reveal a collision.
  const onSurface = layers.filter((l) => layerRegion(l) === region);

  for (const column of columns) {
    const inColumn = onSurface
      .filter((l) => {
        const d = isBack
          ? Math.abs(l.angleDeg - column)
          : Math.abs(angularDelta(l.angleDeg, column));
        return d < tolerance;
      })
      .map((l) => ({ top: l.y, bottom: l.y + l.heightCm }))
      .sort((a, b) => a.top - b.top);

    // Walk down the column, taking the first gap that fits.
    let y = TOP_CM;
    for (const occupied of inColumn) {
      if (y + heightCm + GAP_CM <= occupied.top) break;
      y = Math.max(y, occupied.bottom + GAP_CM);
    }
    if (y + heightCm <= maxBottom) return { angleDeg: column, y };
  }

  return { angleDeg: columns[0], y: TOP_CM };
}
