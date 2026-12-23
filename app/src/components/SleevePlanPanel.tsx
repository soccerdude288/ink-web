import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Loader2,
  Minus,
  Plus,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { useDraftsStore } from '../stores/draftsStore';
import { useSleevePlanStore } from '../stores/sleevePlanStore';
import { useDesignStore } from '../stores/designStore';
import { useArmStore } from '../stores/armStore';
import { useLibraryStore, type LibraryTile } from '../stores/libraryStore';
import { toast } from '../stores/toastStore';
import { confirm } from '../stores/confirmStore';
import { genJobs, useGenJobsStore } from '../stores/genJobsStore';
import { useStudioViewStore } from '../stores/studioViewStore';
import { useIsMobile } from '../hooks/useViewport';
import { applyBlockout, type PieceBlockoutOutcome } from '../lib/sleeve/blockout';
import { resolvePlan, zoneBand } from '../lib/sleeve/zones';
import type { Obstacle } from '../lib/sleeve/place';
import {
  SLEEVE_ZONES,
  rebalanceSittings,
  type PlannedPiece,
  type SleevePlan,
  type SleeveZone,
} from '../lib/sleeve/types';
import { fromCm, toCm, unitLabel } from '../lib/units';
import { humanize } from '../lib/errorMap';
import { layerNameForTile } from '../lib/layerName';
import type { Layer, Units } from '../lib/types';
import { generatePieces, type GenerateProgress } from '../lib/sleeve/generate';

// "Plan my sleeve" produced a take-it-or-leave-it block-out: ten coloured
// rectangles on the arm with no way to reorder, resize, drop, or move a
// piece. This is the review/edit surface that closes that gap. It owns NO
// plan data itself — every mutation goes through sleevePlanStore's public
// API (updatePiece/removePiece/setPlan), and every geometry-affecting edit
// re-runs applyBlockout so the arm never drifts out of sync with the plan
// the user is actually looking at in this list.
//
// Mounted unconditionally by Studio (zero props) and renders null when the
// active draft has no plan — Studio never has to know or care whether one
// exists.
//
// applyBlockout (the MUTATING placement pass — it creates/updates design
// layers) is deliberately called ONLY inside this panel's own edit handlers
// below, never reactively off "a plan exists" or "the plan changed". The
// first block-out of a freshly committed plan is AssistantConversation's job
// (onCommitPlan calls setPlan then applyBlockout synchronously, in that
// order); this panel reacting to every plan appearance/change by ALSO
// calling applyBlockout — using whatever plan reference happened to be
// current in its own closure — raced that call (and any other future one,
// e.g. a sync pull) with a STALE, not-yet-layerId'd plan object, which
// doubled up layers and stole placement slots from pieces that had already
// been placed a moment earlier. Read-only display state (which pieces don't
// currently fit, what each block IS) is computed below without ever writing
// to designStore — see `unplacedPieces` and `outcomeFor`.

const STEP: Record<Units, number> = { cm: 1, in: 0.5 };
// Mirrors coercePiece's widthCm/heightCm clamp in lib/sleeve/types.ts (2..35).
// Not imported from there (no such constant is exported) — kept in sync by
// hand since both bounds encode the same "a piece can't shrink to nothing or
// balloon past a sane sleeve panel" judgement.
const MIN_CM = 2;
const MAX_CM = 35;

const zoneLabel = (zone: string) => zone.replace(/-/g, ' ');

// The placement solver reports failures in its own engineering vocabulary —
// band coordinates, shrink floors, candidate-angle counts (place.ts:316,341)
// — which is exactly right for debugging and exactly wrong for a user. The
// app-wide lib/errorMap `humanize` translates them; this panel calls it at the
// render sites.

type ProgressMap = Record<string, GenerateProgress>;
type UnplacedInfo = { pieceId: string; reason: string };

// Programmatic selection changes (plan-row taps, blockout's addLayer inside a
// reblock) must not spring the mobile StudioSheet to the inspector tab — wrap
// them so the sheet's designStore subscription sees the flag DURING the
// mutation (zustand notifies listeners synchronously inside set()). try/finally
// so a throwing mutation can never leave suppression stuck on.
const suppressSpring = <T,>(fn: () => T): T => {
  const sv = useStudioViewStore.getState();
  sv.setSuppressSelectionSpring(true);
  try {
    return fn();
  } finally {
    sv.setSuppressSelectionSpring(false);
  }
};

/**
 * DRAG-SETTLED unplaced-pieces snapshot, shared by the plan pane and the
 * StudioSheet's peek chips / plan-tab badge. `plan`
 * and `layers` update on every pointermove of a 3D-arm drag (via
 * updateLayerLive) and on every hold-to-repeat stepper tick — and the
 * `unplaced` memo re-runs the FULL placement search (resolvePlan) on each
 * change, which made every drag frame pay for a solver pass on top of the
 * texture repaint. The memo subscribes to a settled snapshot instead: adopted
 * ~350ms after the inputs go quiet (trailing debounce — mid-drag frames never
 * reach the solver), plus immediately on the settle points the plan pane can
 * see (its own reblock-committing edits, via settleNow). designStore exposes
 * no drag-end signal to subscribe to, so 3D-arm drag ends are covered by the
 * quiet-period alone.
 */
export function useSettledUnplaced(
  draftId: string | null | undefined,
  plan: SleevePlan | undefined,
): { unplaced: UnplacedInfo[]; removed: string[]; settleNow: () => void } {
  const arm = useArmStore((s) => s.arm);
  const layers = useDesignStore((s) => s.layers);
  const [settled, setSettled] = useState<{ plan: SleevePlan | undefined; layers: Layer[] }>(
    () => ({ plan, layers }),
  );
  const settleNow = useCallback(() => {
    setSettled({
      plan: draftId ? useSleevePlanStore.getState().plans[draftId] : undefined,
      layers: useDesignStore.getState().layers,
    });
  }, [draftId]);
  useEffect(() => {
    const t = setTimeout(() => {
      // Skip the no-op adoption (same refs) so a settleNow that already ran
      // doesn't queue a redundant solver pass 350ms later.
      setSettled((prev) => (prev.plan === plan && prev.layers === layers ? prev : { plan, layers }));
    }, 350);
    return () => clearTimeout(t);
  }, [plan, layers]);

  // Which pieces DON'T currently fit on the arm — a pure re-run of the same
  // placement search applyBlockout uses (resolvePlan, from zones.ts), but
  // read-only: it never touches designStore, so recomputing it on every
  // SETTLED plan/arm/layers change is free of the staleness hazard a mutating
  // call would have (see the module doc). Same obstacle rule applyBlockout
  // uses: every OTHER arm-region layer is an obstacle, this plan's own layers
  // are excluded so a piece never "collides" with its own last position.
  const unplaced = useMemo<UnplacedInfo[]>(() => {
    const plan = settled.plan;
    if (!plan) return [];
    const planLayerIds = new Set(
      plan.pieces.map((p) => p.layerId).filter((id): id is string => !!id),
    );
    const obstacles: Obstacle[] = settled.layers
      .filter((l) => (l.region ?? 'arm') === 'arm' && !planLayerIds.has(l.id))
      .map((l) => ({ id: l.id, angleDeg: l.angleDeg, y: l.y, widthCm: l.widthCm, heightCm: l.heightCm }));

    // Defensive: sleevePlanStore.setPlan trusts its caller completely (its
    // own doc — validating untrusted input is the CALLER's job, via
    // coerceSleevePlan) and this component doesn't control every caller (a
    // test harness, a future bug, a stale blob). zoneBand/resolvePlan assume
    // every piece.zone is one of the 13 real SleeveZone values and throw
    // (`ZONE_BANDS[zone] is not a function`) on anything else — a single
    // malformed piece must not crash this whole review panel via an
    // uncaught render error. Zone-invalid pieces are reported unplaced with
    // an honest reason instead of ever reaching resolvePlan.
    const zoneOk = new Set<string>(SLEEVE_ZONES);
    const good = plan.pieces.filter((p) => zoneOk.has(p.zone));
    const badZone = plan.pieces
      .filter((p) => !zoneOk.has(p.zone))
      .map((p) => ({ pieceId: p.id, reason: `unrecognized zone "${p.zone}"` }));
    try {
      const result = resolvePlan({ ...plan, pieces: good }, arm, obstacles);
      return [...result.unplaced, ...badZone];
    } catch {
      // Belt-and-suspenders for any OTHER unexpected shape — fail to "can't
      // confirm any of this fits" rather than a blank error screen.
      return plan.pieces.map((p) => ({ pieceId: p.id, reason: 'placement check failed' }));
    }
  }, [settled, arm]);

  // Pieces whose layerId points at a layer that no longer exists — the user
  // removed the block from the arm (studio undo, layer delete), which is a
  // DIFFERENT truth from "the solver couldn't place it" and must not be
  // reported with the solver's words. Computed from the LIVE stores (no
  // solver involved, so no debounce needed): the plan tab's amber dot should
  // light the moment the undo lands, not 350ms later.
  const removed = useMemo<string[]>(() => {
    if (!plan) return [];
    const layerIds = new Set(layers.map((l) => l.id));
    return plan.pieces.filter((p) => p.layerId && !layerIds.has(p.layerId)).map((p) => p.id);
  }, [plan, layers]);

  return { unplaced, removed, settleNow };
}

/**
 * Thin desktop host: the left-of-canvas aside. Mobile's home is the
 * StudioSheet's plan tab — the old mobile
 * accordion (`plan-panel-toggle`, h-11 ↔ 46dvh) is gone.
 */
export function SleevePlanPanel() {
  const isMobile = useIsMobile();
  const draftId = useDraftsStore((s) => s.activeDraftId);
  const plan = useSleevePlanStore((s) => (draftId ? s.plans[draftId] : undefined));
  if (isMobile || !draftId || !plan) return null;
  return (
    <aside
      data-testid="sleeve-plan-panel"
      className="flex w-[300px] shrink-0 flex-col overflow-hidden border-r border-[var(--border)] bg-[var(--bg-1)]"
    >
      <PlanPaneContent host="desktop" />
    </aside>
  );
}

/**
 * The plan review/edit surface itself — header chips, unplaced banner, the
 * editable piece rows, and every solver/reblock/generate handler. Two hosts:
 *
 *   - 'desktop': rendered inside SleevePlanPanel's aside. Generate-all/cancel
 *     live in the header, the list scrolls in a flex body — byte-identical to
 *     the pre-split desktop panel.
 *   - 'sheet': rendered inside the mobile StudioSheet's plan tab. The scroll
 *     body derives its height from the sheet's un-transitioned
 *     `--sheet-visible` CSS var, and generate-all/cancel move to a PINNED
 *     56px footer absolutely positioned at the sheet's visible bottom edge —
 *     reachable at half AND full without scrolling.
 */
export function PlanPaneContent({
  host,
  onGenerateAllAccepted,
  onOpenChat,
}: {
  host: 'desktop' | 'sheet';
  onGenerateAllAccepted?: () => void;
  /** Sheet host (stage 4): the pinned footer's tertiary "refine in chat"
   *  cross-link — flips the plan tab to its chat subview. The old
   *  ~7-tap "edit the plan conversationally" loop becomes this one tap. */
  onOpenChat?: () => void;
}) {
  const draftId = useDraftsStore((s) => s.activeDraftId);
  const readOnly = useDraftsStore((s) => s.foreignActive?.role === 'view');
  const plan = useSleevePlanStore((s) => (draftId ? s.plans[draftId] : undefined));
  const setPlan = useSleevePlanStore((s) => s.setPlan);
  const arm = useArmStore((s) => s.arm);
  const units = arm.units;
  const tiles = useLibraryStore((s) => s.tiles);
  const layers = useDesignStore((s) => s.layers);
  const selectedId = useDesignStore((s) => s.selectedId);
  const select = useDesignStore((s) => s.select);

  const [progress, setProgress] = useState<ProgressMap>({});
  // Run state lives in genJobsStore (not useState) so a Studio unmount
  // mid-run can't re-arm the generate button — and so the run shows up on the
  // global RunChip with a working cancel from any screen.
  const sleeveJob = useGenJobsStore((s) =>
    s.jobs.find(
      (j) => j.kind === 'sleeve' && j.status === 'running' && j.meta.draftId === draftId,
    ),
  );
  const isGenerating = !!sleeveJob;
  // runGenerate gates on ANY running sleeve job (one paid run at a time,
  // whichever draft owns it) — the CTA must reflect that same truth, or a
  // run on another draft leaves an armed button whose click silently no-ops.
  const anySleeveRunning = useGenJobsStore((s) =>
    s.jobs.some((j) => j.kind === 'sleeve' && j.status === 'running'),
  );

  // Drag-settled unplaced snapshot — shared hook (also feeds the StudioSheet
  // peek chips / plan-tab badge; see its doc above).
  const { unplaced, removed, settleNow } = useSettledUnplaced(draftId, plan);

  // What a piece's CURRENT block actually shows, read straight off its layer
  // — no placement search, no mutation. Mirrors blockout.ts's own
  // art > stand-in > block precedence (real generated art always wins; a
  // library tile's blob id on the layer means a stand-in; otherwise it's an
  // honest colour block) so this panel never has to re-derive that judgement
  // differently from the code that actually makes it.
  const outcomeFor = (piece: PlannedPiece): PieceBlockoutOutcome | undefined => {
    if (!piece.layerId) return undefined;
    const layer = layers.find((l) => l.id === piece.layerId);
    if (!layer) return undefined;
    if (piece.tileId) return { kind: 'art', layerId: layer.id, tileId: piece.tileId };
    const tileId = tiles.find(
      (t) =>
        t.imageBlobId === layer.imageBlobId ||
        t.origBlobId === layer.imageBlobId ||
        t.strippedBlobId === layer.imageBlobId,
    )?.id;
    return tileId ? { kind: 'stand-in', layerId: layer.id, tileId } : { kind: 'block', layerId: layer.id };
  };

  // Which zones are a painful/poor-healing placement, precomputed once per
  // arm (avoid-ness doesn't depend on the piece, only the zone table) so
  // every row's zone picker can flag it without recomputing per piece.
  const zoneAvoidMap = useMemo(() => {
    const map: Partial<Record<SleeveZone, boolean>> = {};
    for (const z of SLEEVE_ZONES) map[z] = zoneBand(z, arm).avoid === true;
    return map;
  }, [arm]);

  if (!draftId || !plan) return null;

  const sortedPieces = [...plan.pieces].sort((a, b) => a.order - b.order);
  const totalHours = plan.pieces.reduce((sum, p) => sum + p.estHours, 0);
  // Pieces worth offering to a plan-wide generate: not already real art, and
  // not a needsPhoto piece stuck waiting on a photo the user hasn't attached
  // yet (sending those would just fail — see PlannedPiece.needsPhoto's doc).
  const eligibleForGenerate = plan.pieces.filter(
    (p) => p.status !== 'generated' && p.status !== 'placed' && !(p.needsPhoto && !p.photoBlobId),
  );

  const bump = (next: SleevePlan): SleevePlan => ({ ...next, updatedAt: Date.now() });

  // The one place this panel mutates the arm: re-run the SAME placement pass
  // AssistantConversation's onCommitPlan uses, idempotently reusing existing
  // layerIds (applyBlockout's own doc). Called explicitly after every edit
  // that can change a piece's geometry — never reactively — see the module
  // doc for why.
  const reblock = (edited: SleevePlan) => {
    // Sittings are bookkeeping over estHours + order, so a hand-edit leaves
    // them stale: drop a 3h piece and its session must shrink rather than keep
    // quoting the old total. Deliberately only the SITTING pass — re-running
    // the full coercion would let the composition post-passes silently undo
    // the very edit the user just made (see rebalanceSittings' doc).
    const nextPlan = rebalanceSittings(edited);
    if (draftId) setPlan(draftId, nextPlan);
    try {
      // applyBlockout can addLayer (auto-selects) for a piece that just came
      // to fit — a plan edit must never yank the sheet onto the inspector tab.
      const result = suppressSpring(() => applyBlockout(nextPlan, arm));
      // The solver placed some pieces smaller than asked (and wrote the
      // placed cm back onto the plan — one truth). SAY so: a stepper value
      // that snaps back, or a row whose numbers just changed, must never be
      // a silent mystery.
      if (result.fitted.length === 1) {
        const f = result.fitted[0];
        const title = nextPlan.pieces.find((p) => p.id === f.pieceId)?.title ?? 'piece';
        toast.info(
          `fitted "${title}" at ${f.widthCm.toFixed(1)}×${f.heightCm.toFixed(1)}cm to fit its zone`,
        );
      } else if (result.fitted.length > 1) {
        toast.info(`fitted ${result.fitted.length} pieces smaller to fit their zones`);
      }
    } catch (err) {
      // Same defensive posture as the `unplaced` memo above — applyBlockout
      // (blockout.ts, not this panel's file to edit) assumes every
      // piece.zone is one of the 13 real values and throws on anything
      // else. One malformed piece elsewhere in the plan must not turn a
      // routine resize/reorder/drop into a crashed Studio.
      toast.error(
        err instanceof Error ? `couldn't update the arm: ${err.message}` : "couldn't update the arm",
      );
    }
    // Every reblock is a settle point — adopt the fresh stores into the
    // solver snapshot immediately instead of waiting out the debounce.
    settleNow();
  };

  // `live` = a hold-to-repeat tick: update the piece (numbers count up under
  // the finger) but defer the placement re-block to the hold's release
  // (commitResize below) — otherwise an 80ms repeat rate runs the full
  // solver + arm re-layout 12 times a second. A single tap stays a single
  // immediate step + reblock, exactly as before.
  const handleResize = (piece: PlannedPiece, axis: 'w' | 'h', dir: 1 | -1, live = false) => {
    // Read the CURRENT piece from the store, not the render-time prop — a
    // held repeat fires from a closure captured before the previous tick's
    // update landed, and stepping from the stale value would go nowhere.
    const cur =
      useSleevePlanStore.getState().plans[draftId]?.pieces.find((p) => p.id === piece.id) ?? piece;
    const curCm = axis === 'w' ? cur.widthCm : cur.heightCm;
    const nextDisplay = fromCm(curCm, units) + dir * STEP[units];
    const nextCm = Math.max(MIN_CM, Math.min(MAX_CM, Math.round(toCm(nextDisplay, units) * 10) / 10));
    useSleevePlanStore
      .getState()
      .updatePiece(draftId, cur.id, axis === 'w' ? { widthCm: nextCm } : { heightCm: nextCm });
    if (live) return;
    const next = useSleevePlanStore.getState().plans[draftId];
    if (next) reblock(next);
  };

  // Hold released: one reblock over everything the repeats accumulated.
  const commitResize = () => {
    const next = useSleevePlanStore.getState().plans[draftId];
    if (next) reblock(next);
  };

  const handleZoneChange = (piece: PlannedPiece, zone: SleeveZone) => {
    // Re-zoning implies "use the zone table's default spot again" — see
    // ManualDrop's doc on why a stale manual drag position must be cleared
    // rather than left pointing at the OLD zone's coordinates.
    useSleevePlanStore.getState().updatePiece(draftId, piece.id, { zone, manualDrop: undefined });
    const next = useSleevePlanStore.getState().plans[draftId];
    if (next) reblock(next);
  };

  const handleMove = (piece: PlannedPiece, dir: -1 | 1) => {
    const idx = sortedPieces.findIndex((p) => p.id === piece.id);
    const swapIdx = idx + dir;
    if (idx < 0 || swapIdx < 0 || swapIdx >= sortedPieces.length) return;
    const next = [...sortedPieces];
    [next[idx], next[swapIdx]] = [next[swapIdx], next[idx]];
    // Reassign `order` sequentially AND physically reorder the array: place.ts
    // breaks same-role ties on array input order (see zones.ts's resolvePlan
    // doc), so a reorder that only patched the `order` field would relabel
    // the list without actually changing which piece wins a same-role tie.
    const pieces = next.map((p, i) => ({ ...p, order: i }));
    const nextPlan = bump({ ...plan, pieces });
    useSleevePlanStore.getState().setPlan(draftId, nextPlan);
    reblock(nextPlan);
  };

  // A piece whose block the user removed from the arm (studio undo / layer
  // delete) still carries its stale layerId. Re-running the standard reblock
  // is the whole fix: applyBlockout sees the dangling id, finds no layer, and
  // creates a fresh block at the piece's resolved spot (honoring manualDrop).
  const handleReplace = () => {
    const cur = useSleevePlanStore.getState().plans[draftId];
    if (cur) reblock(cur);
  };

  const handleDrop = (piece: PlannedPiece) => {
    // removePiece drops the piece from the array entirely, so blockout's own
    // stale-layer cleanup (which only walks plan.pieces) will never see it —
    // this is the one mutation that has to remove the layer itself.
    if (piece.layerId) useDesignStore.getState().removeLayer(piece.layerId);
    useSleevePlanStore.getState().removePiece(draftId, piece.id);
    // Removing a piece frees space — re-blocking the shrunk plan can let a
    // previously-unplaced piece fit now, so this isn't just cleanup.
    const shrunk = useSleevePlanStore.getState().plans[draftId];
    if (shrunk) reblock(shrunk);
    toast.undo(`dropped "${piece.title}"`, () => {
      const cur = useSleevePlanStore.getState().plans[draftId];
      if (!cur) return;
      const restored: PlannedPiece = { ...piece, layerId: undefined };
      const pieces = [...cur.pieces, restored].sort((a, b) => a.order - b.order);
      const restoredPlan = bump({ ...cur, pieces });
      useSleevePlanStore.getState().setPlan(draftId, restoredPlan);
      reblock(restoredPlan);
    });
  };

  const runGenerate = async (pieceIds: string[]) => {
    // Gate on the STORE, not local state — a Studio remount mid-run must not
    // allow a second overlapping (paid) run for this draft.
    const alreadyRunning = useGenJobsStore
      .getState()
      .jobs.some((j) => j.kind === 'sleeve' && j.status === 'running');
    if (alreadyRunning) {
      // Belt-and-braces: the CTAs are disabled while any sleeve run is live,
      // but if a click slips through, say why nothing happened.
      toast.error('a sleeve run is already in progress');
      return;
    }
    if (pieceIds.length === 0) return;
    const total = pieceIds.length;
    const controller = new AbortController();
    // Registers the run as a global background job: the RunChip shows its
    // progress on every screen and its cancel aborts this controller.
    const jobId = genJobs.start({
      kind: 'sleeve',
      label: `generating ${total} sleeve piece${total === 1 ? '' : 's'}`,
      total,
      meta: { draftId, route: 'studio' },
      controller,
    });
    setProgress((prev) => {
      const next = { ...prev };
      for (const id of pieceIds) next[id] = { pieceId: id, status: 'generating' };
      return next;
    });
    let settled = 0;
    try {
      const latest = useSleevePlanStore.getState().plans[draftId];
      if (!latest) {
        genJobs.dismiss(jobId);
        return;
      }
      const result = await generatePieces(latest, arm, pieceIds, {
        concurrency: pieceIds.length > 1 ? 2 : 1,
        signal: controller.signal,
        onProgress: (p) => {
          setProgress((prev) => ({ ...prev, [p.pieceId]: p }));
          if (p.status === 'generated' || p.status === 'failed') {
            settled++;
            genJobs.progress(jobId, {
              done: settled,
              label: `generated ${settled} of ${total} sleeve pieces`,
            });
          }
        },
      });
      if (result.failed.length > 0) {
        toast.error(`${result.failed.length} piece${result.failed.length === 1 ? '' : 's'} failed to generate`);
      }
      if (result.generated.length > 0) {
        toast.success(`generated ${result.generated.length} piece${result.generated.length === 1 ? '' : 's'}`);
      }
      if (controller.signal.aborted) {
        // cancel() already marked the job cancelled — nothing more to record;
        // everything generated before the stop is already on the arm.
        return;
      }
      if (result.failed.length > 0) {
        genJobs.fail(
          jobId,
          `${result.failed.length} piece${result.failed.length === 1 ? '' : 's'} failed to generate`,
        );
      } else {
        genJobs.finish(jobId, { label: `${result.generated.length} ready` });
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const message = err instanceof Error ? humanize(err.message) : 'generation failed';
        toast.error(message);
        genJobs.fail(jobId, message);
      }
    }
  };

  const handleGenerateAll = async () => {
    if (eligibleForGenerate.length === 0) {
      toast.info('nothing left to generate');
      return;
    }
    // Generation costs real money — state the count and rough cost before
    // spending it, same as every other paid action in this app.
    const ok = await confirm({
      title: `generate ${eligibleForGenerate.length} piece${eligibleForGenerate.length === 1 ? '' : 's'}?`,
      message: 'each piece calls the image model — roughly 10-20s and a few cents apiece.',
      confirmLabel: 'generate all',
    });
    if (!ok) return;
    // Sheet host: confirm-accept drops the sheet to peek — the arm is the
    // progress surface (genJobsStore/RunChip carry state from here).
    onGenerateAllAccepted?.();
    void runGenerate(eligibleForGenerate.map((p) => p.id));
  };

  // Same money-gate as handleGenerateAll — a single piece is still a real
  // paid image-model call, and this was the only generate path in the app
  // without a confirm in front of it.
  const handleGenerateOne = async (piece: PlannedPiece) => {
    const regenerating = outcomeFor(piece)?.kind === 'art';
    const ok = await confirm({
      title: `${regenerating ? 'regenerate' : 'generate'} "${piece.title}"?`,
      message: 'this spends a real generation — one image-model call, roughly 10-20s and a few cents.',
      confirmLabel: regenerating ? 'regenerate' : 'generate',
    });
    if (!ok) return;
    void runGenerate([piece.id]);
  };

  const unplacedBanner = unplaced.length > 0 && (
    <div
      data-testid="plan-unplaced-banner"
      className="mx-3 mt-2 flex items-start gap-2 rounded-md border border-[var(--warning)]/40 bg-[rgba(212,162,74,0.1)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--text-1)]"
    >
      <AlertTriangle size={13} strokeWidth={1.8} className="mt-0.5 shrink-0 text-[var(--warning)]" />
      <span>
        {unplaced.length} piece{unplaced.length === 1 ? '' : 's'} couldn&apos;t be placed on the arm —
        shrink, re-zone, or drop {unplaced.length === 1 ? 'it' : 'them'} below.
      </span>
    </div>
  );

  // Sheet host: generate/cancel live in the pinned footer instead — the
  // header keeps only the identity + chips.
  const header = (withGenerate: boolean) => (
    <div className="flex flex-col gap-2 border-b border-[var(--border)] px-3 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="eyebrow">sleeve plan</div>
          {plan.theme && (
            <div className="truncate text-xs text-[var(--text-2)]" title={plan.theme}>
              {plan.theme}
            </div>
          )}
        </div>
        {withGenerate &&
          !readOnly &&
          (isGenerating ? (
            <button
              type="button"
              data-testid="plan-generate-cancel"
              onClick={() => sleeveJob && genJobs.cancel(sleeveJob.id)}
              className="btn h-9 shrink-0 gap-1 text-[11px]"
            >
              <X size={13} strokeWidth={1.8} />
              cancel
            </button>
          ) : (
            <button
              type="button"
              data-testid="plan-generate-all"
              disabled={eligibleForGenerate.length === 0 || anySleeveRunning}
              title={anySleeveRunning ? 'a sleeve run is already in progress on another draft' : undefined}
              onClick={() => void handleGenerateAll()}
              className="btn btn-primary h-9 shrink-0 gap-1 text-[11px] disabled:opacity-50"
            >
              <Sparkles size={13} strokeWidth={1.8} />
              generate all{eligibleForGenerate.length > 0 ? ` (${eligibleForGenerate.length})` : ''}
            </button>
          ))}
      </div>
      <div className="chip-row">
        <span className="chip text-[10px]">
          {plan.pieces.length} piece{plan.pieces.length === 1 ? '' : 's'}
        </span>
        <span className="chip numeric text-[10px]">{totalHours.toFixed(1)}h total</span>
        {plan.sittings.map((s) => {
          // Recomputed from the LIVE pieces, not the stored sitting.estHours —
          // dropping/resizing a piece would otherwise leave this total
          // reading a stale number until the next full re-plan recalculates
          // it (finalizeSittings, which only runs inside coerceSleevePlan).
          const inSitting = plan.pieces.filter((p) => p.sittingIndex === s.index);
          const hrs = inSitting.reduce((sum, p) => sum + p.estHours, 0);
          return (
            <span key={s.index} className="chip numeric text-[10px]">
              {s.label} · {hrs.toFixed(1)}h · {inSitting.length}pc
            </span>
          );
        })}
      </div>
    </div>
  );

  const pieceList = (
    <div className="flex flex-col gap-2 p-3">
      {sortedPieces.length === 0 && (
        <div className="rounded-md border border-dashed border-[var(--border)] p-4 text-center text-xs text-[var(--text-3)]">
          every piece has been dropped from this plan
        </div>
      )}
      {sortedPieces.map((piece, idx) => (
        <PieceRow
          key={piece.id}
          piece={piece}
          units={units}
          outcome={outcomeFor(piece)}
          unplacedReason={(() => {
            const reason = unplaced.find((u) => u.pieceId === piece.id)?.reason;
            return reason ? humanize(reason) : undefined;
          })()}
          tiles={tiles}
          selected={!!piece.layerId && piece.layerId === selectedId}
          removedFromArm={removed.includes(piece.id)}
          readOnly={readOnly}
          isGenerating={isGenerating || anySleeveRunning}
          progress={progress[piece.id]}
          zoneAvoidMap={zoneAvoidMap}
          canMoveUp={idx > 0}
          canMoveDown={idx < sortedPieces.length - 1}
          // Reviewing the plan must not eject the user to the inspector tab —
          // suppress the StudioSheet's selection spring around this select.
          onSelect={() => piece.layerId && suppressSpring(() => select(piece.layerId!))}
          onResize={(axis, dir, live) => handleResize(piece, axis, dir, live)}
          onResizeCommit={commitResize}
          onZoneChange={(zone) => handleZoneChange(piece, zone)}
          onMove={(dir) => handleMove(piece, dir)}
          onDrop={() => handleDrop(piece)}
          onGenerate={() => void handleGenerateOne(piece)}
          onReplace={handleReplace}
        />
      ))}
    </div>
  );

  if (host === 'sheet') {
    // Inside the mobile StudioSheet's plan tab. The scroll body's height and
    // the footer's position derive from the sheet's un-transitioned
    // `--sheet-visible` CSS var (set on the sheet element): 48px peek row +
    // 44px tab row above, 56px pinned footer below. The footer is absolutely
    // positioned against the sheet root, so it hugs the visible bottom edge
    // at EVERY snap and every frame of a grabber drag.
    return (
      <>
        <div
          data-testid="sleeve-plan-panel"
          className="overflow-y-auto overscroll-contain"
          style={{ height: 'max(0px, calc(var(--sheet-visible) - 148px))' }}
        >
          {header(false)}
          {unplacedBanner}
          {pieceList}
        </div>
        <div
          data-testid="plan-generate-footer"
          className="absolute inset-x-0 z-10 flex h-14 items-center justify-between gap-2 border-t border-[var(--border)] bg-[var(--bg-1)] px-3"
          style={{ top: 'max(0px, calc(var(--sheet-visible) - 56px))' }}
        >
          <div className="flex min-w-0 flex-col items-start">
            <span className="numeric shrink-0 text-xs text-[var(--text-1)]">
              {plan.pieces.length}pc · {totalHours.toFixed(1)}h
            </span>
            {onOpenChat && !readOnly && (
              <button
                type="button"
                data-testid="plan-open-chat"
                onClick={onOpenChat}
                className="text-[11px] font-medium text-[var(--accent)] underline-offset-2 hover:underline"
              >
                refine in chat
              </button>
            )}
          </div>
          {!readOnly &&
            (isGenerating ? (
              <div className="flex min-w-0 items-center gap-2">
                <span className="numeric truncate text-[11px] text-[var(--text-2)]">
                  generating {sleeveJob.done}/{sleeveJob.total}
                </span>
                <button
                  type="button"
                  data-testid="plan-generate-cancel"
                  onClick={() => sleeveJob && genJobs.cancel(sleeveJob.id)}
                  className="btn h-11 shrink-0 gap-1 text-[11px]"
                >
                  <X size={13} strokeWidth={1.8} />
                  cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="plan-generate-all"
                disabled={eligibleForGenerate.length === 0 || anySleeveRunning}
                title={anySleeveRunning ? 'a sleeve run is already in progress on another draft' : undefined}
                onClick={() => void handleGenerateAll()}
                className="btn btn-primary h-11 shrink-0 gap-1 text-[11px] disabled:opacity-50"
              >
                <Sparkles size={13} strokeWidth={1.8} />
                generate all{eligibleForGenerate.length > 0 ? ` (${eligibleForGenerate.length})` : ''}
              </button>
            ))}
        </div>
      </>
    );
  }

  return (
    <>
      {header(true)}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {unplacedBanner}
        {pieceList}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// PieceRow
// ---------------------------------------------------------------------------

function PieceRow({
  piece,
  units,
  outcome,
  unplacedReason,
  tiles,
  selected,
  removedFromArm,
  readOnly,
  isGenerating,
  progress,
  zoneAvoidMap,
  canMoveUp,
  canMoveDown,
  onSelect,
  onResize,
  onResizeCommit,
  onZoneChange,
  onMove,
  onDrop,
  onGenerate,
  onReplace,
}: {
  piece: PlannedPiece;
  units: Units;
  outcome?: PieceBlockoutOutcome;
  unplacedReason?: string;
  tiles: LibraryTile[];
  selected: boolean;
  /** layerId set but the layer is gone — the user removed the block (undo /
   *  layer delete), which is NOT the solver's failure and must not borrow
   *  its words. See kindInfo. */
  removedFromArm: boolean;
  readOnly: boolean;
  isGenerating: boolean;
  progress?: GenerateProgress;
  zoneAvoidMap: Partial<Record<SleeveZone, boolean>>;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onSelect: () => void;
  /** `live` = a mid-hold repeat tick; the reblock waits for onResizeCommit. */
  onResize: (axis: 'w' | 'h', dir: 1 | -1, live: boolean) => void;
  /** Fired once when a hold-to-repeat run on either stepper releases. */
  onResizeCommit: () => void;
  onZoneChange: (zone: SleeveZone) => void;
  onMove: (dir: -1 | 1) => void;
  onDrop: () => void;
  onGenerate: () => void;
  /** Put a removed-from-arm piece back (re-runs the standard reblock). */
  onReplace: () => void;
}) {
  const isUnplaced = !!unplacedReason;
  const kind = kindInfo(outcome, progress, tiles, removedFromArm);
  const zoneWarns = zoneAvoidMap[piece.zone] === true;
  const blockedByPhoto = !!piece.needsPhoto && !piece.photoBlobId;

  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && piece.layerId) {
          e.preventDefault();
          onSelect();
        }
      }}
      data-testid={`plan-piece-${piece.id}`}
      className={
        'flex flex-col gap-2 rounded-md border px-3 py-2.5 text-left transition-colors ' +
        (selected
          ? 'border-[rgba(231,86,58,0.55)] bg-[var(--accent-soft)] '
          : 'border-[var(--border)] bg-[var(--bg-2)] ') +
        (isUnplaced || removedFromArm ? 'border-dashed border-[var(--warning)]/60 ' : '')
      }
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm text-[var(--text-0)]" title={piece.title}>
          {piece.title}
        </span>
        <span className="chip shrink-0 text-[9px]">{piece.role}</span>
        {!readOnly && (
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              aria-label="move earlier in build order"
              data-testid={`plan-piece-${piece.id}-move-up`}
              disabled={!canMoveUp}
              onClick={(e) => {
                stop(e);
                onMove(-1);
              }}
              className="flex h-9 w-9 items-center justify-center rounded text-[var(--text-2)] hover:text-[var(--text-0)] disabled:opacity-30"
            >
              <ChevronUp size={14} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              aria-label="move later in build order"
              data-testid={`plan-piece-${piece.id}-move-down`}
              disabled={!canMoveDown}
              onClick={(e) => {
                stop(e);
                onMove(1);
              }}
              className="flex h-9 w-9 items-center justify-center rounded text-[var(--text-2)] hover:text-[var(--text-0)] disabled:opacity-30"
            >
              <ChevronDown size={14} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              aria-label="drop this piece"
              data-testid={`plan-piece-${piece.id}-drop`}
              onClick={(e) => {
                stop(e);
                onDrop();
              }}
              className="flex h-9 w-9 items-center justify-center rounded text-[var(--text-2)] hover:text-[var(--warning)]"
            >
              <Trash2 size={14} strokeWidth={1.8} />
            </button>
          </div>
        )}
      </div>

      {/* What this block ACTUALLY is right now — a user must never wonder
          whether they're looking at their real design or a placeholder. */}
      <div className={'flex items-center gap-1.5 text-[10px] ' + kind.toneClass}>
        {kind.icon}
        <span className="truncate">{kind.text}</span>
      </div>

      {isUnplaced && (
        <div className="flex items-start gap-1.5 rounded border border-[var(--warning)]/40 bg-[rgba(212,162,74,0.08)] px-2 py-1.5 text-[10px] text-[var(--warning)]">
          <AlertTriangle size={12} strokeWidth={1.8} className="mt-0.5 shrink-0" />
          <span>couldn&apos;t place: {unplacedReason}</span>
        </div>
      )}

      {removedFromArm && (
        <div className="flex items-center gap-1.5 rounded border border-[var(--warning)]/40 bg-[rgba(212,162,74,0.08)] px-2 py-1.5 text-[10px] text-[var(--warning)]">
          <AlertTriangle size={12} strokeWidth={1.8} className="shrink-0" />
          <span className="min-w-0 flex-1">its block was removed from the arm — re-place to put it back</span>
          {!readOnly && (
            <button
              type="button"
              data-testid={`plan-piece-${piece.id}-replace`}
              onClick={(e) => {
                stop(e);
                onReplace();
              }}
              className="btn h-7 shrink-0 px-2 text-[10px]"
            >
              re-place
            </button>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Stepper
          label="w"
          value={fromCm(piece.widthCm, units)}
          unit={unitLabel(units)}
          disabled={readOnly}
          onStep={(dir, live) => onResize('w', dir, live)}
          onHoldEnd={onResizeCommit}
          testId={`plan-piece-${piece.id}-width`}
        />
        <Stepper
          label="h"
          value={fromCm(piece.heightCm, units)}
          unit={unitLabel(units)}
          disabled={readOnly}
          onStep={(dir, live) => onResize('h', dir, live)}
          onHoldEnd={onResizeCommit}
          testId={`plan-piece-${piece.id}-height`}
        />
      </div>

      <div className="flex items-center gap-2">
        <span className="eyebrow shrink-0">zone</span>
        <select
          value={piece.zone}
          disabled={readOnly}
          data-testid={`plan-piece-${piece.id}-zone`}
          onClick={stop}
          onChange={(e) => {
            onZoneChange(e.target.value as SleeveZone);
          }}
          className="input h-9 flex-1 text-xs"
        >
          {SLEEVE_ZONES.map((z) => (
            <option key={z} value={z}>
              {zoneLabel(z)}
              {zoneAvoidMap[z] ? ' — painful/heals poorly' : ''}
            </option>
          ))}
        </select>
      </div>
      {zoneWarns && (
        <div
          data-testid={`plan-piece-${piece.id}-zone-warning`}
          className="flex items-start gap-1.5 text-[10px] leading-relaxed text-[var(--warning)]"
        >
          <AlertTriangle size={12} strokeWidth={1.8} className="mt-0.5 shrink-0" />
          <span>this zone is a common pain point and can heal poorly — still your call.</span>
        </div>
      )}

      <div className="flex items-center justify-between gap-2 pt-1">
        <span className="numeric text-[10px] text-[var(--text-3)]">
          sitting {piece.sittingIndex + 1} · {piece.estHours}h
        </span>
        {!readOnly && (
          <button
            type="button"
            data-testid={`plan-piece-${piece.id}-generate`}
            disabled={isGenerating || blockedByPhoto}
            title={blockedByPhoto ? 'attach a reference photo first' : undefined}
            onClick={(e) => {
              stop(e);
              onGenerate();
            }}
            className="btn h-9 gap-1 px-2.5 text-[11px] disabled:opacity-50"
          >
            {progress?.status === 'generating' ? (
              <Loader2 size={12} strokeWidth={2} className="animate-spin" />
            ) : (
              <Wand2 size={12} strokeWidth={2} />
            )}
            {progress?.status === 'generating'
              ? 'generating…'
              : progress?.status === 'failed'
                ? 'retry'
                : outcome?.kind === 'art'
                  ? 'regenerate'
                  : 'generate'}
          </button>
        )}
      </div>
      {blockedByPhoto && (
        <span className="text-[10px] text-[var(--accent)]">needs a reference photo before it can generate</span>
      )}
      {progress?.status === 'failed' && progress.error && (
        <span className="break-words text-[10px] text-[var(--warning)]">{humanize(progress.error)}</span>
      )}
    </div>
  );
}

function kindInfo(
  outcome: PieceBlockoutOutcome | undefined,
  progress: GenerateProgress | undefined,
  tiles: LibraryTile[],
  removedFromArm: boolean,
): { text: string; icon: React.ReactNode; toneClass: string } {
  if (progress?.status === 'generating') {
    return {
      text: 'generating…',
      icon: <Loader2 size={12} strokeWidth={2} className="animate-spin text-[var(--text-2)]" />,
      toneClass: 'text-[var(--text-2)]',
    };
  }
  if (!outcome) {
    // Two distinct truths share "no outcome": the user removed the block
    // (dangling layerId — say that, and offer re-place in the banner below)
    // versus the solver genuinely finding no room. Blaming the solver for an
    // undo told users their own action was a placement failure.
    if (removedFromArm) {
      return {
        text: 'removed from the arm — not placed',
        icon: <AlertTriangle size={12} strokeWidth={1.8} className="text-[var(--warning)]" />,
        toneClass: 'text-[var(--warning)]',
      };
    }
    return {
      text: "not on the arm — couldn't be placed",
      icon: <AlertTriangle size={12} strokeWidth={1.8} className="text-[var(--warning)]" />,
      toneClass: 'text-[var(--warning)]',
    };
  }
  if (outcome.kind === 'art') {
    return {
      text: 'generated art',
      icon: <Check size={12} strokeWidth={2} className="text-[var(--success)]" />,
      toneClass: 'text-[var(--success)]',
    };
  }
  if (outcome.kind === 'stand-in') {
    const tile = tiles.find((t) => t.id === outcome.tileId);
    const name = tile ? layerNameForTile(tile, []) : 'a library piece';
    return {
      text: `standing in: "${name}" from your library`,
      icon: <Wand2 size={12} strokeWidth={1.8} className="text-[var(--info)]" />,
      toneClass: 'text-[var(--text-2)]',
    };
  }
  return {
    text: 'empty block — nothing generated yet',
    icon: <span className="h-2.5 w-2.5 shrink-0 rounded-full border border-[var(--border-strong)]" />,
    toneClass: 'text-[var(--text-3)]',
  };
}

// 1cm-per-tap with nothing but tapping made a "make this 10cm smaller" edit
// ten separate full-price taps. Standard hold-to-repeat:
// press fires ONE immediate step (so a single tap is still exactly one step,
// reblocked immediately); holding past ~400ms repeats the step every ~80ms
// as `live` ticks (no per-tick reblock); release after any repeats fires
// onHoldEnd so the caller can reblock once over the whole run.
const HOLD_DELAY_MS = 400;
const HOLD_REPEAT_MS = 80;

function Stepper({
  label,
  value,
  unit,
  disabled,
  onStep,
  onHoldEnd,
  testId,
}: {
  label: string;
  value: number;
  unit: string;
  disabled?: boolean;
  onStep: (dir: 1 | -1, live: boolean) => void;
  onHoldEnd: () => void;
  testId: string;
}) {
  // One hold at a time per stepper (you only have so many thumbs) — shared
  // refs work for both buttons. Callbacks are read through a ref so a held
  // interval always fires the LATEST closure, not the one from press time.
  const cbRef = useRef({ onStep, onHoldEnd });
  cbRef.current = { onStep, onHoldEnd };
  const holdRef = useRef<{
    delay: ReturnType<typeof setTimeout> | null;
    repeat: ReturnType<typeof setInterval> | null;
    repeated: boolean;
  }>({ delay: null, repeat: null, repeated: false });

  const release = () => {
    const h = holdRef.current;
    if (h.delay != null) clearTimeout(h.delay);
    if (h.repeat != null) clearInterval(h.repeat);
    h.delay = null;
    h.repeat = null;
    if (h.repeated) {
      h.repeated = false;
      cbRef.current.onHoldEnd();
    }
  };
  // Never leave a repeat interval running past unmount (e.g. the piece is
  // dropped from under a held finger). Timers only — no commit callback from
  // inside an unmount cleanup.
  useEffect(
    () => () => {
      const h = holdRef.current;
      if (h.delay != null) clearTimeout(h.delay);
      if (h.repeat != null) clearInterval(h.repeat);
    },
    [],
  );

  const press = (dir: 1 | -1) => {
    release(); // belt-and-braces: a stray second press never stacks timers
    cbRef.current.onStep(dir, false);
    const h = holdRef.current;
    h.delay = setTimeout(() => {
      h.repeat = setInterval(() => {
        h.repeated = true;
        cbRef.current.onStep(dir, true);
      }, HOLD_REPEAT_MS);
    }, HOLD_DELAY_MS);
  };

  const btnClass =
    'flex h-9 w-9 shrink-0 select-none items-center justify-center rounded border border-[var(--border)] bg-[var(--bg-1)] text-[var(--text-1)] hover:text-[var(--text-0)] disabled:opacity-40';

  const stepButton = (dir: 1 | -1) => (
    <button
      type="button"
      aria-label={`${dir === 1 ? 'increase' : 'decrease'} ${label}`}
      data-testid={`${testId}-${dir === 1 ? 'inc' : 'dec'}`}
      disabled={disabled}
      // touch-action none: a long-press must stay a hold, not turn into a
      // scroll that pointercancels the repeat.
      style={{ touchAction: 'none' }}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (!disabled) press(dir);
      }}
      onPointerUp={release}
      onPointerLeave={release}
      onPointerCancel={release}
      onContextMenu={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation();
        // Pointer presses already stepped on pointerdown; only a KEYBOARD
        // activation (Enter/Space — detail 0) still needs to step here.
        if (!disabled && e.detail === 0) onStep(dir, false);
      }}
      className={btnClass}
    >
      {dir === 1 ? <Plus size={12} strokeWidth={2} /> : <Minus size={12} strokeWidth={2} />}
    </button>
  );

  return (
    <div className="flex items-center gap-1">
      <span className="w-3 text-[10px] uppercase tracking-wideish text-[var(--text-3)]">{label}</span>
      {stepButton(-1)}
      <span className="numeric w-12 shrink-0 text-center text-xs text-[var(--text-0)]">
        {value.toFixed(1)}
        {unit}
      </span>
      {stepButton(1)}
    </div>
  );
}
