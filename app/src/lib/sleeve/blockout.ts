// "Plan my sleeve" preview layer: turn a resolved SleevePlan into design
// layers the 3D arm can actually draw, BEFORE any art has been generated.
//
// This module does NOT invent a new renderer. Arm3D.tsx's drawLayerOnTexture
// already draws a rounded-rect swatch fill plus the layer's name whenever a
// layer has no imageBlobId, and swaps in the real image the moment one is
// set. So the entire job here is feeding that renderer well: pick a
// position/size (via zones.ts + place.ts), pick a colour that communicates
// the piece's ROLE in the composition, pick a label that's actually useful,
// and — the part the owner explicitly asked for — reuse a library tile the
// user already has instead of a flat colour block wherever one plausibly
// fits.
//
// Side-effecting by design, like captureToPiece.ts / draftBinding.ts: this
// reads/writes useDesignStore (the layers the arm renders) and
// useSleevePlanStore (so `layerId` sticks to the piece across reloads/syncs,
// not just in the object this call happens to return).

import { resolvePlan } from './zones';
import { rebalanceSittings } from './types';
import type { PieceRole, PlannedPiece, SleevePlan } from './types';
import type { Arm, Layer } from '../types';
import { useDesignStore } from '../../stores/designStore';
import { useSleevePlanStore } from '../../stores/sleevePlanStore';
import { useLibraryStore, type LibraryTile } from '../../stores/libraryStore';

// ---------------------------------------------------------------------------
// Role palette
// ---------------------------------------------------------------------------

/**
 * One colour per PieceRole, chosen so the composition reads as "here's the
 * dominant stuff, here's what's filling in around it" at a glance — the
 * whole point of colouring by role instead of the designStore's existing
 * round-robin `palette` (which exists to tell adjacent pieces apart, not to
 * tell anchors from filler).
 *
 * Each colour is checked (WCAG relative-luminance contrast) against the
 * arm's skin tone (#e8d8c4, a light warm beige) AND against white — the
 * colour the label text is drawn in (see drawLayerOnTexture) — so both the
 * block and its own label stay legible:
 *
 *   role       colour     vs skin   vs white(label)
 *   anchor     #c94a30    3.3:1     4.7:1   — same warm-red family as the
 *                                             app's own selection/accent
 *                                             colour (rgba(231,86,58,…) in
 *                                             drawSelectionOnTexture) — reuse
 *                                             the hue the rest of the UI
 *                                             already uses to mean "the
 *                                             important one".
 *   support    #35617f    4.8:1     6.6:1   — a steady, confident blue;
 *                                             visibly secondary to anchor's
 *                                             warmth without disappearing.
 *   connector  #6b4e91    4.8:1     6.7:1   — a distinct hue on purpose:
 *                                             connectors are background
 *                                             linework meant to be READ AS a
 *                                             transition, not confused with
 *                                             either neighbour it's bridging.
 *   filler     #8f7f66    2.8:1     3.9:1   — deliberately the closest of the
 *                                             four to the skin tone itself.
 *                                             Filler's whole job is staying
 *                                             out of the way; a filler block
 *                                             that pops as hard as an anchor
 *                                             would misrepresent the plan.
 *                                             3.9:1 still clears WCAG AA's
 *                                             3:1 large-text minimum for the
 *                                             28px label, so it stays honest
 *                                             rather than becoming a colour
 *                                             a user can't read at all.
 *
 * Anchor and filler are the two ends of that "how much does this dominate"
 * question and deliberately sit at the LOW end of the contrast range against
 * skin (2.6-3.3ish) rather than the high end — a screaming-bright anchor
 * block would read as "generated art", which it explicitly is not yet.
 */
export const ROLE_COLORS: Record<PieceRole, string> = {
  anchor: '#c94a30',
  support: '#35617f',
  connector: '#6b4e91',
  filler: '#8f7f66',
};

// ---------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------

// drawLayerOnTexture fillText's the label raw, with no wrapping/clipping of
// its own (see its `ctx.fillText(layer.name, …)` call) — an unbounded title
// would just run past the block's edge and over whatever's next to it. This
// is the one place that has to enforce a cap, not the renderer.
const MAX_NAME_LEN = 42;

/**
 * Label a blockout layer with the piece's title AND enough of its role/
 * estimate to be useful at a glance — "piece 3" (the old addLayer default)
 * told a user nothing they could plan a sitting around. Role tells them how
 * load-bearing this block is to the overall composition; hours tells them
 * roughly what they're committing to. Both survive being demoted to a small
 * block anyway, since drawLayerOnTexture only draws the label once the block
 * is bigger than 80x28px — the pieces too small to read a label are also too
 * small for the role/hours suffix to matter.
 */
export function nameForPiece(piece: PlannedPiece): string {
  const suffix = ` · ${piece.role} · ${piece.estHours}h`;
  const budget = Math.max(8, MAX_NAME_LEN - suffix.length);
  const title =
    piece.title.length > budget ? `${piece.title.slice(0, budget - 1)}…` : piece.title;
  return `${title}${suffix}`;
}

// ---------------------------------------------------------------------------
// Stand-in matching
// ---------------------------------------------------------------------------

export type StandInMatch = { tile: LibraryTile; score: number };

// Small connective words dropped before scoring so "vines and roses" doesn't
// pick up a free point of overlap against "coffee and cherries" just because
// they share "and". Not an exhaustive stopword list — motif/prompt text is
// short and mostly nouns, so this only needs to catch the common glue words.
const STOPWORDS = new Set(['and', 'the', 'with', 'for', 'from', 'of', 'a', 'an']);

/** Exported for novelty.ts, which compares two PLANS the same way this file
 *  compares a piece to a library tile — one tokenizer, one stopword list. A
 *  second copy would drift, and then "these two plans are identical" and "this
 *  tile matches this piece" would disagree about what a word is. */
export function tokenizeWords(...groups: Array<string | string[] | undefined>): Set<string> {
  const words = new Set<string>();
  for (const group of groups) {
    if (!group) continue;
    const strings = Array.isArray(group) ? group : [group];
    for (const s of strings) {
      for (const raw of s.toLowerCase().split(/[^a-z0-9]+/)) {
        if (raw.length > 2 && !STOPWORDS.has(raw)) words.add(raw);
      }
    }
  }
  return words;
}

// Overlap coefficient (intersection / smaller set) rather than Jaccard
// (intersection / union): a tile with a long, rambling prompt shouldn't score
// worse than a terse one just because its word set is bigger. What matters is
// whether the WORDS THE PIECE ASKS FOR are covered, not how much unrelated
// text the tile also has.
function overlapCoefficient(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / Math.min(a.size, b.size);
}

// Weights sum to 1.0. Motif overlap dominates on purpose — see findStandIn's
// hard gate below for why subject/style alone can never qualify a tile.
const WEIGHT_MOTIF = 0.65;
const WEIGHT_SUBJECT = 0.25;
const WEIGHT_STYLE = 0.1;

/** Below this, a match is "technically nonzero" but not something a user
 *  would recognize as their piece. Chosen so subject+style agreement alone
 *  (0.25 + 0.10 = 0.35) can NEVER clear it on their own — motif overlap is
 *  required to do real work, not just tip an already-decided match over the
 *  line. See the module doc: a wrong stand-in is worse than an honest empty
 *  block, so this errs conservative rather than "helpful". */
export const STAND_IN_THRESHOLD = 0.5;

/**
 * Score how well an existing library tile could stand in for `piece` before
 * its own art exists. Matches on shared motif words first (piece.motifs +
 * piece.title against tile.motifs + tile.prompt), then subject, then style —
 * in that priority order, not just that weighting: a tile with ZERO shared
 * words is rejected outright regardless of how well subject/style agree,
 * because "same subject, same style, entirely different subject matter" is
 * exactly the kind of confident-looking wrong answer this function exists to
 * avoid. Returns the winning {tile, score} so callers/UI can show "using
 * your existing X" (and could show the score if they want a confidence
 * hint), or null when nothing clears the bar.
 *
 * Deliberately does NOT weigh size compatibility — a 3cm tile standing in for
 * a 20cm anchor will stretch oddly (drawLayerImage stretches to fill the
 * dest rect, see Arm3D.tsx). Accepted trade-off: the BLOCK's position/size on
 * the arm is still exactly what the resolver computed either way, and a
 * stretched real image is still more informative for judging composition
 * than a colour rect. Flagged here rather than silently fixed because it's a
 * real, known weakness of this scoring — not a "solved" problem.
 */
/**
 * How far a stand-in's proportions may differ from the planned piece.
 *
 * Arm3D's painter stretches an image to fill the layer's cm rect, so a square
 * tile standing in for a tall wrap panel is drawn squashed. The whole reason
 * the blockout exists is to judge composition before paying for art — a
 * preview showing a distorted version of a piece you already own is answering
 * the question wrongly, which is worse than showing an honest empty block.
 *
 * Note this is the same class of bug that shipped in the generation path: the
 * provider echoed requested cm back while returning a different aspect, and
 * every wrap piece was drawn ~2.3x squashed until it was fixed at the source.
 * Don't reintroduce it here.
 */
const MAX_ASPECT_RATIO_DRIFT = 1.6;

function aspectIsCompatible(piece: PlannedPiece, tile: LibraryTile): boolean {
  const pieceAspect = piece.widthCm / piece.heightCm;
  const tileAspect = tile.widthCm / tile.heightCm;
  if (!Number.isFinite(pieceAspect) || !Number.isFinite(tileAspect)) return false;
  if (pieceAspect <= 0 || tileAspect <= 0) return false;
  const drift = Math.max(pieceAspect / tileAspect, tileAspect / pieceAspect);
  return drift <= MAX_ASPECT_RATIO_DRIFT;
}

export function findStandIn(
  piece: PlannedPiece,
  artStyle: string,
  tiles: LibraryTile[],
  excludeTileIds: ReadonlySet<string> = new Set(),
): StandInMatch | null {
  // A flagged piece names a specific real person/pet ("my daughter", "our
  // dog Biscuit"). No tile in the library depicts THAT subject — reusing any
  // other tile here would be a confident-looking wrong face, which is worse
  // than an honest empty block (see types.ts's PlannedPiece.needsPhoto doc
  // for why this flag exists at all).
  if (piece.needsPhoto) return null;

  const pieceWords = tokenizeWords(piece.motifs, piece.title);
  if (pieceWords.size === 0) return null; // nothing concrete to match against

  let best: StandInMatch | null = null;
  for (const tile of tiles) {
    if (tile.archived) continue;
    if (excludeTileIds.has(tile.id)) continue;

    const tileWords = tokenizeWords(tile.motifs, tile.prompt);
    const motifOverlap = overlapCoefficient(pieceWords, tileWords);
    if (motifOverlap <= 0) continue; // the hard gate — see function doc
    if (!aspectIsCompatible(piece, tile)) continue;

    const subjectMatch = piece.subject !== 'auto' && piece.subject === tile.subject;
    const styleMatch = !!tile.style && tile.style === artStyle;

    const score =
      motifOverlap * WEIGHT_MOTIF +
      (subjectMatch ? WEIGHT_SUBJECT : 0) +
      (styleMatch ? WEIGHT_STYLE : 0);

    if (score >= STAND_IN_THRESHOLD && (!best || score > best.score)) {
      best = { tile, score };
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// applyBlockout / clearBlockout
// ---------------------------------------------------------------------------

/** What a placed piece's layer is actually showing, for the UI to explain
 *  itself ("using your existing coffee branch flash" vs "no match yet — an
 *  empty block" vs "this one's already generated"). */
export type BlockoutKind = 'art' | 'stand-in' | 'block';

export type PieceBlockoutOutcome = {
  kind: BlockoutKind;
  layerId: string;
  /** Set only for kind 'stand-in' or 'art' — the library tile whose image the
   *  layer is currently showing. */
  tileId?: string;
  /** Set only for kind 'stand-in' — findStandIn's score for the match, so the
   *  UI can hedge ("a decent match" vs just asserting it). */
  standInScore?: number;
};

export type ApplyBlockoutResult = {
  /** Every piece resolvePlan managed to place, keyed by piece id. */
  outcomes: Record<string, PieceBlockoutOutcome>;
  /** Pieces resolvePlan couldn't fit anywhere, with a human-readable reason
   *  (passed straight through from place.ts). No layer is created for these
   *  — and any layer a PREVIOUS apply created for one (arm re-measured,
   *  plan edited) is torn down, so a piece that no longer fits doesn't leave
   *  a stale block floating at its last good position. */
  unplaced: Array<{ pieceId: string; reason: string }>;
  /** Pieces the solver placed SMALLER than the plan asked for (bounded by
   *  place.ts's shrink floor). Their plan cm has already been written back to
   *  the placed cm — this list exists so the UI can SAY so ("fitted at
   *  8.4x10.1cm") instead of the resize passing silently. */
  fitted: Array<{
    pieceId: string;
    fromWidthCm: number;
    fromHeightCm: number;
    widthCm: number;
    heightCm: number;
  }>;
};

export type ApplyBlockoutOpts = {
  /** Override for findStandIn's cutoff — tests use this to force/forbid a
   *  match without fighting the real scoring; production callers should
   *  leave it at STAND_IN_THRESHOLD. */
  standInThreshold?: number;
};

/** Reverse-lookup: which library tile (if any) is currently fronting this
 *  blob. Background-strip toggles mean a tile can front a layer via any of
 *  three blob ids (see LibraryTile's origBlobId/strippedBlobId doc) — matched
 *  the same way layerName.ts's layerDisplayName does it. */
function tileIdForBlobId(tiles: LibraryTile[], blobId: string | undefined): string | undefined {
  if (!blobId) return undefined;
  return tiles.find(
    (t) => t.imageBlobId === blobId || t.origBlobId === blobId || t.strippedBlobId === blobId,
  )?.id;
}

/** Whatever tile `piece` is CURRENTLY showing, whether that's real generated
 *  art (piece.tileId is authoritative for that — it's set independently of
 *  any layer) or a previous stand-in pick (read off the layer it owns, since
 *  that's the only place a stand-in choice is recorded). */
function currentTileId(
  piece: PlannedPiece,
  layers: Layer[],
  tiles: LibraryTile[],
): string | undefined {
  if (piece.tileId) return piece.tileId;
  const layer = piece.layerId ? layers.find((l) => l.id === piece.layerId) : undefined;
  return tileIdForBlobId(tiles, layer?.imageBlobId);
}

/** True when `patch` would actually change something on `layer` — see its
 *  call site for why this guard exists (avoiding no-op history entries). */
function layerNeedsPatch(layer: Layer, patch: Partial<Layer>): boolean {
  return (Object.keys(patch) as Array<keyof Layer>).some((key) => layer[key] !== patch[key]);
}

/**
 * Resolve `plan`'s pieces onto `arm` and create/update/reconcile one design
 * layer per PLACED piece — reusing `piece.layerId` when it already has one,
 * so calling this twice (arm re-measured, plan edited, or just "refresh the
 * preview") updates existing blocks in place instead of piling up
 * duplicates. Every layer is stamped region:'arm' explicitly — sleeve
 * planning doesn't reach the back panel (see ManualDrop's doc), and the
 * caller's `activeRegion` could legitimately be 'back' if that's what Studio
 * happens to be showing when this runs.
 *
 * Obstacles for the resolver are every OTHER arm-region layer already on the
 * design (this plan's own prior layers are excluded, or a piece would
 * "collide" with its own last position on every re-apply and get nudged
 * sideways for no reason) — hidden layers included, per place.ts's Obstacle
 * doc: hidden still means "there", not "gone".
 *
 * Persists `layerId` back onto the plan via sleevePlanStore.updatePiece
 * (keyed off `plan.draftId`) rather than just returning a patched plan
 * object, so the id survives a reload/sync the same way every other plan
 * field does — a caller that only kept the return value in memory would
 * silently duplicate layers on the next apply after a refresh.
 */
export function applyBlockout(
  plan: SleevePlan,
  arm: Arm,
  opts: ApplyBlockoutOpts = {},
): ApplyBlockoutResult {
  const threshold = opts.standInThreshold ?? STAND_IN_THRESHOLD;
  const design = useDesignStore.getState();
  const planStore = useSleevePlanStore.getState();
  const { tiles } = useLibraryStore.getState();

  const planLayerIds = new Set(
    plan.pieces.map((p) => p.layerId).filter((id): id is string => !!id),
  );
  const obstacles = design.layers
    .filter((l) => (l.region ?? 'arm') === 'arm' && !planLayerIds.has(l.id))
    .map((l) => ({
      id: l.id,
      angleDeg: l.angleDeg,
      y: l.y,
      widthCm: l.widthCm,
      heightCm: l.heightCm,
    }));

  const { placed, unplaced } = resolvePlan(plan, arm, obstacles);
  const pieceById = new Map(plan.pieces.map((p) => [p.id, p]));
  const outcomes: Record<string, PieceBlockoutOutcome> = {};
  const fitted: ApplyBlockoutResult['fitted'] = [];

  // Every tile already spoken for by SOME piece in this plan — real
  // generated art and prior stand-in picks alike — seeded once up front and
  // then kept live as the loop below hands out new picks. A snapshot
  // re-derived from useDesignStore.getState() partway through wouldn't see
  // layers THIS SAME loop just created, which would let two pieces processed
  // back-to-back both claim the same tile; mutating one local set as we go
  // is what actually enforces "never twice in one plan" within a call, not
  // just across separate calls.
  const claimedTileIds = new Set<string>();
  for (const p of plan.pieces) {
    const tid = currentTileId(p, design.layers, tiles);
    if (tid) claimedTileIds.add(tid);
  }

  for (const resolved of placed) {
    const piece = pieceById.get(resolved.pieceId);
    if (!piece) continue; // resolvePlan echoed an id that isn't in this plan — ignore, don't crash

    let kind: BlockoutKind;
    let imageBlobId: string | undefined;
    let swatch: string;
    let tileId: string | undefined;
    let standInScore: number | undefined;

    const generatedTile = piece.tileId ? tiles.find((t) => t.id === piece.tileId) : undefined;
    if (generatedTile) {
      // Real art already exists for this piece (a previous generation run) —
      // show it as-is. Never route an already-generated piece through
      // stand-in matching; that would be a strictly worse image than the
      // one it actually got.
      kind = 'art';
      imageBlobId = generatedTile.imageBlobId;
      swatch = generatedTile.swatch;
      tileId = generatedTile.id;
    } else {
      // Free this piece's OWN previous pick (if any) before matching, so a
      // piece that already stood in for tile X on a prior call is allowed to
      // match tile X again — "claimed by someone ELSE" is the rule, not
      // "claimed by anyone including yourself".
      const selfTileId = currentTileId(piece, design.layers, tiles);
      if (selfTileId) claimedTileIds.delete(selfTileId);

      const match = findStandIn(piece, plan.artDirection.style, tiles, claimedTileIds);
      // findStandIn's own threshold is STAND_IN_THRESHOLD; opts.standInThreshold
      // only widens/narrows what counts as a hit for the CALLER's purposes
      // (tests), so re-check here rather than threading the override into
      // findStandIn's signature and complicating its "pure scorer" contract.
      if (match && match.score >= threshold) {
        kind = 'stand-in';
        imageBlobId = match.tile.imageBlobId;
        swatch = match.tile.swatch;
        tileId = match.tile.id;
        standInScore = match.score;
        claimedTileIds.add(match.tile.id);
      } else {
        kind = 'block';
        imageBlobId = undefined;
        swatch = ROLE_COLORS[piece.role];
        // selfTileId (if any) stays freed — this piece no longer matches it,
        // so a later piece in this same loop is free to claim it instead.
      }
    }

    const patch: Partial<Layer> = {
      region: 'arm',
      name: nameForPiece(piece),
      angleDeg: resolved.angleDeg,
      y: resolved.y,
      widthCm: resolved.widthCm,
      heightCm: resolved.heightCm,
      swatch,
      imageBlobId,
    };

    let layerId = piece.layerId;
    const existingLayer = layerId ? design.layers.find((l) => l.id === layerId) : undefined;
    if (layerId && existingLayer) {
      // Skip the write entirely when nothing actually changed — re-applying
      // an unmodified plan (e.g. a re-render-triggered refresh) would
      // otherwise push a new undo/history entry for every block on every
      // call, burying whatever the user actually did under no-op noise.
      if (layerNeedsPatch(existingLayer, patch)) design.updateLayer(layerId, patch);
    } else {
      layerId = design.addLayer(patch);
    }

    // ONE-TRUTH WRITE-BACK. The solver may have placed the piece smaller than
    // the plan asked (bounded by place.ts's shrink floor). Before this, the
    // resolved cm went only onto the LAYER: the arm showed one size while the
    // plan rows, chips, and sittings math kept quoting the requested one, and
    // no surface admitted the discrepancy. Patching the piece to the placed
    // cm makes the plan the arm's mirror — and because the next resolve
    // starts from the written-back size (fit == 1), this converges instead of
    // re-shrinking on every apply. estHours scales with the placed AREA
    // (bounded by the same floor, so at most ~halved): quoting the full
    // sitting estimate for art that shrank is the same lie in hours.
    const sizeChanged =
      Math.abs(piece.widthCm - resolved.widthCm) > 1e-6 ||
      Math.abs(piece.heightCm - resolved.heightCm) > 1e-6;
    const piecePatch: Partial<PlannedPiece> = {};
    if (layerId !== piece.layerId) piecePatch.layerId = layerId;
    if (sizeChanged) {
      piecePatch.widthCm = resolved.widthCm;
      piecePatch.heightCm = resolved.heightCm;
      const requestedArea = piece.widthCm * piece.heightCm;
      const areaRatio =
        requestedArea > 0 ? (resolved.widthCm * resolved.heightCm) / requestedArea : 1;
      // Half-hour granularity, never below the 0.5h a sitting slot can hold —
      // same bounds coercePiece enforces.
      piecePatch.estHours = Math.max(0.5, Math.round(piece.estHours * areaRatio * 2) / 2);
      fitted.push({
        pieceId: piece.id,
        fromWidthCm: piece.widthCm,
        fromHeightCm: piece.heightCm,
        widthCm: resolved.widthCm,
        heightCm: resolved.heightCm,
      });
    }
    if (Object.keys(piecePatch).length > 0) {
      planStore.updatePiece(plan.draftId, piece.id, piecePatch);
    }

    outcomes[piece.id] = { kind, layerId, tileId, standInScore };
  }

  // A piece that used to place (and so owns a layerId) but doesn't THIS time
  // — arm re-measured smaller, plan edited, a neighbour now blocks it — must
  // not leave its old block sitting at a stale position pretending to still
  // be part of the plan.
  const placedIds = new Set(placed.map((p) => p.pieceId));
  for (const piece of plan.pieces) {
    if (placedIds.has(piece.id) || !piece.layerId) continue;
    if (design.layers.some((l) => l.id === piece.layerId)) {
      design.removeLayer(piece.layerId);
    }
    planStore.updatePiece(plan.draftId, piece.id, { layerId: undefined });
  }

  // Fitted pieces changed estHours, so the sitting groupings/totals derived
  // from them are now stale — re-run the bookkeeping pass (and ONLY that
  // pass; see rebalanceSittings' doc) over the store's post-write-back plan.
  if (fitted.length > 0) {
    const latest = useSleevePlanStore.getState().plans[plan.draftId];
    if (latest) planStore.setPlan(plan.draftId, rebalanceSittings(latest));
  }

  return { outcomes, unplaced, fitted };
}

/**
 * Remove every layer this plan owns (via `piece.layerId`) and clear those
 * ids off the plan. Ownership is tracked purely by that id, never by
 * content — a piece whose block was later upgraded to a stand-in or to real
 * generated art is still "this plan's layer" and gets cleared with the rest.
 * A layer the user placed by hand was never assigned to any piece.layerId,
 * so it's structurally impossible for this to touch it.
 */
export function clearBlockout(plan: SleevePlan): void {
  const design = useDesignStore.getState();
  const planStore = useSleevePlanStore.getState();

  for (const piece of plan.pieces) {
    if (!piece.layerId) continue;
    if (design.layers.some((l) => l.id === piece.layerId)) {
      design.removeLayer(piece.layerId);
    }
    planStore.updatePiece(plan.draftId, piece.id, { layerId: undefined });
  }
}
