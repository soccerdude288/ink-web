// Canonical default arm + a defensive coercion helper.
//
// The arm shape evolved over time (an early build persisted `{ lengthCm: 28 }`
// with no `circumference`/`length` objects). Hydrating that stale shape used to
// crash unwrap.ts (`arm.length.shoulderToElbow` on undefined), and because the
// editing surface IS a 3D canvas with no error boundary, one throw white-
// screened the whole app. `coerceArm` makes hydration total: any malformed or
// partial arm is repaired field-by-field against DEFAULT_ARM, so a bad blob
// degrades to a sensible mannequin instead of taking down the SPA.

import type { Arm, Circumference, ArmLength, Side, Units } from './types';

export const DEFAULT_ARM: Arm = {
  side: 'left',
  units: 'cm',
  circumference: {
    shoulder: 38,
    bicep: 32,
    elbow: 28,
    forearm: 26,
    wrist: 17.5,
  },
  length: {
    shoulderToElbow: 33,
    elbowToWrist: 26.5,
  },
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null;

/** A finite, strictly-positive measurement, else the fallback. */
const num = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;

/**
 * Repair an untrusted arm value into a fully-formed Arm. Never throws; missing
 * or non-numeric fields fall back to DEFAULT_ARM per-field, so callers can rely
 * on `arm.circumference.*` and `arm.length.*` always being valid numbers.
 */
export function coerceArm(raw: unknown): Arm {
  if (!isObj(raw)) return DEFAULT_ARM;

  const rawCirc = isObj(raw.circumference) ? raw.circumference : {};
  const circumference: Circumference = {
    shoulder: num(rawCirc.shoulder, DEFAULT_ARM.circumference.shoulder),
    bicep: num(rawCirc.bicep, DEFAULT_ARM.circumference.bicep),
    elbow: num(rawCirc.elbow, DEFAULT_ARM.circumference.elbow),
    forearm: num(rawCirc.forearm, DEFAULT_ARM.circumference.forearm),
    wrist: num(rawCirc.wrist, DEFAULT_ARM.circumference.wrist),
  };

  const rawLen = isObj(raw.length) ? raw.length : {};
  const length: ArmLength = {
    shoulderToElbow: num(rawLen.shoulderToElbow, DEFAULT_ARM.length.shoulderToElbow),
    elbowToWrist: num(rawLen.elbowToWrist, DEFAULT_ARM.length.elbowToWrist),
  };

  const side: Side = raw.side === 'right' ? 'right' : 'left';
  const units: Units = raw.units === 'in' ? 'in' : 'cm';

  return { side, units, circumference, length };
}

/**
 * True when the arm's measurements are still the untouched mannequin defaults
 * — i.e. the user hasn't measured themselves yet. Compares every circumference
 * point + both length segments against DEFAULT_ARM; side/units are deliberately
 * ignored (flipping handedness or display units isn't "measuring your arm").
 * Used by first-run UX to nudge toward Measurements before placing pieces.
 */
export function isDefaultArm(arm: Arm): boolean {
  const c = arm.circumference;
  const dc = DEFAULT_ARM.circumference;
  const l = arm.length;
  const dl = DEFAULT_ARM.length;
  return (
    c.shoulder === dc.shoulder &&
    c.bicep === dc.bicep &&
    c.elbow === dc.elbow &&
    c.forearm === dc.forearm &&
    c.wrist === dc.wrist &&
    l.shoulderToElbow === dl.shoulderToElbow &&
    l.elbowToWrist === dl.elbowToWrist
  );
}

/** True only for a fully-formed arm (all measurements finite & positive). */
export function isValidArm(raw: unknown): raw is Arm {
  if (!isObj(raw) || !isObj(raw.circumference) || !isObj(raw.length)) return false;
  const c = raw.circumference as Record<string, unknown>;
  const l = raw.length as Record<string, unknown>;
  const ok = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0;
  return (
    ok(c.shoulder) && ok(c.bicep) && ok(c.elbow) && ok(c.forearm) && ok(c.wrist) &&
    ok(l.shoulderToElbow) && ok(l.elbowToWrist)
  );
}

// ---------------------------------------------------------------------------
// Layer.angleDeg convention (region 'arm') — named constants for the two
// anatomically-fixed points, plus a lateral (radial/ulnar) helper.
//
// Three sources in this codebase (this file's callers among them) used to
// disagree on what angleDeg=0 means anatomically: src/lib/types.ts,
// Arm3D.tsx, and referenceSheet.ts all documented "0 = outer-arm front";
// a separate thread of comments about the default render pose implied the
// opposite. This was settled EMPIRICALLY, not by re-reading those comments
// (they'd already been wrong once — see the paint→geometry U/V history in
// e2e/studio-hit-test.spec.ts), via e2e/arm-angle-convention.spec.ts:
//   - Two probe layers are seeded at angleDeg=0 and angleDeg=180, camera
//     left at its untouched default pose (Arm3D.tsx's CAM_HOME).
//   - The cylinder material is single-sided (THREE.FrontSide), so a raycast
//     from the default camera can only ever hit the near wall.
//   - Using the app's own hit-test path (a pointerdown at the canvas's
//     horizontal center → designStore.selectedId, the same technique
//     studio-hit-test.spec.ts already uses), the angleDeg=0 layer is
//     reachable and the angleDeg=180 layer NEVER is.
// That proves angleDeg=0 renders on the camera-facing side of the default
// view. What that side IS anatomically follows from Arm3D.tsx's own Hand
// component: the default pose is documented as "palm facing forward" (~line
// 1999 at the time of writing) with fingers curling "toward the palm side
// (+Z)" (~line 2084), and phi=0 (angleDeg=0's texture position) is world +Z
// under THREE.LatheGeometry's convention (vertex.x = r·sin(phi), vertex.z =
// r·cos(phi); phi=0 → x=0, z=r) — the same +Z the default camera looks at.
// So angleDeg=0 is the INNER arm (the palm-facing/flexor surface), not the
// outer arm. types.ts, Arm3D.tsx, and referenceSheet.ts have been corrected
// to match; the convention ITSELF has not changed, so no stored layer data
// needs migrating — only the English name for where it already renders.
export const INNER_ARM_DEG = 0;
export const OUTER_ARM_DEG = 180;

/**
 * angleDeg for the arm's RADIAL (thumb-side) lateral surface, given
 * `arm.side`. Read this doc before reaching for a bare ±90 literal.
 *
 * The two "side" positions on the cylinder are ±90° (see Layer.angleDeg
 * docs) — anatomically, which literal one is radial vs ulnar DOES depend on
 * handedness, but the app's coordinate system only HALF-implements that:
 * `sideSign` in Arm3D.tsx's Hand component (~line 2021) mirrors only the
 * THUMB MESH's position across X for a right arm. The cylinder geometry, its
 * texture mapping, and therefore every layer's angleDeg mean the exact same
 * physical rotation regardless of `arm.side` — `arm.side` does NOT mirror
 * this coordinate system.
 *
 * Working through the two facts together: for a left arm (the un-mirrored
 * default), the Hand component's own comment places the thumb at world +X;
 * under LatheGeometry's phi math (see INNER_ARM_DEG above), world +X is
 * angleDeg=-90. For a right arm, ONLY the thumb mesh moves — to world -X —
 * while the cylinder's angleDeg=+90 is STILL world -X (unchanged), so the
 * thumb ends up at +90 instead. Net effect: radial is -90° on a left arm and
 * +90° on a right arm. This function is the one place that knows that; every
 * other ±90° in the codebase (e.g. autoPlace.ts's ARM_COLUMNS) is side-
 * *agnostic* and places at a literal, non-mirrored angle regardless of
 * `arm.side`. Use this helper instead of a bare ±90 wherever "the
 * thumb/radial side" — not just "a side" — is the actual intent.
 */
export function radialArmDeg(side: Side): number {
  return side === 'right' ? 90 : -90;
}

/** The opposite lateral surface — ulnar (pinky-side). See radialArmDeg. */
export function ulnarArmDeg(side: Side): number {
  return side === 'right' ? -90 : 90;
}
