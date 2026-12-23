// "Plan my sleeve" → real art. Turns a batch of already-blocked-out
// PlannedPieces into actual generated flash, landing images on the arm one at
// a time as they arrive — the step between "here's a plan of coloured
// rectangles" and "here's a couple of real hero pieces", which is
// deliberately NOT "generate all ten up front" (see the module's e2e spec /
// PR description for why: cost + wait time on a feature people will use to
// browse options, not commit blind).
//
// This reuses the SAME pipeline captureToPiece.ts documents itself as
// following: build constraints → build prompt → getProvider().generateFlash →
// putFlashBlob → libraryStore.addTile → place. The one real difference is
// WHERE placement comes from. Capture creates a brand-new layer; a sleeve
// piece already has one — applyBlockout (lib/sleeve/blockout.ts) put a
// coloured block there before this ever runs — so "placing" a piece here
// means pointing that EXISTING layer's imageBlobId at the freshly generated
// image. Nothing about the layer's position or size changes: the block IS
// the tattoo the instant its pixels land.

import { getProvider } from '../ai';
import { buildPrompt } from '../ai/prompt';
import type { FlashConstraints, FlashGenRequest, FlashOrientation } from '../ai/types';
import { putFlashBlob } from '../storage/flashStore';
import { useLibraryStore, type LibraryTile } from '../../stores/libraryStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useDesignStore } from '../../stores/designStore';
import { useSleevePlanStore } from '../../stores/sleevePlanStore';
// applyBlockout is the ONLY
// placement authority in the app (place.ts's packer lives underneath it); a
// second placement implementation here would be exactly the kind of drift the
// codebase has already been bitten by once (see zones.ts's SleeveZone comment
// on the SLEEVE_ZONES/server enum divergence).
import { applyBlockout, ROLE_COLORS } from './blockout';
import type { ArtDirection, PlannedPiece, SleevePlan } from './types';
import type { Arm } from '../types';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type GenerateProgress = {
  pieceId: string;
  status: 'generating' | 'generated' | 'failed';
  error?: string;
};

export type GeneratePiecesOpts = {
  onProgress?: (p: GenerateProgress) => void;
  signal?: AbortSignal;
  concurrency?: number;
};

export type GeneratePiecesResult = {
  generated: string[];
  failed: Array<{ pieceId: string; error: string }>;
};

// /api/generate is capped at 20 requests/60s PER ACCOUNT (server/auth.ts's
// rateLimitOk default), and one image measures ~10-20s on gpt-image-2 at
// quality:'low' (server/providers/openai.ts's own bake-off numbers: avg
// 20.1s/peak 28.7s at 'low'). Two in flight roughly halves wall-clock without
// getting anywhere near the rate ceiling (2 workers × ~3 requests/min each is
// nowhere near 20/60s); three is still safe but buys little once a single
// request already takes 10-20s. Higher only trades a rate-limit 429 (which
// this module then has to eat as a mid-run backoff anyway) for a few seconds
// saved.
const DEFAULT_CONCURRENCY = 2;

/** ServerProvider (lib/ai/providers/server.ts) surfaces a non-2xx /api/generate
 *  response as `Error("server: <status> <body>")` — this is the only place
 *  that string shape is parsed, so if that provider's error format ever
 *  changes this constant is the one thing to update. */
const RATE_LIMIT_MESSAGE = /\bserver:\s*429\b/;

// ---------------------------------------------------------------------------
// Prompt assembly
// ---------------------------------------------------------------------------

/**
 * Orientation isn't stored on a PlannedPiece (only widthCm/heightCm are) —
 * buildPrompt needs one anyway, so derive it the same way flashOptions.ts's
 * SIZE_PRESETS imply it for their own width/height pairs (long-wrap ~0.29,
 * standard ~0.82, square 1, banner ~2.75): comfortably wide bands around 1:1
 * so a piece a few millimetres off square still reads as 'square' rather than
 * flip-flopping the label.
 */
function orientationForSize(widthCm: number, heightCm: number): FlashOrientation {
  const ratio = widthCm / heightCm;
  if (ratio > 1.15) return 'horizontal';
  if (ratio < 0.87) return 'vertical';
  return 'square';
}

/**
 * Build the FlashConstraints for one piece. `widthCm`/`heightCm` come from
 * the ACTUAL on-arm layer, not `piece.widthCm`/`heightCm` — place.ts's
 * shrink ladder (see place.ts's DEFAULT_SHRINK_STEPS) may have shrunk a piece
 * to fit its band, and the layer is the one thing that reflects that. Asking
 * the model to fill detail budgeted for the piece's ASPIRATIONAL size, when
 * the block on skin ended up smaller, is exactly the kind of size/prompt
 * mismatch the recent "honour the inches setting everywhere" fix (9a52f10)
 * was about — don't reintroduce a version of it here.
 */
function constraintsForPiece(
  piece: PlannedPiece,
  layerSize: { widthCm: number; heightCm: number },
  art: ArtDirection,
): FlashConstraints {
  return {
    widthCm: layerSize.widthCm,
    heightCm: layerSize.heightCm,
    orientation: orientationForSize(layerSize.widthCm, layerSize.heightCm),
    fill: art.fill,
    background: 'transparent',
    composition: piece.composition,
    tone: art.tone,
    lineWeight: art.lineWeight,
    subject: piece.subject,
  };
}

/**
 * The prompt text handed to buildPrompt's `text` param. `ArtDirection.preamble`
 * is PREPENDED VERBATIM ahead of the piece's own prompt fragment — this is the
 * actual coherence mechanism the whole feature exists for (see ArtDirection's
 * own doc comment). Ten pieces generated with ten independently-invented
 * prompts is the failure mode this function's one job is to prevent; every
 * call in this module routes through here rather than composing text ad hoc.
 *
 * Deliberately excludes `piece.flowNote` — its own doc is explicit that it's
 * planning narrative ("hides the forearm seam"), never image-generation text;
 * an image model fed that phrase will happily draw a seam.
 */
function promptTextForPiece(piece: PlannedPiece, art: ArtDirection): string {
  return [art.preamble.trim(), piece.prompt.trim()].filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// generatePieces
// ---------------------------------------------------------------------------

/**
 * Generate real art for a batch of already-planned, already-blocked-out
 * pieces, landing each one on the arm as it completes.
 *
 * Preflight: calls `applyBlockout(plan, arm)` once before doing any paid
 * work. This is why `arm` is a parameter at all — a resumed run (tab closed
 * mid-generation, reopened later) has no guarantee the caller re-ran the
 * blockout pass first, and without a current layerId per piece there is
 * nothing for progressive placement to update. applyBlockout is idempotent
 * (it skips writing a layer patch that wouldn't change anything — see its own
 * `layerNeedsPatch` guard), so calling it here is a correctness backstop, not
 * churn: an already-current plan sees no extra writes.
 *
 * Per piece, in order:
 *   1. `needsPhoto` pieces are skipped outright (see PlannedPiece.needsPhoto's
 *      doc) — a real person/pet needs the photo-conditioned path, and
 *      text-to-image would confidently draw a stranger.
 *   2. A piece with no on-arm block (resolvePlan couldn't fit it) fails fast,
 *      before spending anything — there's nowhere to place the result even if
 *      generation succeeded.
 *   3. Otherwise: build the coherent prompt, call the provider, upload the
 *      blob, add a library tile, and — the money shot — point the piece's
 *      EXISTING layer at the new image. Status/tileId are written back onto
 *      the plan via sleevePlanStore.updatePiece as each of these happens, so
 *      a closed tab mid-run leaves a plan a caller can resume by re-invoking
 *      this with only the pieceIds still not 'generated'.
 *
 * A per-piece failure is caught, recorded in `failed`, and does NOT stop the
 * run — the piece's block (colour or a prior generation) is left exactly as
 * it was, so one bad generation never costs the composition. Failure detail
 * distinguishes a 429 (rate limited — see the concurrency note below) from
 * every other error, but both land in the same `failed` bucket; only the
 * concurrency ratchet reacts to the distinction.
 *
 * Concurrency starts at `opts.concurrency ?? 2` and can only ever drop to 1
 * within a single call, the first time any piece comes back rate-limited —
 * never back up again this run. A worker whose own index is no longer under
 * the live limit simply stops pulling new work, which lets the one surviving
 * worker drain the rest serially without any of the surrounding machinery
 * needing to know the limit changed.
 *
 * Cancellation (`opts.signal`) is checked between pieces, never mid-request:
 * ServerProvider's postGenerate (lib/ai/providers/server.ts) owns its own
 * internal AbortController and doesn't accept an external one, so an in-flight
 * generateFlash() call cannot actually be interrupted from here without
 * changing that shared provider — out of this module's scope, and the wrong
 * fix anyway per the honesty requirement below. Once `signal.aborted` is true,
 * no NEW piece starts, but a call already in flight is allowed to finish (and
 * its result — success or failure — still lands normally): the request has
 * already been sent and, for a paid provider, already billed, so pretending
 * to cancel it would just throw away a result that was paid for either way.
 * Every piece never dispatched is reported in `failed` with a 'cancelled'
 * reason rather than silently vanishing from both `generated` and `failed`.
 */
export async function generatePieces(
  plan: SleevePlan,
  arm: Arm,
  pieceIds: string[],
  opts: GeneratePiecesOpts = {},
): Promise<GeneratePiecesResult> {
  const { onProgress, signal } = opts;
  const planStore = useSleevePlanStore.getState();

  // De-duped so a caller-side bug (or a double-click that raced) can't spend
  // twice on the same piece within one call.
  const ids = [...new Set(pieceIds)];
  const pieceById = new Map(plan.pieces.map((p) => [p.id, p]));

  // See the function doc: this is the ONE placement call this module makes,
  // and it exists purely to guarantee every targeted piece has a current
  // layerId before any generation is attempted.
  const blockoutResult = applyBlockout(plan, arm);
  const unplacedReason = new Map(blockoutResult.unplaced.map((u) => [u.pieceId, u.reason]));

  const generated: string[] = [];
  const failed: Array<{ pieceId: string; error: string }> = [];

  const fail = (pieceId: string, error: string, patchStatus = true) => {
    failed.push({ pieceId, error });
    if (patchStatus) planStore.updatePiece(plan.draftId, pieceId, { status: 'failed' });
    onProgress?.({ pieceId, status: 'failed', error });
  };

  /** Generate + place one piece. Returns true iff the failure was a 429, so
   *  the caller can ratchet concurrency down. */
  async function generateOne(pieceId: string): Promise<boolean> {
    const piece = pieceById.get(pieceId);
    if (!piece) {
      // Not a store issue (updatePiece would just no-op) — genuinely nothing
      // to generate. A stale pieceId from a caller that raced a plan edit.
      fail(pieceId, 'piece not found in this plan', false);
      return false;
    }

    if (piece.needsPhoto) {
      // Deliberately does NOT flip status to 'failed': this isn't a broken
      // generation, it's a routing mismatch, and marking it 'failed' would
      // invite a UI to offer "retry" on a path that will always fail the
      // same way. The piece keeps whatever status it already had.
      fail(
        pieceId,
        'depicts a specific real person or pet — needs the photo-conditioned path (upload a reference photo) rather than text-to-image',
        false,
      );
      return false;
    }

    const outcome = blockoutResult.outcomes[pieceId];
    if (!outcome) {
      fail(
        pieceId,
        unplacedReason.get(pieceId) ??
          "no on-arm block for this piece — it didn't fit during placement",
      );
      return false;
    }
    const layer = useDesignStore.getState().layers.find((l) => l.id === outcome.layerId);
    if (!layer) {
      // Should be unreachable — applyBlockout just created/updated this
      // layer synchronously — but a piece with nowhere to land its image is
      // exactly the failure mode progressive placement exists to prevent, so
      // fail loudly rather than assume.
      fail(pieceId, 'on-arm block vanished before generation could start');
      return false;
    }

    planStore.updatePiece(plan.draftId, pieceId, { status: 'generating' });
    onProgress?.({ pieceId, status: 'generating' });

    try {
      const constraints = constraintsForPiece(piece, layer, plan.artDirection);
      const fullPrompt = buildPrompt({
        text: promptTextForPiece(piece, plan.artDirection),
        style: plan.artDirection.style,
        motifs: piece.motifs,
        constraints,
      });

      const req: FlashGenRequest = {
        prompt: fullPrompt,
        style: plan.artDirection.style,
        motifs: piece.motifs,
        constraints,
        references: [],
        variants: 1,
        mode: 'text',
        strength: undefined,
        seed: undefined,
      };
      const out = await getProvider().generateFlash(req);
      const r = out[0];
      // Same guard as captureToPiece.ts / CreatePanel.runGenerate: zero images
      // back is a real failure, not silently "nothing to do".
      if (!r) throw new Error('no image came back — try again');

      // Upload before the tile references it, same ordering captureToPiece.ts
      // uses — a tile pointing at a blob that isn't there yet is worse than a
      // slightly slower save.
      await putFlashBlob(r.id, r.imageBlob);

      const displayName = useSettingsStore.getState().displayName;
      const tile: LibraryTile = {
        id: r.id,
        imageBlobId: r.id,
        widthCm: r.widthCm,
        heightCm: r.heightCm,
        // Role colour, not a round-robin palette index — this tile fronts a
        // block that was already coloured by piece.role (blockout.ts's
        // ROLE_COLORS), so its swatch fallback (shown before the blob loads)
        // matches what was already on the arm instead of jumping colour.
        swatch: ROLE_COLORS[piece.role],
        prompt: piece.prompt.trim() || piece.title,
        fullPrompt,
        style: plan.artDirection.style,
        motifs: piece.motifs,
        orientation: constraints.orientation,
        fill: constraints.fill,
        composition: constraints.composition,
        tone: constraints.tone,
        subject: constraints.subject,
        mode: 'text',
        strength: undefined,
        seed: undefined,
        provider: r.provider,
        authorName: displayName.trim() || undefined,
        favorited: false,
        createdAt: r.createdAt,
      };
      useLibraryStore.getState().addTile(tile);

      // THE progressive-placement moment: point the block's EXISTING layer at
      // the new image. Position/size are deliberately untouched — the same
      // reason findStandIn/applyBlockout never resize a layer to match a
      // stand-in tile's aspect (blockout.ts) — a preview that resizes itself
      // out from under a composition the user already approved is answering
      // a different question than the one they asked.
      useDesignStore.getState().updateLayer(layer.id, { imageBlobId: r.id });

      planStore.updatePiece(plan.draftId, pieceId, { status: 'generated', tileId: r.id });
      generated.push(pieceId);
      onProgress?.({ pieceId, status: 'generated' });
      return false;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      fail(pieceId, message);
      return RATE_LIMIT_MESSAGE.test(message);
    }
  }

  // ---- concurrency-limited worker pool -----------------------------------
  // See the function doc for why this ratchets down instead of using a
  // classic semaphore: a worker whose own index falls outside the live limit
  // just stops, which is enough to turn N workers into 1 without any of them
  // needing to coordinate beyond reading a shared number.
  let limit = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
  let nextIndex = 0;
  const nextPieceId = (): string | undefined =>
    nextIndex < ids.length ? ids[nextIndex++] : undefined;

  async function worker(workerIndex: number): Promise<void> {
    while (workerIndex < limit) {
      if (signal?.aborted) return; // stop pulling NEW work; see doc above
      const pieceId = nextPieceId();
      if (pieceId === undefined) return;
      const wasRateLimited = await generateOne(pieceId);
      if (wasRateLimited) limit = 1;
    }
  }

  const workerCount = Math.min(limit, ids.length);
  await Promise.all(Array.from({ length: workerCount }, (_, i) => worker(i)));

  // Anything never dispatched — because the run was cancelled, or (in
  // principle) a worker exited early for some other reason — is reported
  // explicitly rather than silently missing from both `generated` and
  // `failed`, which would read as "nothing happened" to a caller.
  const accounted = new Set([...generated, ...failed.map((f) => f.pieceId)]);
  for (const pieceId of ids) {
    if (accounted.has(pieceId)) continue;
    fail(pieceId, 'cancelled before generation started', false);
  }

  return { generated, failed };
}
