// Photo-derived real-world measurement helpers.
//
// Once Capture has produced a px-per-cm scale (from the two-tap coin/card
// calibration in CalibrationOverlay), the user can tap two points on that same
// calibrated photo to recover a real body dimension. These functions are the
// pure math behind that flow; the UI lives in MeasureFromPhoto + TapToMeasure.
//
// HONESTY NOTE: every number here assumes the thing being measured sits in
// roughly the same plane as the calibration reference (the coin/card). A limb
// held closer to or further from the camera than the reference reads larger or
// smaller. Lengths are a direct, exact conversion under that assumption;
// circumferences are an *estimate* (see widthToCircumference).

import type { Arm } from './types';

// The set of arm dimensions a photo measurement can write into. The five
// circumference landmarks map to Arm['circumference']; the two segments map to
// Arm['length']. `kind` tells the caller which store setter + math to use.
export type MeasureTarget =
  | { kind: 'circumference'; key: keyof Arm['circumference']; label: string }
  | { kind: 'length'; key: keyof Arm['length']; label: string };

export const MEASURE_TARGETS: MeasureTarget[] = [
  // Circumference landmarks — tap the two outer EDGES of the limb (its width).
  { kind: 'circumference', key: 'shoulder', label: 'shoulder width' },
  { kind: 'circumference', key: 'bicep', label: 'bicep width' },
  { kind: 'circumference', key: 'elbow', label: 'elbow width' },
  { kind: 'circumference', key: 'forearm', label: 'forearm width' },
  { kind: 'circumference', key: 'wrist', label: 'wrist width' },
  // Length segments — tap the two end landmarks (straight-line distance).
  { kind: 'length', key: 'shoulderToElbow', label: 'shoulder → elbow' },
  { kind: 'length', key: 'elbowToWrist', label: 'elbow → wrist' },
];

// Straight-line pixel distance → cm. Exact (modulo the calibration-plane
// assumption above): the same scale that mapped the reference's pixels to its
// known cm length maps any other span in the same plane.
export function pixelsToCm(pixelDist: number, pxPerCm: number): number {
  if (!Number.isFinite(pxPerCm) || pxPerCm <= 0) return 0;
  return pixelDist / pxPerCm;
}

// Limb WIDTH (cm) → estimated circumference (cm).
//
// A single 2D photo only shows the limb's silhouette width, not its wrap-around
// girth. We approximate the cross-section as a CIRCLE of diameter = measured
// width, so circumference = π · diameter = π · width. This over-estimates a
// flatter (more oval) limb, whose circumference is closer to ~2 · width; it is
// deliberately surfaced in the UI as "estimated from width", never as a
// measured value. For a true number the user should still use a tape measure.
export function widthToCircumference(widthCm: number): number {
  return Math.PI * widthCm;
}
