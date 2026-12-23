// Zone -> real-arm geometry, and the plan-level resolver that sits on top of
// it. Two things live here:
//
//   1. `zoneBand`: a table that turns each of the 13 SleeveZone values into
//      an allowed (angle, y) region on THIS user's arm. Every number is a
//      FRACTION of arm.length.shoulderToElbow / arm.length.elbowToWrist —
//      never an absolute cm — so a 30cm forearm and a 24cm forearm both get
//      an anatomically equivalent band, not the same band clipped or padded.
//
//   2. `resolvePlan`: turns a whole SleevePlan into concrete positions by
//      looking up each piece's band and handing the batch to place.ts's
//      `placeAll`. All the actual packing/collision logic lives there (see
//      that file's header) — this module only supplies WHERE on the arm
//      each zone is allowed to live, never how two pieces avoid each other.
//
// angleDeg convention is arm.ts's, not a local guess: INNER_ARM_DEG (0) is
// the palm-facing/flexor surface, OUTER_ARM_DEG (180) is the back-of-arm/
// extensor surface — see arm.ts's long comment for the empirical proof. Every
// zone below is anatomically inner or outer in that sense (bicep/flexor
// forearm/palm-side wrist vs triceps/extensor forearm/back-of-wrist), so no
// zone needs the radial/ulnar (±90) split — none of the 13 names singles out
// "thumb side" specifically.

import { placeAll } from './place';
import type { Obstacle, PlacementBand, SleevePiece } from './place';
import { INNER_ARM_DEG, OUTER_ARM_DEG } from '../arm';
import { widthAtY } from '../unwrap';
import type { Arm } from '../types';
import type { PieceRole, PlannedPiece, SleevePlan, SleeveZone } from './types';

// ---------------------------------------------------------------------------
// ZoneBand
// ---------------------------------------------------------------------------

export type ZoneBand = {
  angleCenterDeg: number; // centre of the allowed arc
  angleSpanDeg: number; // total width of the allowed arc
  yMinCm: number; // top of the band, cm from shoulder
  yMaxCm: number; // bottom of the band
  avoid?: boolean; // painful / poor-healing / high-stretch
};

// ---------------------------------------------------------------------------
// Fractions of the user's own segments. Named/grouped by what they bound so
// the table below reads as "where does X end and Y begin" rather than a wall
// of bare numbers. All fractions are of shoulderToElbow (upper arm) unless
// suffixed _EW, which are of elbowToWrist (forearm) and measured from the
// ELBOW (i.e. actual y = sToE + frac * eToW).
// ---------------------------------------------------------------------------

// Deltoid cap ends and the bicep belly begins here. The deltoid is a
// shoulder-cap muscle, not an upper-arm-length one, so it only gets the top
// ~28% of the upper-arm segment regardless of how long that segment is.
const DELTOID_END = 0.28;
// Upper arm side zones (outer/inner-bicep) run from the deltoid boundary
// down to here; the elbow band picks up where this leaves off. 0.88 also
// pins the elbow band's own top edge two definitions down, so the two are
// contiguous — no dead strip of upper arm belongs to neither zone.
const BICEP_ZONE_END = 0.88;
// bicep-wrap sits nested inside the outer/inner-bicep band, narrower and
// centred on the belly of the muscle — the widest, most cylindrical cross-
// section of the upper arm, which is where an encircling band reads cleanest
// and distorts least at the seam.
const BICEP_WRAP_START = 0.38;
const BICEP_WRAP_END = 0.78;

// The elbow band straddles the joint itself: a small margin taken from the
// BOTTOM of the upper-arm segment and a small margin from the TOP of the
// forearm segment, so the band tracks the actual joint regardless of how the
// two segments are proportioned on this particular arm.
const ELBOW_UPPER_MARGIN_SE = 1 - BICEP_ZONE_END; // 0.12 of shoulderToElbow
const ELBOW_LOWER_MARGIN_EW = 0.12; // of elbowToWrist

// Forearm side zones start where the elbow band's lower margin ends (again
// contiguous, same reasoning as BICEP_ZONE_END/ELBOW_UPPER_MARGIN_SE) and
// split into upper/lower halves at the forearm's midpoint, ending short of
// the wrist band.
const FOREARM_START_EW = ELBOW_LOWER_MARGIN_EW; // 0.12
const FOREARM_MID_EW = 0.5;
const FOREARM_END_EW = 0.85;
// forearm-wrap nests inside the upper-half/lower-half split at the belly of
// the forearm, same "widest cylindrical cross-section" reasoning as
// bicep-wrap.
const FOREARM_WRAP_START_EW = 0.3;
const FOREARM_WRAP_END_EW = 0.65;

// Wrist band picks up where the lower forearm zones end and runs to the
// wrist landmark itself (fraction 1.0 of elbowToWrist).
const WRIST_START_EW = FOREARM_END_EW;

/** Angular arcs, degrees. Side zones (outer/inner-*) get a broad-but-bounded
 *  arc so a piece can slide within "the outer surface" without drifting onto
 *  the inner one; *-wrap zones get a near-full arc because "goes all the way
 *  around" IS the placement, not a preference within one. Joint zones
 *  (elbow-*) are narrower — the anatomy itself is a narrower target than a
 *  muscle belly. */
const SIDE_ARC_DEG = 90;
const DELTOID_ARC_DEG = 150; // the cap drapes front-to-rear over the shoulder
const ELBOW_OUTER_ARC_DEG = 100; // olecranon + surrounding — a broader, better-tolerated surface
const ELBOW_DITCH_ARC_DEG = 70; // cubital fossa is a genuinely tight crease, not a broad face
const WRIST_OUTER_ARC_DEG = 90;
const WRIST_INNER_ARC_DEG = 70; // volar wrist is a narrow strip between the tendons
// Wide but not literally 360 — see angleCandidatesFor's doc for why a fully
// closed circle would degenerate the candidate spread.
const WRAP_ARC_DEG = 340;

type SegLengths = { sToE: number; eToW: number };
const segments = (arm: Arm): SegLengths => ({
  sToE: arm.length.shoulderToElbow,
  eToW: arm.length.elbowToWrist,
});

/**
 * Zone -> band, one function per zone so each can be commented with the
 * anatomical WHY independently. Keyed by SleeveZone so `zoneBand` is just a
 * table lookup plus a call — adding a 14th zone later is "add one entry",
 * not "trace through a branching function".
 */
const ZONE_BANDS: Record<SleeveZone, (arm: Arm) => ZoneBand> = {
  // The deltoid cap sits over the top of the shoulder joint. It reads mostly
  // on the outer/posterior shoulder in a relaxed pose (front delt curls onto
  // the chest, which isn't part of this arm-only model), and it drapes wide
  // enough front-to-back that a narrow arc would clip it.
  deltoid: (arm) => {
    const { sToE } = segments(arm);
    return {
      angleCenterDeg: OUTER_ARM_DEG,
      angleSpanDeg: DELTOID_ARC_DEG,
      yMinCm: 0,
      yMaxCm: sToE * DELTOID_END,
    };
  },

  // Triceps / posterior upper arm — the "outer" face of the bicep-height
  // segment. Common, well-tolerated, and the segment most people mean by
  // "outer arm" when describing a sleeve.
  'outer-bicep': (arm) => {
    const { sToE } = segments(arm);
    return {
      angleCenterDeg: OUTER_ARM_DEG,
      angleSpanDeg: SIDE_ARC_DEG,
      yMinCm: sToE * DELTOID_END,
      yMaxCm: sToE * BICEP_ZONE_END,
    };
  },

  // Biceps brachii proper — the anterior/flexor face of the same segment.
  'inner-bicep': (arm) => {
    const { sToE } = segments(arm);
    return {
      angleCenterDeg: INNER_ARM_DEG,
      angleSpanDeg: SIDE_ARC_DEG,
      yMinCm: sToE * DELTOID_END,
      yMaxCm: sToE * BICEP_ZONE_END,
    };
  },

  // A band that encircles the upper arm at its meatiest point. Nested inside
  // the outer/inner-bicep y-range on purpose (see BICEP_WRAP_START/END) —
  // narrower vertically than either side zone because a wrap has to clear
  // both the deltoid taper above and the elbow taper below to read as a
  // clean cylinder rather than a distorted cone segment.
  'bicep-wrap': (arm) => {
    const { sToE } = segments(arm);
    return {
      angleCenterDeg: INNER_ARM_DEG,
      angleSpanDeg: WRAP_ARC_DEG,
      yMinCm: sToE * BICEP_WRAP_START,
      yMaxCm: sToE * BICEP_WRAP_END,
    };
  },

  // Back of the elbow (olecranon) — bony and a bit more sensitive than a
  // muscle belly, but a broad, popular placement precisely because it's the
  // opposite of elbow-ditch below.
  'elbow-outer': (arm) => {
    const { sToE, eToW } = segments(arm);
    return {
      angleCenterDeg: OUTER_ARM_DEG,
      angleSpanDeg: ELBOW_OUTER_ARC_DEG,
      yMinCm: sToE * (1 - ELBOW_UPPER_MARGIN_SE),
      yMaxCm: sToE + eToW * ELBOW_LOWER_MARGIN_EW,
    };
  },

  // Cubital fossa — inner elbow crease. Thin skin directly over major
  // vessels/nerves, folds and stretches hard on every arm bend, and heals
  // poorly as a result. Genuinely one of the most painful common placements,
  // hence `avoid: true` — the UI should surface a warning, not refuse it (a
  // user can still want it).
  'elbow-ditch': (arm) => {
    const { sToE, eToW } = segments(arm);
    return {
      angleCenterDeg: INNER_ARM_DEG,
      angleSpanDeg: ELBOW_DITCH_ARC_DEG,
      yMinCm: sToE * (1 - ELBOW_UPPER_MARGIN_SE),
      yMaxCm: sToE + eToW * ELBOW_LOWER_MARGIN_EW,
      avoid: true,
    };
  },

  // Extensor forearm, elbow-adjacent half — the classic "top of forearm"
  // canvas, broad and well-tolerated over muscle rather than tendon.
  'upper-outer-forearm': (arm) => {
    const { sToE, eToW } = segments(arm);
    return {
      angleCenterDeg: OUTER_ARM_DEG,
      angleSpanDeg: SIDE_ARC_DEG,
      yMinCm: sToE + eToW * FOREARM_START_EW,
      yMaxCm: sToE + eToW * FOREARM_MID_EW,
    };
  },

  // Flexor forearm, elbow-adjacent half. Softer skin than the extensor side
  // but still muscle-backed this close to the elbow, not tendon-backed.
  'upper-inner-forearm': (arm) => {
    const { sToE, eToW } = segments(arm);
    return {
      angleCenterDeg: INNER_ARM_DEG,
      angleSpanDeg: SIDE_ARC_DEG,
      yMinCm: sToE + eToW * FOREARM_START_EW,
      yMaxCm: sToE + eToW * FOREARM_MID_EW,
    };
  },

  // Extensor forearm, wrist-adjacent half. The muscle bellies have mostly
  // given way to tendon by here, so it reads flatter/boxier than the upper
  // half, but it's still a standard, well-tolerated placement.
  'lower-outer-forearm': (arm) => {
    const { sToE, eToW } = segments(arm);
    return {
      angleCenterDeg: OUTER_ARM_DEG,
      angleSpanDeg: SIDE_ARC_DEG,
      yMinCm: sToE + eToW * FOREARM_MID_EW,
      yMaxCm: sToE + eToW * FOREARM_END_EW,
    };
  },

  // Flexor forearm, wrist-adjacent half — thinner skin than the upper-inner
  // zone and closer to the tendon-dense volar wrist, but not the wrist
  // itself, so it doesn't carry `avoid`.
  'lower-inner-forearm': (arm) => {
    const { sToE, eToW } = segments(arm);
    return {
      angleCenterDeg: INNER_ARM_DEG,
      angleSpanDeg: SIDE_ARC_DEG,
      yMinCm: sToE + eToW * FOREARM_MID_EW,
      yMaxCm: sToE + eToW * FOREARM_END_EW,
    };
  },

  // A band encircling the forearm at its meatiest point — same "widest
  // cylindrical cross-section" reasoning as bicep-wrap, nested inside the
  // upper/lower forearm split.
  'forearm-wrap': (arm) => {
    const { sToE, eToW } = segments(arm);
    return {
      angleCenterDeg: INNER_ARM_DEG,
      angleSpanDeg: WRAP_ARC_DEG,
      yMinCm: sToE + eToW * FOREARM_WRAP_START_EW,
      yMaxCm: sToE + eToW * FOREARM_WRAP_END_EW,
    };
  },

  // Volar (palm-side) wrist. Thin skin directly over tendons and the radial
  // artery, minimal fat/muscle cushioning, and constant flex — a byword for
  // "the painful one" and a placement that's notorious for fading/blowing
  // out. `avoid: true` for the same reason as elbow-ditch.
  'wrist-inner': (arm) => {
    const { sToE, eToW } = segments(arm);
    return {
      angleCenterDeg: INNER_ARM_DEG,
      angleSpanDeg: WRIST_INNER_ARC_DEG,
      yMinCm: sToE + eToW * WRIST_START_EW,
      yMaxCm: sToE + eToW,
      avoid: true,
    };
  },

  // Dorsal (back-of-hand-side) wrist — bonier than the volar side but far
  // better tolerated, and the common "bracelet tattoo" placement.
  'wrist-outer': (arm) => {
    const { sToE, eToW } = segments(arm);
    return {
      angleCenterDeg: OUTER_ARM_DEG,
      angleSpanDeg: WRIST_OUTER_ARC_DEG,
      yMinCm: sToE + eToW * WRIST_START_EW,
      yMaxCm: sToE + eToW,
    };
  },
};

export function zoneBand(zone: SleeveZone, arm: Arm): ZoneBand {
  return ZONE_BANDS[zone](arm);
}

// ---------------------------------------------------------------------------
// resolvePlan
// ---------------------------------------------------------------------------

export type ResolvedPiece = {
  pieceId: string;
  angleDeg: number;
  y: number;
  widthCm: number;
  heightCm: number;
};

export type ResolvePlanResult = {
  placed: ResolvedPiece[];
  unplaced: Array<{ pieceId: string; reason: string }>;
};


/** Normalize into (-180, 180] so a wide arc centred near the seam (e.g.
 *  OUTER_ARM_DEG = 180) doesn't hand place.ts a candidate like 250° — legal
 *  input, but it'd read strangely next to every other angleDeg in the app,
 *  which are all documented in that range (see types.ts's Layer.angleDeg
 *  docs). */
function normalizeAngleDeg(deg: number): number {
  let a = deg % 360;
  if (a > 180) a -= 360;
  if (a <= -180) a += 360;
  return a;
}

/**
 * Where in the candidate list each role STARTS. The list itself is the same
 * five offsets for everyone (so nothing loses coverage — a rotation is a
 * reordering, not a restriction); only the preference order changes.
 *
 * This exists because of a specific, verified failure. place.ts's `findSpot`
 * exhausts candidate[0] across the whole band before it ever tries
 * candidate[1], and `isHardPair` makes filler and connector pieces collide
 * with NOTHING. So every soft-role piece in a zone landed at that zone's exact
 * centre angle, and the zone table only has two distinct centres (inner and
 * outer). Ten planned pieces resolved onto two columns. Starting each role at a
 * different offset gives four distinct first-choice angles, which is what makes
 * a sleeve read as wrapping the arm rather than running down two seams.
 */
const ROLE_CANDIDATE_START: Record<PieceRole, number> = {
  anchor: 0, // dead centre of its zone — anchors earn the best spot
  support: 1, // a quarter off, on the side it can echo the anchor from
  filler: 2, // the other quarter
  connector: 3, // out at the arc edge, which is where a piece BRIDGING two
  //             neighbours actually belongs
};

/**
 * Turn a band's single preferred centre into the candidate list place.ts's
 * `findSpot` walks in order (see place.ts's "search order" doc — it slides
 * the WHOLE band at candidate[0] before ever trying candidate[1]). Centre
 * first, then a quarter and a half of the way to each edge of the arc — this
 * lets a piece drift off dead-centre when something's in the way there,
 * without ever leaving the anatomically-intended arc — then rotated by role,
 * see ROLE_CANDIDATE_START.
 *
 * Not a literal 360° sweep even for *-wrap zones' near-full WRAP_ARC_DEG:
 * five evenly-offset samples of a ~340° arc already cover it densely enough
 * that a real gap wouldn't be missed, and a truly unbroken 360° would make
 * the "centre" and "edges" the same angle, degenerating the ordering this
 * function exists to produce.
 */
function angleCandidatesFor(band: ZoneBand, role: PieceRole): number[] {
  const half = band.angleSpanDeg / 2;
  const offsets = [0, half * 0.5, -half * 0.5, half, -half];
  const start = ROLE_CANDIDATE_START[role];
  const rotated = [...offsets.slice(start), ...offsets.slice(0, start)];
  return rotated.map((offset) => normalizeAngleDeg(band.angleCenterDeg + offset));
}

/**
 * How far a piece may lap past its zone's nominal arc, as a multiple of it.
 *
 * Not 1.0, because real tattoos don't stop dead at an anatomical boundary — a
 * bicep panel that curls a little onto the front of the arm reads better than
 * one trimmed to a hard line. Not 2.0, because at that point the piece is
 * encircling the limb again and we're back to the barber pole. 1.25 puts a
 * 90° side zone at ~112° of arc: a panel you can see most of at once from one
 * viewing angle, which is the actual test.
 *
 * This is the tuning knob if pieces come out reading too small. The 90°
 * SIDE_ARC_DEG values themselves are the other candidate — widening those is a
 * separate anatomical judgement, not one to make by nudging this number.
 */
const ARC_OVERHANG = 1.25;

/**
 * The widest a piece in this band may be, in cm, derived from the arc the zone
 * actually occupies at the local circumference.
 *
 * Before this existed, a zone's `angleSpanDeg` only constrained a piece's
 * CENTRE (via angleCandidatesFor) and never its width, and the only width cap
 * anywhere was place.ts's MAX_WIDTH_FRACTION_OF_CIRC = 0.62 — which is 223° of
 * arc. On the default arm a 12cm piece already spans 166° of a 26cm forearm, so
 * nothing in the pipeline could produce a piece narrower than the arm, and
 * finalizeSizeVariety actively grew the anchors. That is the whole mechanism
 * behind "5 full-circumference coloured bands stacked shoulder to wrist".
 *
 * Sampled at the band's MIDPOINT rather than its narrowest end: the cap is a
 * statement about the zone's shape, and the wrist end of a forearm band
 * shouldn't dictate the width of a piece sitting at the elbow end of it.
 * place.ts still applies its own narrowest-point silhouette clamp on top.
 */
function maxWidthForBand(band: ZoneBand, arm: Arm): number {
  const midY = (band.yMinCm + band.yMaxCm) / 2;
  return ((band.angleSpanDeg * ARC_OVERHANG) / 360) * widthAtY(arm, midY);
}

/** The zones where going all the way around is the point, not an accident.
 *  Passed to place.ts as `wrapsFully` so the collision search sizes these at
 *  full circumference instead of clamping them like every other zone. */
const WRAP_ZONES: ReadonlySet<SleeveZone> = new Set(['bicep-wrap', 'forearm-wrap']);

function toPlacementBand(band: ZoneBand, role: PieceRole): PlacementBand {
  return {
    yMin: band.yMinCm,
    yMax: band.yMaxCm,
    angleCandidates: angleCandidatesFor(band, role),
  };
}

/**
 * Resolve a whole plan into concrete arm positions.
 *
 * Pieces with a `manualDrop` (the user dragged them) are placed EXACTLY
 * there rather than run through the zone table — ManualDrop's own doc says
 * "absent = use whatever the zone resolves to", which only makes sense if
 * "present" means the opposite. They're also fed into place.ts as obstacles,
 * so a fresh piece from a re-plan won't be packed on top of a spot the user
 * already chose by hand.
 *
 * Every other piece goes through ONE placeAll call together, so place.ts's
 * own role ordering (anchor -> support -> connector -> filler) and its
 * filler/connector overlap exception apply exactly as documented there —
 * this function never re-sorts or re-groups pieces itself.
 */
export function resolvePlan(
  plan: SleevePlan,
  arm: Arm,
  obstacles: Obstacle[] = [],
): ResolvePlanResult {
  const manual: PlannedPiece[] = [];
  const auto: PlannedPiece[] = [];
  for (const piece of plan.pieces) {
    (piece.manualDrop ? manual : auto).push(piece);
  }

  const manualResolved: ResolvedPiece[] = manual.map((piece) => ({
    pieceId: piece.id,
    angleDeg: piece.manualDrop!.angleDeg,
    y: piece.manualDrop!.y,
    widthCm: piece.widthCm,
    heightCm: piece.heightCm,
  }));
  const manualObstacles: Obstacle[] = manual.map((piece) => ({
    id: piece.id,
    angleDeg: piece.manualDrop!.angleDeg,
    y: piece.manualDrop!.y,
    widthCm: piece.widthCm,
    heightCm: piece.heightCm,
    role: piece.role,
  }));

  const sleevePieces: SleevePiece[] = auto.map((piece) => {
    const band = zoneBand(piece.zone, arm);
    const wrapsFully = WRAP_ZONES.has(piece.zone);
    return {
      id: piece.id,
      role: piece.role,
      widthCm: piece.widthCm,
      heightCm: piece.heightCm,
      band: toPlacementBand(band, piece.role),
      // Declared UP FRONT so the collision search sizes the piece the same way
      // the renderer will. See the note on SleevePiece.wrapsFully.
      wrapsFully,
      // Wrap zones are exempt: "goes all the way round" IS the placement there,
      // so capping them to their (near-360°) arc would be a no-op at best and a
      // contradiction of wrapsFully at worst.
      maxWidthCm: wrapsFully ? undefined : maxWidthForBand(band, arm),
    };
  });

  const result = placeAll(sleevePieces, arm, [...obstacles, ...manualObstacles]);

  // Wrap pieces used to be widened HERE, after placement — which meant the
  // collision search had confirmed room for a narrower piece than the one
  // actually drawn, so a wrap could silently cover a neighbour that tested
  // clean. place.ts now takes `wrapsFully` on the piece itself and searches at
  // the real width, so the widening is gone and the two agree by construction.
  const placedResolved: ResolvedPiece[] = result.placed.map((placedPiece) => {
    return {
      pieceId: placedPiece.id,
      angleDeg: placedPiece.angleDeg,
      y: placedPiece.y,
      widthCm: placedPiece.widthCm,
      heightCm: placedPiece.heightCm,
    };
  });

  // Order the combined result to match the plan's own piece order rather
  // than "all manual, then all auto" — nothing downstream needs a particular
  // order, but a UI list that flickers between two orderings on every
  // re-resolve would be a needless tell.
  const orderById = new Map(plan.pieces.map((piece, index) => [piece.id, index]));
  const placed = [...manualResolved, ...placedResolved].sort(
    (a, b) => (orderById.get(a.pieceId) ?? 0) - (orderById.get(b.pieceId) ?? 0),
  );
  const unplaced = result.unplaced.map((u) => ({ pieceId: u.id, reason: u.reason }));

  return { placed, unplaced };
}
