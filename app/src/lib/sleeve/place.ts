// "Plan my sleeve" placement geometry: given a batch of desired pieces (a
// size + a target vertical band + a list of candidate column angles) plus
// whatever's already on the arm, compute non-overlapping (angleDeg, y)
// positions.
//
// SCOPE: this module is deliberately convention-agnostic about what
// angleDeg=0 means anatomically. Three sources in this codebase currently
// disagree on that (see the arm3d-angle-mapping note), so nothing here
// hardcodes 0/180 or assumes which side is "outer" — callers pass in the
// candidate column angles they want tried, in the order they want them
// tried. An anatomical zone table (forearm-outer-front is angle X, etc.)
// belongs in a layer ABOVE this one, once that question is settled.
//
// THE EQUATION THAT MATTERS: a piece's angular half-width is
// `180 * widthCm / widthAtY(arm, yCenter)` — the SAME 9cm piece spans ~124°
// at the wrist (26cm circumference) but only ~85° at the shoulder (38cm).
// Every collision check below happens in degrees, computed at each piece's
// OWN y — never in cm, and never with one piece's circumference reused for
// the other.

import { widthAtY } from '../unwrap';
import { angularDelta } from '../autoPlace';
import type { Arm } from '../types';

// Canonical declaration lives in ./types.ts — re-exported here so callers of
// the geometry API don't need both imports, but there is only ONE definition.
// These were briefly declared twice with the same four values; two independent
// enums that happen to agree is a divergence waiting to happen.
export type { PieceRole } from './types';
import type { PieceRole } from './types';

/**
 * Where a piece is allowed to go. yMin/yMax are cm from the shoulder (same
 * origin as Layer.y — the TOP edge), bounding the piece's top edge so it
 * never bounds the CENTER (a piece pinned by center could poke out either
 * end of its own band). angleCandidates are tried in order — put the
 * "preferred" column first; later ones are fallbacks tried only once the
 * whole band has been walked at the preferred angle.
 */
export type PlacementBand = {
  yMin: number;
  yMax: number;
  angleCandidates: number[];
};

export type SleevePiece = {
  id: string;
  role: PieceRole;
  widthCm: number;
  heightCm: number;
  band: PlacementBand;
  /**
   * Opt out of MAX_WIDTH_FRACTION_OF_CIRC. Only wrap zones should set this:
   * for them, going past the visible silhouette is the entire point.
   *
   * Exists because the alternative was worse. zones.ts previously widened a
   * wrap piece to full circumference AFTER placement, which meant collision
   * had been checked against a narrower piece than the one actually drawn —
   * a wrap could silently cover a neighbour that tested clean. Better to let
   * the caller declare the exemption up front and have the search account for
   * the real width.
   */
  wrapsFully?: boolean;
  /**
   * The caller's ANATOMICAL cap on width, in cm — "this piece is supposed to
   * live on the outer forearm, and the outer forearm is only so wide". Distinct
   * from MAX_WIDTH_FRACTION_OF_CIRC, which is a SILHOUETTE cap ("past here the
   * cylinder clips the art"): the silhouette cap is 0.62 of the circumference,
   * which is 223 degrees of arc, so it never once stopped a piece from
   * encircling the arm. Every planned sleeve came out as full-circumference
   * bands stacked shoulder to wrist — a barber pole, not a sleeve.
   *
   * Nothing in this module can compute it, because this module is deliberately
   * convention-agnostic about what angleDeg means anatomically (see the header)
   * — the zone table in zones.ts knows the arc a zone occupies and derives it
   * from that. Absent = no anatomical cap, which is what a manual drop or a
   * wrap zone wants.
   */
  maxWidthCm?: number;
};

/**
 * Anything already occupying space: a previously-placed piece from this same
 * call, or a pre-existing Layer (hidden or not — hidden layers are still
 * part of the plan, so callers must NOT filter them out before passing them
 * in here; un-hiding one later must not reveal a collision nobody accounted
 * for). `role` defaults to 'anchor' — pre-existing ink is permanent and
 * blocks everything a fresh anchor/support would, same as a new anchor.
 * Deliberately structural (angleDeg/y/widthCm/heightCm) rather than importing
 * Layer, so this module has no dependency on the store/UI layer.
 */
export type Obstacle = {
  id?: string;
  angleDeg: number;
  y: number;
  widthCm: number;
  heightCm: number;
  role?: PieceRole;
};

export type PlacedPiece = {
  id: string;
  angleDeg: number;
  y: number;
  widthCm: number;
  heightCm: number;
};

export type UnplacedPiece = {
  id: string;
  reason: string;
};

export type PlaceAllResult = {
  placed: PlacedPiece[];
  unplaced: UnplacedPiece[];
};

// A piece wider than this fraction of the LOCAL circumference (at wherever
// it ends up) wraps far enough around the cylinder that the visible
// silhouette clips it and the art reads distorted/stretched at the seam —
// same concern as the manual-resize cap in Arm3D.tsx (~1.8x is that cap's
// upper bound on a plain resize; 0.62 is tighter because auto-placement has
// no human eyeballing the result before it lands).
export const MAX_WIDTH_FRACTION_OF_CIRC = 0.62;

// Breathing room enforced on both axes (converted to degrees for the
// angular axis — see gapDeg below). Matches autoPlace's GAP_CM so pieces
// placed by either path read as one consistent layout style.
export const DEFAULT_GAP_CM = 2;

// How finely to slide a candidate y position down the band. Coarser than
// this and a tight band can miss a gap that's really there; finer buys
// nothing (nobody notices sub-5mm placement differences on a tattoo).
export const DEFAULT_Y_STEP_CM = 0.5;

// Shrink ladder tried, in order, once no (angle, y) combination fits at full
// size. Floors at 70% — below that the piece stops resembling what the user
// approved in the spec card, so it's better to hand it back unplaced than
// silently shrink it into something else.
//
// The last entry is THE floor for the piece's total shrink, not just the
// ladder's: clampToBand's band/zone fit factor counts against the same budget
// (see placeAll). Before that, the pre-search clamp was unbounded — a 20x25cm
// anchor in a zone whose arc caps width at ~7.4cm silently placed at 0.37x of
// what the user approved, while the plan list kept quoting the full size.
export const DEFAULT_SHRINK_STEPS = [1, 0.9, 0.8, 0.7];

const ROLE_ORDER: Record<PieceRole, number> = {
  anchor: 0,
  support: 1,
  connector: 2,
  filler: 3,
};

// filler/connector are allowed to overlap anything — that IS what filler is
// for (see the module-level "deliberate exception" note on placeAll).
const SOFT_ROLES = new Set<PieceRole>(['filler', 'connector']);

/**
 * A piece's angular half-width in degrees at a given vertical center. Same
 * physical width reads as a bigger angle wherever the arm is thinner — this
 * is the one piece of math the whole module exists to get right.
 */
export function halfSpanDeg(widthCm: number, yCenter: number, arm: Arm): number {
  return (180 * widthCm) / widthAtY(arm, yCenter);
}

/** Convert a linear gap (cm) to the angular gap it represents at a given y —
 *  same reasoning as halfSpanDeg, just for the padding between two pieces
 *  instead of a piece's own width. A flat degree gap would be generous at
 *  the wrist and stingy at the shoulder; converting from cm keeps the same
 *  physical breathing room everywhere. */
function gapDeg(gapCm: number, yCenter: number, arm: Arm): number {
  return (360 * gapCm) / widthAtY(arm, yCenter);
}

export type CollideOpts = { gapCm?: number };

/**
 * True only when two rects overlap BOTH angularly (shortest-arc, wrapping at
 * ±180 — two pieces at 179° and -179° are 2° apart, not 358°) AND vertically
 * in y, each with `gapCm` of padding. Role is not considered here — that's
 * placeAll's job (the filler/anchor exception is about which collisions are
 * treated as blocking, not about whether they're geometrically touching).
 */
export function collides(a: Obstacle, b: Obstacle, arm: Arm, opts: CollideOpts = {}): boolean {
  const gapCm = opts.gapCm ?? DEFAULT_GAP_CM;

  const aTop = a.y;
  const aBottom = a.y + a.heightCm;
  const bTop = b.y;
  const bBottom = b.y + b.heightCm;
  const verticalOverlap = aTop < bBottom + gapCm && bTop < aBottom + gapCm;
  if (!verticalOverlap) return false;

  const aYCenter = a.y + a.heightCm / 2;
  const bYCenter = b.y + b.heightCm / 2;
  const halfA = halfSpanDeg(a.widthCm, aYCenter, arm);
  const halfB = halfSpanDeg(b.widthCm, bYCenter, arm);
  // The gap is converted at the midpoint of the two centers — either piece's
  // own y would bias the padding toward one side's circumference.
  const gap = gapDeg(gapCm, (aYCenter + bYCenter) / 2, arm);
  const delta = Math.abs(angularDelta(a.angleDeg, b.angleDeg));
  return delta < halfA + halfB + gap;
}

/** Hard (must-avoid) iff neither role is filler/connector — see placeAll's
 *  "deliberate exception" doc. This generalizes the spec's two named cases
 *  (anchor-anchor, anchor-support) to also cover support-support, which
 *  reads as an oversight rather than an intentional soft pair. */
function isHardPair(roleA: PieceRole, roleB: PieceRole): boolean {
  return !SOFT_ROLES.has(roleA) && !SOFT_ROLES.has(roleB);
}

/** Stable sort: anchors, then supports, then connectors, then filler.
 *  Ties keep input order so results are reproducible run-to-run. */
function orderPieces(pieces: SleevePiece[]): SleevePiece[] {
  return pieces
    .map((piece, index) => ({ piece, index }))
    .sort((a, b) => ROLE_ORDER[a.piece.role] - ROLE_ORDER[b.piece.role] || a.index - b.index)
    .map(({ piece }) => piece);
}

/**
 * Shrink a piece's requested size down to what its band + the local arm can
 * actually hold, BEFORE the slide/rotate/shrink search runs. Width is bounded
 * by MAX_WIDTH_FRACTION_OF_CIRC of the narrowest circumference anywhere in the
 * band (conservative: the search hasn't picked a y yet, and circumference
 * only shrinks toward the wrist, so the tightest point in the band is the
 * one that must not be violated) and by the caller's own anatomical
 * `maxWidthCm`. Height is bounded by the band — a piece taller than its own
 * target band has nowhere to slide.
 *
 * ONE UNIFORM FIT FACTOR, not two independent mins. Clamping the axes
 * separately silently restyles the piece: the wrist band is 3.975cm tall on
 * the default arm, so a 10x14 wrist piece was drawn 10x3.975 — a letterboxed
 * strip with none of the proportions the user approved. Scaling both axes by
 * the same factor keeps the aspect ratio and just makes the piece smaller,
 * which is a size the user can argue with; a squashed one just looks broken.
 * (Same class of bug blockout.ts's MAX_ASPECT_RATIO_DRIFT comment describes
 * for stand-in tiles, and the generation path shipped once already.)
 *
 * Returns `fit` alongside the clamped cm so placeAll can enforce the shrink
 * FLOOR on it: this factor used to be unbounded, which is how a 20x25cm koi
 * quietly became a 7.4x9.2cm one (see DEFAULT_SHRINK_STEPS' doc).
 */
function clampToBand(
  piece: SleevePiece,
  arm: Arm,
): { widthCm: number; heightCm: number; fit: number } {
  const { yMin, yMax } = piece.band;
  const sampleYs = [yMin, (yMin + yMax) / 2, yMax];
  const minCirc = Math.min(...sampleYs.map((y) => widthAtY(arm, y)));
  // A wrap piece is allowed the full way round; everything else stops before
  // it disappears over the silhouette. Either way the width returned here is
  // the width the collision search uses AND the width that gets drawn — those
  // two must never disagree.
  const silhouetteCap = piece.wrapsFully ? minCirc : MAX_WIDTH_FRACTION_OF_CIRC * minCirc;
  const widthCap = Math.min(silhouetteCap, piece.maxWidthCm ?? Infinity);
  const bandHeight = Math.max(yMax - yMin, 0);

  const wantW = piece.widthCm > 0 ? piece.widthCm : 0;
  const wantH = piece.heightCm > 0 ? piece.heightCm : 0;
  if (wantW <= 0 || wantH <= 0) return { widthCm: 0, heightCm: 0, fit: 0 };
  const fit = Math.min(1, widthCap / wantW, bandHeight / wantH);
  return { widthCm: wantW * fit, heightCm: wantH * fit, fit };
}

type SizedPiece = { widthCm: number; heightCm: number; role: PieceRole; band: PlacementBand };

/**
 * Search order for one piece at one candidate size: walk its preferred angle
 * top-to-bottom of the band first (step 2 — sliding beats rotating, since a
 * rotated piece changes the composition more than a shifted one); only once
 * that angle is exhausted move to the next candidate angle (step 3). Returns
 * null when no (angle, y) in the band clears every hard obstacle.
 */
function findSpot(
  piece: SizedPiece,
  arm: Arm,
  hardObstacles: Obstacle[],
  gapCm: number,
  yStepCm: number,
): { angleDeg: number; y: number } | null {
  const { yMin, yMax, angleCandidates } = piece.band;
  const lastY = yMax - piece.heightCm;
  if (lastY < yMin - 1e-9) return null; // band shorter than the piece itself

  const fits = (angleDeg: number, y: number): boolean => {
    const candidate: Obstacle = { angleDeg, y, widthCm: piece.widthCm, heightCm: piece.heightCm };
    return !hardObstacles.some(
      (o) =>
        isHardPair(piece.role, o.role ?? 'anchor') && collides(candidate, o, arm, { gapCm }),
    );
  };

  for (const angleDeg of angleCandidates) {
    let y = yMin;
    while (y < lastY - 1e-9) {
      if (fits(angleDeg, y)) return { angleDeg, y };
      y += yStepCm;
    }
    // Always also try the exact bottom of the band — the step may not land
    // on it, and it's often the last sliver of free space in a tight band.
    if (fits(angleDeg, lastY)) return { angleDeg, y: lastY };
  }
  return null;
}

export type PlaceAllOpts = {
  gapCm?: number;
  yStepCm?: number;
  /** Bounded shrink ladder, largest first. Pass [1] to disable shrinking
   *  (fail straight to unplaced instead of ever resizing a piece). */
  shrinkSteps?: number[];
};

/**
 * The packer. Places anchors first, then supports, then connectors, then
 * filler (greedy first-fit within each group, input order as the tiebreak)
 * so the result is explicable: "why is piece 7 there" always has the answer
 * "it's the first spot that was free when its turn came, in this order."
 *
 * Deliberate exception: filler and connector pieces are ALLOWED to overlap
 * anchors/supports/each other — that's what filler IS, the material that
 * fills the gaps a composition of anchors leaves behind. Forbidding all
 * overlap is what produces ten stickers arranged on an arm instead of a
 * sleeve. Only pairs where BOTH pieces are anchor/support are hard
 * collisions (see isHardPair).
 *
 * Never stacks a piece it can't place: a piece that doesn't fit after
 * sliding its whole band, trying every candidate angle, and shrinking to the
 * bottom of shrinkSteps comes back in `unplaced` with a reason instead of
 * landing on top of something. Placed pieces from THIS call become
 * obstacles for the pieces placed after them, same as pre-existing ones.
 */
export function placeAll(
  pieces: SleevePiece[],
  arm: Arm,
  obstacles: Obstacle[] = [],
  opts: PlaceAllOpts = {},
): PlaceAllResult {
  const gapCm = opts.gapCm ?? DEFAULT_GAP_CM;
  const yStepCm = opts.yStepCm ?? DEFAULT_Y_STEP_CM;
  const shrinkSteps = opts.shrinkSteps ?? DEFAULT_SHRINK_STEPS;
  // The ladder is documented largest-first, so its last entry is the floor on
  // a piece's TOTAL shrink — band/zone clamp and ladder step combined. A
  // placed piece is never smaller than floorScale x what the plan asked for;
  // anything that would need more comes back honestly unplaced instead.
  const floorScale = shrinkSteps.length > 0 ? shrinkSteps[shrinkSteps.length - 1] : 1;

  const liveObstacles: Obstacle[] = obstacles.map((o) => ({ ...o, role: o.role ?? 'anchor' }));
  const placed: PlacedPiece[] = [];
  const unplaced: UnplacedPiece[] = [];

  for (const piece of orderPieces(pieces)) {
    const clamped = clampToBand(piece, arm);
    if (clamped.heightCm <= 0) {
      unplaced.push({
        id: piece.id,
        reason: `band y[${piece.band.yMin}, ${piece.band.yMax}] has no usable height for this piece`,
      });
      continue;
    }
    if (clamped.fit < floorScale - 1e-9) {
      // The band/zone clamp alone would already take the piece below the
      // shrink floor — placing it would silently swap the approved piece for
      // a miniature of itself (a real case: 20x25cm -> 7.4x9.2cm koi).
      unplaced.push({
        id: piece.id,
        reason:
          `a ${piece.widthCm}x${piece.heightCm}cm ${piece.role} only fits this zone at ` +
          `${Math.round(clamped.fit * 100)}% of its planned size — below the ` +
          `${Math.round(floorScale * 100)}% shrink floor`,
      });
      continue;
    }

    let found: { angleDeg: number; y: number; widthCm: number; heightCm: number } | null = null;
    for (const shrink of shrinkSteps) {
      // Steps descend, so the first one that would cross the total-shrink
      // floor ends the ladder for this piece.
      if (clamped.fit * shrink < floorScale - 1e-9) break;
      const sized: SizedPiece = {
        widthCm: clamped.widthCm * shrink,
        heightCm: clamped.heightCm * shrink,
        role: piece.role,
        band: piece.band,
      };
      const spot = findSpot(sized, arm, liveObstacles, gapCm, yStepCm);
      if (spot) {
        found = { ...spot, widthCm: sized.widthCm, heightCm: sized.heightCm };
        break;
      }
    }

    if (!found) {
      const floorPct = Math.round(shrinkSteps[shrinkSteps.length - 1] * 100);
      unplaced.push({
        id: piece.id,
        reason:
          `no free spot for a ${piece.widthCm}x${piece.heightCm}cm ${piece.role} in band ` +
          `y[${piece.band.yMin}, ${piece.band.yMax}] across ${piece.band.angleCandidates.length} ` +
          `candidate angle(s), even after shrinking to ${floorPct}%`,
      });
      continue;
    }

    const placedPiece: PlacedPiece = { id: piece.id, ...found };
    placed.push(placedPiece);
    liveObstacles.push({ ...placedPiece, role: piece.role });
  }

  return { placed, unplaced };
}
