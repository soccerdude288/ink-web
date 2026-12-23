import { create } from 'zustand';
import type { BodyRegion } from '../lib/types';
import { useDraftsStore } from './draftsStore';
import { useDesignStore } from './designStore';

// Session-scoped Studio VIEW state.
// Module stores outlive screen unmounts, so navigating pieces↔studio no longer
// resets the camera, elbow bend, zoom, POV/view-chip highlight, or landmark
// toggle. Deliberately NOT persisted (a reload legitimately resets — same
// judgement as genJobsStore), never synced, and not per-draft: the camera and
// elbow survive draft switches because it's the same physical arm.
//
// The store also owns the live/queued camera-framing channel that replaces
// lib/studioFraming's one-shot module ("the payoff navigates you"):
// frameStudioAt() shims to requestFrame(); ArmPreview3D consumes requests —
// live-tween when mounted, mount-time precedence otherwise — and stamps the
// `consumedSeq` watermark so a region-flip remount within the TTL can never
// re-consume a stale frame.
//
// Sheet/add fields (sheetSnap, addOpen, …) are defined here too.

export type SheetSnap = 'peek' | 'half' | 'full';
export type SheetTab = 'layers' | 'inspector' | 'plan';
export type PlanSubview = 'list' | 'chat';
type V3 = [number, number, number];
export type CameraPose = { pos: V3; target: V3 };
export type ElbowPreset = 0 | 30 | 60 | 90;
export type StudioViewId = 'front' | 'side' | 'back';

/** A queued frame older than this is dead — never consumed (matches the old
 *  lib/studioFraming TTL: a frame queued for a navigation that never mounted
 *  the arm can't spring a stale camera jump minutes later). */
export const FRAME_TTL_MS = 15_000;

type ViewUiPatch = Partial<{
  povActive: boolean;
  viewId: StudioViewId | null;
  elbowDeg: ElbowPreset;
  landmarks: boolean;
}>;

type StudioViewState = {
  // camera / arm pose — per body region so arm↔back flips restore correctly
  camera: Partial<Record<BodyRegion, CameraPose>>;
  povActive: boolean;
  /** Last view-chip highlight ('front' | 'side' | 'back'). */
  viewId: StudioViewId | null;
  /** Elbow bend preset. 30 is Arm3D's default resting pose. */
  elbowDeg: ElbowPreset;
  landmarks: boolean;
  // the one bottom sheet
  sheetSnap: SheetSnap;
  sheetTab: SheetTab;
  planSubview: PlanSubview;
  // add flow
  addOpen: boolean;
  addTab: 'pieces' | 'create';
  pendingSpot: { angleDeg: number; y: number } | null;
  /** Bumped per requestAdd — the hosted CreatePanel's CreateRequest seq. */
  addSeq: number;
  // selection-spring suppression (stage 2) + placement pulse (stage 3)
  suppressSelectionSpring: boolean;
  justPlacedLayerId: string | null;
  // live/queued camera framing — replaces one-shot lib/studioFraming
  frameRequest: { angleDeg: number; seq: number; at: number } | null;
  /** Consumed-once watermark: requests with seq <= consumedSeq are spent. */
  consumedSeq: number;
  // actions
  setCamera(region: BodyRegion, pose: CameraPose): void;
  setViewUi(patch: ViewUiPatch): void;
  setSheet(patch: { snap?: SheetSnap; tab?: SheetTab }): void;
  setPlanSubview(v: PlanSubview): void;
  requestAdd(opts?: {
    tab?: 'pieces' | 'create';
    spot?: { angleDeg: number; y: number };
  }): void;
  closeAdd(): void;
  setSuppressSelectionSpring(v: boolean): void;
  setJustPlaced(layerId: string | null): void;
  requestFrame(angleDeg: number): void;
  markFrameConsumed(seq: number): void;
};

export const useStudioViewStore = create<StudioViewState>()((set, get) => ({
  camera: {},
  povActive: false,
  viewId: null,
  elbowDeg: 30,
  landmarks: true,
  sheetSnap: 'peek',
  sheetTab: 'layers',
  planSubview: 'list',
  addOpen: false,
  addTab: 'pieces',
  pendingSpot: null,
  addSeq: 0,
  suppressSelectionSpring: false,
  justPlacedLayerId: null,
  frameRequest: null,
  consumedSeq: 0,

  setCamera: (region, pose) =>
    set((s) => ({ camera: { ...s.camera, [region]: pose } })),

  setViewUi: (patch) => set(patch),

  setSheet: (patch) =>
    set((s) => ({
      sheetSnap: patch.snap ?? s.sheetSnap,
      sheetTab: patch.tab ?? s.sheetTab,
    })),

  setPlanSubview: (v) => set({ planSubview: v }),

  requestAdd: (opts) =>
    set((s) => ({
      addOpen: true,
      addTab: opts?.tab ?? 'pieces',
      pendingSpot: opts?.spot ?? null,
      addSeq: s.addSeq + 1,
      // One raised surface at a time: opening the add flow first
      // collapses the StudioSheet to peek so the add sheet/modal is the only
      // thing over the canvas.
      sheetSnap: 'peek',
    })),

  closeAdd: () => set({ addOpen: false, pendingSpot: null }),

  setSuppressSelectionSpring: (v) => set({ suppressSelectionSpring: v }),

  setJustPlaced: (layerId) => set({ justPlacedLayerId: layerId }),

  requestFrame: (angleDeg) => {
    const s = get();
    const seq = Math.max(s.frameRequest?.seq ?? 0, s.consumedSeq) + 1;
    set({ frameRequest: { angleDeg, seq, at: Date.now() } });
  },

  markFrameConsumed: (seq) =>
    set((s) => ({ consumedSeq: Math.max(s.consumedSeq, seq) })),
}));

// ── Lifecycle ───────────────────────────────────────────────────
// Draft switch keeps `camera` + `elbowDeg` (same physical arm) but clears the
// transient add/placement state and drops the plan tab back to its list
// subview. sheetSnap/sheetTab survive (stage 2 clamps an illegal tab at
// render). Region switches don't clear anything except the plan tab, which is
// arm-only. Neither designStore.setActiveRegion nor draftsStore write into
// this store directly — the coupling lives here, as subscriptions.

useDraftsStore.subscribe((state, prev) => {
  if (state.activeDraftId === prev.activeDraftId) return;
  useStudioViewStore.setState({
    addOpen: false,
    pendingSpot: null,
    justPlacedLayerId: null,
    planSubview: 'list',
  });
});

useDesignStore.subscribe((state, prev) => {
  if (state.activeRegion === prev.activeRegion) return;
  if (state.activeRegion === 'back' && useStudioViewStore.getState().sheetTab === 'plan') {
    useStudioViewStore.setState({ sheetTab: 'layers' });
  }
});
