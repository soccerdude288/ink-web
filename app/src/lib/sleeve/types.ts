// "Plan my sleeve": the data shape for a whole-sleeve PLAN — what each piece
// is, how big, where, in what order, grouped into sittings — that renders as
// coloured blocks on the 3D arm BEFORE any art gets generated. This module is
// the vocabulary two other modules share: the planner (turns a theme
// description into a SleevePlan) and the placer (turns a piece's `zone` into
// angleDeg/y on the arm). Neither lives here — this file only owns the shape
// and the untrusted-input guard.
//
// Reuses the FlashSubject/FlashFill/FlashTone/FlashLineWeight vocabulary from
// lib/ai/types.ts and the STYLES/etc. lists from lib/ai/flashOptions.ts rather
// than redeclaring them, for the same reason flashOptions.ts gives for being
// the "SOLE canonical source": one enum, one place it can drift.

import {
  COMPOSITIONS,
  DEFAULT_SPEC,
  FILLS,
  LINE_WEIGHTS,
  STYLES,
  SUBJECTS,
} from '../ai/flashOptions';
import type {
  FlashComposition,
  FlashFill,
  FlashLineWeight,
  FlashSubject,
  FlashTone,
} from '../ai/types';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/**
 * What a piece is FOR in the composition, not what it depicts. Anchors are
 * the large, planned-first pieces the rest of the sleeve is built around
 * (their zone/size decisions constrain everything else); supports are
 * medium pieces that carry their own theme; fillers are small pieces that
 * exist to close negative space; connectors are the pieces whose whole job is
 * making two neighbours read as one flowing sleeve instead of a row of
 * unrelated stickers (background linework, trailing vines, smoke).
 *
 * NOTE: lib/sleeve/place.ts (the placement-geometry module) independently
 * declares its own structurally-identical `PieceRole` — same four values,
 * same meaning (it orders anchor < support < connector < filler for greedy
 * placement, and exempts filler/connector from hard collisions). Kept as two
 * declarations rather than one import so this data-layer module has no
 * dependency on the placement module while both are still moving; a later
 * pass should have place.ts import this one instead of redeclaring it. The
 * order below matches place.ts's ROLE_ORDER for the same reason it's
 * meaningful there — anchors are placed/considered first.
 */
export type PieceRole = 'anchor' | 'support' | 'connector' | 'filler';
export const PIECE_ROLES: PieceRole[] = ['anchor', 'support', 'connector', 'filler'];

/**
 * Target anatomical placement, shoulder→wrist × outer/inner. This is ONLY the
 * vocabulary — a separate zone→coordinates table (angleDeg/y ranges per zone,
 * matching Layer's angle/y semantics in lib/types.ts) lives in zones.ts.
 * Keeping it a flat string union here means the planner can name a zone
 * before that table exists, and the table can land later without touching
 * this file or any already-planned piece.
 */
// MUST stay identical to SLEEVE_ZONES in server/assistant.ts, which is the
// enum the model's tool schema is bound to. These two lists were written
// independently and diverged: the server emitted `deltoid` / `bicep-wrap` /
// `elbow-ditch` / `forearm-wrap` / `wrist-inner` / `wrist-outer`, none of which
// existed here, so coerceSleevePlan silently snapped 9 of 13 zones to the
// fallback and every plan collapsed onto the forearm. The server's list won:
// it carries the wrap zones (which is how a sleeve actually reads on a limb)
// and elbow-ditch (a real pain/healing concern worth naming).
export type SleeveZone =
  | 'deltoid'
  | 'outer-bicep'
  | 'inner-bicep'
  | 'bicep-wrap'
  | 'elbow-outer'
  | 'elbow-ditch'
  | 'upper-outer-forearm'
  | 'upper-inner-forearm'
  | 'lower-outer-forearm'
  | 'lower-inner-forearm'
  | 'forearm-wrap'
  | 'wrist-inner'
  | 'wrist-outer';

export const SLEEVE_ZONES: SleeveZone[] = [
  'deltoid',
  'outer-bicep',
  'inner-bicep',
  'bicep-wrap',
  'elbow-outer',
  'elbow-ditch',
  'upper-outer-forearm',
  'upper-inner-forearm',
  'lower-outer-forearm',
  'lower-inner-forearm',
  'forearm-wrap',
  'wrist-inner',
  'wrist-outer',
];

// Fallback when a proposed zone doesn't parse. The outer forearm is the most
// common and most visible placement, and it is the one zone a user is least
// likely to find surprising if the model fumbled the name.
const DEFAULT_ZONE: SleeveZone = 'upper-outer-forearm';

/**
 * A piece's lifecycle. Linear happy path planned → generating → generated →
 * placed; `rejected` is a user call (keep the piece around, re-plannable,
 * just not this version of it) and `failed` is a generation error (retryable,
 * distinct from rejected so the UI doesn't have to guess which button to
 * show).
 */
export type PieceStatus =
  | 'planned'
  | 'generating'
  | 'generated'
  | 'placed'
  | 'rejected'
  | 'failed';
export const PIECE_STATUSES: PieceStatus[] = [
  'planned',
  'generating',
  'generated',
  'placed',
  'rejected',
  'failed',
];

// ---------------------------------------------------------------------------
// Core shapes
// ---------------------------------------------------------------------------

/** A manual override of a piece's on-arm position, set when the user drags
 *  its block instead of accepting the zone table's default spot. Same units
 *  as Layer.angleDeg/y (region 'arm' — sleeve planning doesn't reach the back
 *  panel yet). Absent = use whatever the zone resolves to. */
export type ManualDrop = { angleDeg: number; y: number };

export type PlannedPiece = {
  id: string;
  /** Short human label for the piece ("coffee branch + cherries"). What the
   *  plan list and the blockout label show — the server's tool schema emits
   *  this as `title`, and without it every row read as an untitled blob. */
  title: string;
  role: PieceRole;
  zone: SleeveZone;
  /** WHAT axis, reused from the flash vocabulary so a piece can flow straight
   *  into a FlashGenRequest once it's ready to generate. */
  subject: FlashSubject;
  motifs: string[];
  /** HOW the piece is laid out, reused from the flash vocabulary. Emitted per
   *  piece by the planner: a limb zone usually wants 'wrapping', a flat panel
   *  'centered'. Kept even though `zone` implies it, because the client may
   *  legitimately override one against the other. */
  composition: FlashComposition;
  /** Piece-specific prompt fragment. Combined with ArtDirection.preamble at
   *  generation time — this field alone is NOT what gets sent to the model. */
  prompt: string;
  widthCm: number;
  heightCm: number;
  /** Position in the sleeve's overall build sequence (0-based, unique-ish —
   *  not strictly enforced, the UI sorts by it). Anchors typically get low
   *  numbers since everything else is planned around them. */
  order: number;
  /** Which Sitting (by array index into SleevePlan.sittings) this piece is
   *  booked into. The Sitting itself carries no piece list — this field is
   *  the single source of truth for membership, same reasoning sessionsStore
   *  gives for layerIds-on-the-session (one owner, no drift) except inverted:
   *  there, one session claims many layerIds; here, one piece claims one
   *  sittingIndex, which is simpler to keep in sync as pieces move around
   *  during re-planning. */
  sittingIndex: number;
  estHours: number;
  status: PieceStatus;
  /** Library tile id once generated. */
  tileId?: string;
  /** Design layer id once placed on the arm. */
  layerId?: string;
  /**
   * Prose explaining why this piece sits where it does and how it meets its
   * neighbours ("the koi's tail trails into the wave below to hide the
   * forearm seam"). Shown to the user AND fed back to the model on re-plan so
   * it can preserve/adjust the reasoning — but it must NEVER be concatenated
   * into an image-generation prompt. It's planning narrative, not visual
   * description, and an image model fed "hide the forearm seam" will happily
   * draw a seam.
   */
  flowNote: string;
  /**
   * True for pieces referencing a specific real person/pet ("my daughter",
   * "our dog Biscuit") rather than a generic subject. Text2img portraits of
   * specific people are the single most reliable disappointment in this app,
   * so a flagged piece must route to the photo-conditioned generation path
   * (FlashGenRequest.mode = 'photo') instead of ever being sent text-only.
   */
  needsPhoto?: boolean;
  /** The reference photo blob once the user has supplied one for a
   *  needsPhoto piece. Absent until they attach it. */
  photoBlobId?: string;
  /** See ManualDrop. Cleared by re-zoning (a new `zone` implies the user
   *  wants the table's default again, not the old override). */
  manualDrop?: ManualDrop;
};

export type ArtDirection = {
  /** One of lib/ai/flashOptions STYLES. */
  style: string;
  fill: FlashFill;
  tone: FlashTone;
  lineWeight: FlashLineWeight;
  /**
   * Prepended VERBATIM to every piece's assembled prompt. This is the actual
   * mechanism that keeps ten generated pieces reading as one sleeve instead
   * of ten unrelated stickers — per-piece `prompt`/`motifs` vary, this
   * doesn't.
   */
  preamble: string;
  /** Optional reference image (a generated or uploaded piece) for later
   *  image-conditioned generation, so every piece can be nudged toward one
   *  concrete visual anchor instead of just a shared text preamble. */
  styleAnchorBlobId?: string;
};

/** A booked (or plannable) tattoo session. Deliberately thin — membership
 *  lives on PlannedPiece.sittingIndex (see that field's doc), so this is just
 *  the editable label/estimate for the group, not a second copy of who's in
 *  it. estHours is the planner's/user's estimate for the sitting as a whole;
 *  it is NOT required to equal the sum of its pieces' estHours (a user may
 *  round it for booking purposes), so don't derive one from the other. */
export type Sitting = {
  index: number;
  label: string;
  estHours: number;
};

export type SleevePlan = {
  id: string;
  /** Which draftsStore draft this plan belongs to. Plans are NOT nested
   *  inside Draft (see sleevePlanStore.ts for why) — this is how a plan finds
   *  its way back to a draft when it's persisted as a sibling section. */
  draftId: string;
  /** The user's original theme description ("floral, vines, masculine,
   *  coffee, outdoors, sailing") — kept verbatim so a re-plan call can be
   *  given the same brief plus whatever has changed since. */
  theme: string;
  artDirection: ArtDirection;
  pieces: PlannedPiece[];
  sittings: Sitting[];
  createdAt: number;
  updatedAt: number;
};

// ---------------------------------------------------------------------------
// Untrusted-input coercion — mirrors coerceSpec in lib/ai/flashOptions.ts:
// unknown enums snap to a safe default, numbers clamp into a sane range,
// nothing here ever throws on malformed model output or a stale synced blob.
// ---------------------------------------------------------------------------

/** Soft cap — a "plan ~10 tattoos" feature runs away with a model that gets
 *  overexcited; 12 leaves headroom over the target without letting a plan
 *  balloon into something no one will ever book sittings for. */
const MAX_PIECES = 12;
/** A sleeve rarely needs more distinct sittings than this; capping keeps a
 *  malformed/adversarial `sittings` array from growing unbounded. */
const MAX_SITTINGS = 8;

const ROLE_SET = new Set<string>(PIECE_ROLES);
const COMPOSITION_SET = new Set<string>(COMPOSITIONS);
const ZONE_SET = new Set<string>(SLEEVE_ZONES);
const STATUS_SET = new Set<string>(PIECE_STATUSES);
const SUBJECT_SET = new Set<string>(SUBJECTS.map((s) => s.id));
const STYLE_SET = new Set<string>(STYLES);
const FILL_SET = new Set<string>(FILLS);
const TONE_SET = new Set<string>(['masculine', 'feminine', 'neutral']);
const LINE_WEIGHT_SET = new Set<string>(LINE_WEIGHTS);

const uid = (p: string) => `${p}_${Math.random().toString(36).slice(2, 10)}`;

function clampNum(n: unknown, lo: number, hi: number, fallback: number): number {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
}

function coerceDrop(raw: unknown): ManualDrop | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<ManualDrop>;
  return Number.isFinite(r.angleDeg) && Number.isFinite(r.y)
    ? { angleDeg: r.angleDeg as number, y: r.y as number }
    : undefined;
}

function coercePiece(raw: unknown, index: number, sittingCount: number): PlannedPiece {
  const r = (raw ?? {}) as Partial<PlannedPiece> & Record<string, unknown>;
  return {
    id: typeof r.id === 'string' && r.id ? r.id : uid('piece'),
    // The planner emits `title`; fall back to the first motif so a fumbled
    // field never renders as an unlabelled row.
    title:
      typeof r.title === 'string' && r.title.trim()
        ? r.title.trim()
        : Array.isArray(r.motifs) && typeof r.motifs[0] === 'string'
          ? (r.motifs[0] as string)
          : 'untitled piece',
    role: ROLE_SET.has(r.role as string) ? (r.role as PieceRole) : 'support',
    zone: ZONE_SET.has(r.zone as string) ? (r.zone as SleeveZone) : DEFAULT_ZONE,
    subject: SUBJECT_SET.has(r.subject as string) ? (r.subject as FlashSubject) : 'auto',
    motifs: Array.isArray(r.motifs)
      ? r.motifs.filter((m): m is string => typeof m === 'string').slice(0, 6)
      : [],
    composition: COMPOSITION_SET.has(r.composition as string)
      ? (r.composition as FlashComposition)
      : 'centered',
    prompt: typeof r.prompt === 'string' ? r.prompt : '',
    widthCm: clampNum(r.widthCm, 2, 35, 10),
    heightCm: clampNum(r.heightCm, 2, 35, 10),
    order: clampNum(r.order, 0, MAX_PIECES - 1, index),
    // Clamped AFTER sittings is finalized by the caller, so this can never
    // point at a sitting that doesn't exist in the same plan.
    sittingIndex: clampNum(r.sittingIndex, 0, Math.max(0, sittingCount - 1), 0),
    estHours: clampNum(r.estHours, 0.5, 12, 2),
    status: STATUS_SET.has(r.status as string) ? (r.status as PieceStatus) : 'planned',
    tileId: typeof r.tileId === 'string' ? r.tileId : undefined,
    layerId: typeof r.layerId === 'string' ? r.layerId : undefined,
    flowNote: typeof r.flowNote === 'string' ? r.flowNote : '',
    needsPhoto: r.needsPhoto === true,
    photoBlobId: typeof r.photoBlobId === 'string' ? r.photoBlobId : undefined,
    manualDrop: coerceDrop(r.manualDrop),
  };
}

// index is always the array position, never trusted from `raw` — a model (or
// a stale blob) returning gapped/duplicate sitting indices would otherwise
// desync from what PlannedPiece.sittingIndex can validly point at.
function coerceSitting(raw: unknown, index: number): Sitting {
  const r = (raw ?? {}) as Partial<Sitting> & Record<string, unknown>;
  return {
    index,
    label: typeof r.label === 'string' && r.label.trim() ? r.label.trim() : `sitting ${index + 1}`,
    estHours: clampNum(r.estHours, 0.5, 10, 3),
  };
}

function coerceArtDirection(raw: unknown): ArtDirection {
  const r = (raw ?? {}) as Partial<ArtDirection> & Record<string, unknown>;
  return {
    style: STYLE_SET.has(r.style as string) ? (r.style as string) : DEFAULT_SPEC.style,
    fill: FILL_SET.has(r.fill as string) ? (r.fill as FlashFill) : DEFAULT_SPEC.fill,
    tone: TONE_SET.has(r.tone as string) ? (r.tone as FlashTone) : DEFAULT_SPEC.tone,
    // Unlike FlashConstraints.lineWeight (optional — "derive from style" for a
    // single piece), the plan-wide direction has no per-piece style to derive
    // from, so it always resolves to a concrete value.
    lineWeight: LINE_WEIGHT_SET.has(r.lineWeight as string)
      ? (r.lineWeight as FlashLineWeight)
      : 'medium',
    preamble: typeof r.preamble === 'string' ? r.preamble : '',
    styleAnchorBlobId: typeof r.styleAnchorBlobId === 'string' ? r.styleAnchorBlobId : undefined,
  };
}

export type CoercePlanOpts = {
  /**
   * Run the composition post-passes (role mix / size variety / zone coverage)
   * as well as the field-level coercion. Default true — a FRESH model proposal
   * has never been composed, and those passes are what stop it reading as a
   * sticker sheet.
   *
   * Pass false for a plan that has already been composed once and has since
   * been EDITED deliberately — by the user in the review panel, by the model
   * via revise.ts, or just read back off the sync wire. Re-composing an edited
   * plan silently reverts the edit: ask for a bigger filler and
   * finalizeSizeVariety shrinks it straight back, because "this filler is
   * oversized relative to the anchors" is exactly what it was asked to fix.
   * This is the same line rebalanceSittings already draws below — bookkeeping
   * (sittings) always re-runs, judgement-overriding passes don't.
   */
  compose?: boolean;
};

/**
 * Narrow an untrusted object — a model tool-call result, or a synced blob
 * written by a client running different code — into a valid SleevePlan.
 * `draftId` is supplied by the caller (a plan doesn't know its own draft
 * until it's attached to one) rather than trusted from `raw`.
 */
export function coerceSleevePlan(
  raw: unknown,
  draftId: string,
  opts: CoercePlanOpts = {},
): SleevePlan {
  const r = (raw ?? {}) as Partial<SleevePlan> & Record<string, unknown>;
  const now = Date.now();

  const piecesIn = Array.isArray(r.pieces) ? r.pieces : [];

  // The planner's tool schema emits a `sittingIndex` on every piece but no
  // `sittings` array — sittings are an emergent grouping, not something the
  // model is asked to enumerate. Clamping indices against a supplied array we
  // never receive collapsed every piece into sitting 0, so a ten-piece plan
  // read as one 21-hour session. Derive the count from the pieces themselves
  // whenever the array is absent.
  const sittingsIn = Array.isArray(r.sittings) ? r.sittings : [];
  const impliedCount = piecesIn.reduce<number>((max, p) => {
    const idx = Number((p as { sittingIndex?: unknown })?.sittingIndex);
    return Number.isFinite(idx) && idx + 1 > max ? Math.floor(idx) + 1 : max;
  }, 1);
  // Never zero sittings: every piece needs a sittingIndex to validly point
  // at, and "no sittings but sittingIndex must be 0" is a contradiction.
  const sittingSource = sittingsIn.length
    ? sittingsIn
    : Array.from({ length: Math.min(impliedCount, MAX_SITTINGS) }, () => ({}));
  const sittings = sittingSource.slice(0, MAX_SITTINGS).map((x, i) => coerceSitting(x, i));

  const pieces = piecesIn.slice(0, MAX_PIECES).map((p, i) => coercePiece(p, i, sittings.length));

  const base: SleevePlan = {
    id: typeof r.id === 'string' && r.id ? r.id : uid('plan'),
    draftId,
    theme: typeof r.theme === 'string' ? r.theme : '',
    artDirection: coerceArtDirection(r.artDirection),
    pieces,
    sittings,
    createdAt: typeof r.createdAt === 'number' ? r.createdAt : now,
    updatedAt: now,
  };

  // Sittings ALWAYS re-run — they're pure bookkeeping over order/estHours, and
  // a stale sitting total is just wrong regardless of who last touched the
  // plan. The three composition passes are opt-out; see CoercePlanOpts.compose.
  //
  // Composition pass order: role mix first (decides which pieces count as
  // anchor/filler for the size pass below), then size variety, then zone
  // coverage (uses role to pick a donor), then sittings (independent of all
  // three — it only reads order/estHours). See the "Composition post-pass"
  // block above for why each step is safe to re-run on every coercion.
  if (opts.compose === false) return finalizeSittings(base);
  return finalizeSittings(finalizeZoneCoverage(finalizeSizeVariety(finalizeRoleMix(base))));
}

// ---------------------------------------------------------------------------
// Composition post-pass
//
// Same principle as finalizeSittings below, applied to the rest of what makes
// a plan read as a SLEEVE instead of a row of stickers: which parts are
// arithmetic a model won't reliably do (counting anchors against a formula,
// comparing two sizes, checking that every limb region got touched at all)
// versus which parts are genuine judgement (which motif, which prose, which
// zone tells the right story). The former are redone here, deterministically.
//
// This runs inside coerceSleevePlan, which is called both on a FRESH model
// proposal and on every plan read back off the wire (see stateSync.ts's
// "every plan is run back through coerceSleevePlan" comment) — including on a
// ~2s sync poll. So every pass below must be a pure function of the plan's
// own fields and IDEMPOTENT: running it twice in a row must be a no-op the
// second time, or a plan a user is actively looking at would visibly drift
// under them. Each function's comment below shows why it converges.
// ---------------------------------------------------------------------------

/** Hard ceiling on anchor count, mirroring the formula SLEEVE_SYSTEM_PROMPT
 *  already states in prose (server/assistant.ts) — measured against the live
 *  model, prose alone did not hold: a 7-piece run came back with 3 anchors
 *  against the stated 1-2 cap. Counting how many pieces have role 'anchor'
 *  and comparing to a formula is arithmetic, so it's redone here rather than
 *  asked for a fourth time. */
function anchorCap(pieceCount: number): number {
  if (pieceCount <= 5) return 1;
  if (pieceCount <= 9) return 2;
  return 3;
}

/**
 * Demote excess anchors to 'support'. Keeps the earliest-`order` anchors (the
 * model's own sequencing already says which it considers most central) and
 * demotes the rest — never promotes, so a plan already at or under the cap is
 * untouched. Idempotent: after one pass, anchor count <= cap, so a second
 * pass finds nothing to demote.
 *
 * Deliberately does NOT try to manufacture the filler/connector pieces the
 * "filler+connector >= anchor count" rule also wants — inventing a piece
 * needs a zone, motifs, and a flowNote that actually reads as bridging two
 * neighbours, which is exactly the kind of judgement this file's header says
 * stays with the model. Capping anchors only shrinks the count the ratio has
 * to cover; whether the model actually drafted enough connective tissue is
 * tracked as a prompt problem, not fixed here.
 */
function finalizeRoleMix(plan: SleevePlan): SleevePlan {
  const cap = anchorCap(plan.pieces.length);
  const anchorsByOrder = plan.pieces
    .filter((p) => p.role === 'anchor')
    .sort((a, b) => a.order - b.order);
  if (anchorsByOrder.length <= cap) return plan;

  const demote = new Set(anchorsByOrder.slice(cap).map((p) => p.id));
  const pieces = plan.pieces.map((p) => (demote.has(p.id) ? { ...p, role: 'support' as PieceRole } : p));
  return { ...plan, pieces };
}

/** A plan where every piece is ~15x20 reads as a sticker sheet, not tattoo
 *  work — "anchors should read as bigger" is a size COMPARISON, which is
 *  arithmetic once role is decided. */
const ANCHOR_MIN_AREA_RATIO = 1.6;
const FILLER_MAX_AREA_RATIO = 0.6;

function area(p: PlannedPiece): number {
  return p.widthCm * p.heightCm;
}

/** Round to the nearest half-centimetre — a spec a tattoo artist would
 *  actually write down, not a sqrt-of-a-ratio float like 12.687001221722966
 *  bleeding into the UI. */
function roundToHalfCm(n: number): number {
  return Math.round(n * 2) / 2;
}

/** Rescale both dimensions by the same factor so a piece grows/shrinks
 *  without changing its aspect ratio, then reclamp into the same [2,35]
 *  bounds coercePiece itself enforces, and round to a size a human would
 *  actually write on a spec sheet (see roundToHalfCm). */
function scaleToArea(p: PlannedPiece, targetArea: number): PlannedPiece {
  const current = area(p);
  if (current <= 0 || targetArea <= 0) return p;
  const factor = Math.sqrt(targetArea / current);
  return {
    ...p,
    widthCm: roundToHalfCm(clampNum(p.widthCm * factor, 2, 35, p.widthCm)),
    heightCm: roundToHalfCm(clampNum(p.heightCm * factor, 2, 35, p.heightCm)),
  };
}

/**
 * Grow undersized anchors and shrink oversized filler/connector pieces so the
 * two groups read as visibly different scales, relative to each OTHER
 * group's average (not a fixed cm target, since a half-sleeve's "big" and a
 * full-sleeve's "big" aren't the same number).
 *
 * Idempotent by construction: this only ever grows an anchor or shrinks a
 * filler/connector, never the reverse, so on a second pass the anchor average
 * can only be the same or higher and the filler average the same or lower —
 * both thresholds move the same direction as the pieces already did, so
 * nothing that passed on call 1 can fail on call 2. The 10% slack in the
 * trigger comparisons (vs. the exact ratio used as the scale TARGET) exists
 * so half-centimetre rounding in scaleToArea can never leave a piece a hair
 * under threshold and get rescaled again next call — a real violation is
 * never within 10% of the line, only rounding noise is.
 */
function finalizeSizeVariety(plan: SleevePlan): SleevePlan {
  const anchors = plan.pieces.filter((p) => p.role === 'anchor');
  const smalls = plan.pieces.filter((p) => p.role === 'filler' || p.role === 'connector');
  // Nothing to compare against — leave sizes alone rather than judge a group
  // of one against itself.
  if (anchors.length === 0 || smalls.length === 0) return plan;

  const avgSmallArea = smalls.reduce((sum, p) => sum + area(p), 0) / smalls.length;
  const avgAnchorArea = anchors.reduce((sum, p) => sum + area(p), 0) / anchors.length;
  const minAnchorArea = avgSmallArea * ANCHOR_MIN_AREA_RATIO;
  const maxSmallArea = avgAnchorArea * FILLER_MAX_AREA_RATIO;

  const pieces = plan.pieces.map((p) => {
    if (p.role === 'anchor' && area(p) < minAnchorArea * 0.9) return scaleToArea(p, minAnchorArea);
    if ((p.role === 'filler' || p.role === 'connector') && area(p) > maxSmallArea * 1.1) {
      return scaleToArea(p, maxSmallArea);
    }
    return p;
  });
  return { ...plan, pieces };
}

/** Coarse anatomical grouping of SleeveZone, shoulder -> wrist. Mirrors the
 *  five-way split zones.ts's ZONE_BANDS table encodes geometrically (every
 *  zone's y-range there falls inside exactly one of these bands) — duplicated
 *  here rather than imported, for the same reason this file already
 *  duplicates SLEEVE_ZONES instead of importing from the placement module
 *  (see this file's header): the data layer stays independent of it. */
type ZoneBucket = 'upper-arm' | 'elbow' | 'upper-forearm' | 'lower-forearm' | 'wrist';

const ZONE_BUCKET: Record<SleeveZone, ZoneBucket> = {
  deltoid: 'upper-arm',
  'outer-bicep': 'upper-arm',
  'inner-bicep': 'upper-arm',
  'bicep-wrap': 'upper-arm',
  'elbow-outer': 'elbow',
  'elbow-ditch': 'elbow',
  'upper-outer-forearm': 'upper-forearm',
  'upper-inner-forearm': 'upper-forearm',
  'lower-outer-forearm': 'lower-forearm',
  'lower-inner-forearm': 'lower-forearm',
  'forearm-wrap': 'lower-forearm',
  'wrist-inner': 'wrist',
  'wrist-outer': 'wrist',
};

const ZONE_BUCKETS: ZoneBucket[] = ['upper-arm', 'elbow', 'upper-forearm', 'lower-forearm', 'wrist'];

/** The well-tolerated ("outer"/extensor) zone in each bucket — see zones.ts's
 *  `avoid: true` on elbow-ditch and wrist-inner. A bookkeeping nudge should
 *  never be the thing that quietly recommends a genuinely painful/poor-
 *  healing placement, so it always lands on the safe side of a bucket
 *  regardless of which side the donor piece came from. */
const BUCKET_REP_ZONE: Record<ZoneBucket, SleeveZone> = {
  'upper-arm': 'outer-bicep',
  elbow: 'elbow-outer',
  'upper-forearm': 'upper-outer-forearm',
  'lower-forearm': 'lower-outer-forearm',
  wrist: 'wrist-outer',
};

/**
 * Catch the exact "islands, not a sleeve" failure mode by the numbers: a
 * region with 3+ pieces while another region has none. Only ever moves a
 * filler/connector piece — their whole job is closing gaps, so relocating
 * one to a DIFFERENT gap costs the least narrative damage of any role (an
 * anchor or support piece's zone is bound up in its own story in a way a
 * filler's isn't). This is a coarse arithmetic nudge, not a placement engine:
 * it does NOT rewrite the moved piece's flowNote, so its prose may still
 * reference its old neighbours until the model or user revisits it — a real
 * limitation, not something this pass can fix without the judgement this
 * file's header says stays out of code.
 *
 * Idempotent: the loop below only stops once no bucket is empty, or no
 * crowded bucket has a filler/connector left to give up, and it never moves a
 * piece back toward where it came from, so a second call finds the same
 * stable state and does nothing.
 */
function finalizeZoneCoverage(plan: SleevePlan): SleevePlan {
  const pieces = [...plan.pieces];
  const bucketOf = (p: PlannedPiece) => ZONE_BUCKET[p.zone];

  for (let guard = 0; guard < ZONE_BUCKETS.length; guard++) {
    const counts = new Map<ZoneBucket, number>(ZONE_BUCKETS.map((b) => [b, 0]));
    for (const p of pieces) counts.set(bucketOf(p), (counts.get(bucketOf(p)) ?? 0) + 1);

    const emptyBucket = ZONE_BUCKETS.find((b) => counts.get(b) === 0);
    if (!emptyBucket) break;

    const crowded = [...counts.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]);
    let donorIndex = -1;
    for (const [bucket] of crowded) {
      donorIndex = pieces.findIndex(
        (p) => bucketOf(p) === bucket && (p.role === 'filler' || p.role === 'connector'),
      );
      if (donorIndex >= 0) break;
    }
    if (donorIndex < 0) break; // nothing left to donate — leave the gap honest

    pieces[donorIndex] = { ...pieces[donorIndex], zone: BUCKET_REP_ZONE[emptyBucket] };
  }

  return { ...plan, pieces };
}

/** Longest single session worth booking. Past this you're not being brave,
 *  you're being tattooed for six hours. */
const MAX_SITTING_HOURS = 4.5;

/**
 * Re-derive `sittingIndex` for every piece from `estHours`, deterministically.
 *
 * The model's own grouping is treated as ADVISORY and overwritten here. This
 * isn't distrust for its own sake — it was measured. Across ten live runs the
 * planner was asked, three different ways (a running-sum cap, a per-piece
 * deterministic rule, and a lower temperature), to keep sittings under about
 * four hours. Every phrasing reduced the violations and none eliminated them:
 * the last run still booked two sittings at 6h and 7h with three pieces each,
 * directly against an explicit instruction.
 *
 * That is a predictable failure. Summing a column and cutting it into bins is
 * arithmetic performed with no visible scratch space inside a single-shot
 * function call, and a language model is the wrong tool for it. Twelve numbers
 * and a threshold is four lines of code, so do it in code and stop asking.
 *
 * The model still decides the ORDER (which is genuine judgement — pain,
 * healing, what should be on the skin first); this only decides where the cuts
 * between sessions fall.
 */
export function finalizeSittings(plan: SleevePlan): SleevePlan {
  const inOrder = [...plan.pieces].sort((a, b) => a.order - b.order);

  let index = 0;
  let running = 0;
  for (const piece of inOrder) {
    // A piece at or over the budget on its own always starts a fresh sitting,
    // rather than being wedged onto the end of a full one.
    if (running > 0 && running + piece.estHours > MAX_SITTING_HOURS) {
      index++;
      running = 0;
    }
    piece.sittingIndex = Math.min(index, MAX_SITTINGS - 1);
    running += piece.estHours;
  }

  const count = Math.min(index + 1, MAX_SITTINGS);
  const sittings: Sitting[] = Array.from({ length: count }, (_, i) => {
    const existing = plan.sittings[i];
    const hours = plan.pieces
      .filter((piece) => piece.sittingIndex === i)
      .reduce((sum, piece) => sum + piece.estHours, 0);
    return {
      index: i,
      label: existing?.label?.trim() || `sitting ${i + 1}`,
      // Always the sum of what's actually booked in. Letting the model assert
      // this separately from the pieces guarantees the two drift apart.
      estHours: Math.round(hours * 10) / 10,
    };
  });

  return { ...plan, sittings };
}

/**
 * Re-derive sittings after the user edits a plan by hand.
 *
 * Deliberately NOT the full coercion pass. Once someone has dropped a piece or
 * changed a role, re-running the composition post-passes would silently undo
 * their decision — `finalizeRoleMix` would happily demote an anchor they just
 * promoted. But sittings are pure bookkeeping over `estHours` and `order`, so
 * leaving them stale after an edit is just wrong: drop a three-hour piece and
 * the session it belonged to should shrink, not keep quoting the old total.
 *
 * Exported for the review panel, which owns hand-edits and cannot reach the
 * private post-passes.
 */
export function rebalanceSittings(plan: SleevePlan): SleevePlan {
  return finalizeSittings(plan);
}
