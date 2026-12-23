// Store-bound wrapper around the pure Arm3D component. Reads the current
// arm and layers from Zustand, hands them off, and forwards the studio's
// direct-manipulation callbacks so a tap on the 3D surface selects a
// layer and a drag moves it. The pure Arm3D stays presentational; Sandbox
// drives it directly with its own state and no design-store coupling.
//
// Hidden layers are filtered out before reaching Arm3D — the 3D texture
// painter doesn't need to know about visibility; treating them as "not in
// the list" is the cleanest cut without touching Arm3D internals. Locked
// layers stay visible AND selectable (so the inspector/strip can unlock
// them), but every drag/resize/rotate path inside Arm3D declines on them.
//
// interactive instances also bind
// studioViewStore — camera pose / elbow / landmarks / view-chip highlight
// survive navigation, and the payoff-framing channel (frameStudioAt →
// requestFrame) is consumed here: at mount (initial pose precedence) or as a
// live azimuth tween when the arm is already up. Non-interactive instances
// stay store-free, exactly as before.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useArmStore } from '../../stores/armStore';
import { useDesignStore } from '../../stores/designStore';
import { useDraftsStore } from '../../stores/draftsStore';
import { useSleevePlanStore } from '../../stores/sleevePlanStore';
import { useIsMobile } from '../../hooks/useViewport';
import {
  FRAME_TTL_MS,
  useStudioViewStore,
  type CameraPose,
  type ElbowPreset,
  type StudioViewId,
} from '../../stores/studioViewStore';
import { Arm3D } from '../../components/Arm3D';
import { layerRegion } from '../../lib/types';

export function ArmPreview3D({
  heightPx,
  fill = false,
  interactive = false,
  dockInsetPx,
  dockHidden,
}: {
  heightPx?: number;
  fill?: boolean;
  interactive?: boolean;
  /** Mobile StudioSheet dock riser — forwarded verbatim to Arm3D (stage 2). */
  dockInsetPx?: number;
  dockHidden?: boolean;
}) {
  const arm = useArmStore((s) => s.arm);
  const layers = useDesignStore((s) => s.layers);
  const selectedId = useDesignStore((s) => s.selectedId);
  const select = useDesignStore((s) => s.select);
  const beginInteraction = useDesignStore((s) => s.beginInteraction);
  const updateLayerLive = useDesignStore((s) => s.updateLayerLive);

  // ── studioViewStore bindings (interactive surfaces only) ──────────────────
  const elbowDeg = useStudioViewStore((s) => s.elbowDeg);
  const landmarks = useStudioViewStore((s) => s.landmarks);
  const setCamera = useStudioViewStore((s) => s.setCamera);
  const setViewUi = useStudioViewStore((s) => s.setViewUi);
  // Stage 3: long-press place-here (mobile only; disabled at FULL snap — only
  // a canvas sliver shows — and while the add flow is already open) + the
  // one-shot placement pulse. These selectors piggyback on re-renders the
  // dockInsetPx prop already causes per snap change.
  const isMobile = useIsMobile();
  const sheetSnap = useStudioViewStore((s) => s.sheetSnap);
  const addOpen = useStudioViewStore((s) => s.addOpen);
  const justPlacedLayerId = useStudioViewStore((s) => s.justPlacedLayerId);
  const onSkinLongPress = useCallback((spot: { angleDeg: number; y: number }) => {
    useStudioViewStore.getState().requestAdd({ tab: 'pieces', spot });
  }, []);
  const onPlacedPulseDone = useCallback(() => {
    useStudioViewStore.getState().setJustPlaced(null);
  }, []);
  const longPressEnabled = interactive && isMobile && sheetSnap !== 'full' && !addOpen;

  // Mount-time camera precedence: fresh unconsumed frameRequest →
  // stored camera['arm'] pose → CAM_HOME. The initializer is a PURE read
  // (StrictMode double-invokes it); the actual consumption (watermark stamp)
  // happens in the mount effect below, keyed to the exact seq adopted here.
  const [initialCam] = useState<{
    angleDeg: number | null;
    frameSeq: number | null;
    pose: CameraPose | null;
    viewId: StudioViewId | null;
    povActive: boolean;
  }>(() => {
    if (!interactive) {
      return { angleDeg: null, frameSeq: null, pose: null, viewId: null, povActive: false };
    }
    const s = useStudioViewStore.getState();
    const fr = s.frameRequest;
    const fresh = fr && fr.seq > s.consumedSeq && Date.now() - fr.at <= FRAME_TTL_MS;
    return {
      angleDeg: fresh ? fr.angleDeg : null,
      frameSeq: fresh ? fr.seq : null,
      // Payoff framing wins over the remembered pose.
      pose: fresh ? null : (s.camera.arm ?? null),
      viewId: s.viewId,
      povActive: s.povActive,
    };
  });
  useEffect(() => {
    if (initialCam.frameSeq != null) {
      useStudioViewStore.getState().markFrameConsumed(initialCam.frameSeq);
    }
    // initialCam is captured once per mount; this runs exactly once.
  }, [initialCam]);

  // Live framing channel: a requestFrame() that lands while the arm is
  // mounted becomes an azimuth tween (Arm3D `frameAt`). Consumed-once via the
  // watermark, so a later remount can never replay it.
  const [frameAt, setFrameAt] = useState<{ angleDeg: number; seq: number } | null>(null);
  useEffect(() => {
    if (!interactive) return;
    return useStudioViewStore.subscribe((state, prev) => {
      const fr = state.frameRequest;
      if (!fr || fr === prev.frameRequest) return;
      if (fr.seq <= state.consumedSeq) return;
      state.markFrameConsumed(fr.seq);
      setFrameAt({ angleDeg: fr.angleDeg, seq: fr.seq });
    });
  }, [interactive]);

  const onPoseSettle = useCallback(
    (pose: CameraPose) => setCamera('arm', pose),
    [setCamera],
  );
  const onElbowChange = useCallback(
    (deg: ElbowPreset) => setViewUi({ elbowDeg: deg }),
    [setViewUi],
  );
  const onLandmarksChange = useCallback(
    (visible: boolean) => setViewUi({ landmarks: visible }),
    [setViewUi],
  );
  const onViewStateChange = useCallback(
    (s: { viewId: StudioViewId; povActive: boolean }) => setViewUi(s),
    [setViewUi],
  );

  // ARM layers only (region 'arm' or missing) — back layers live on the back
  // surface. Hidden layers are also dropped (the painter doesn't need them).
  const visibleLayers = useMemo(
    () => layers.filter((l) => layerRegion(l) === 'arm' && !l.hidden),
    [layers],
  );

  // Once-per-drag history push: Arm3D fires onLayerDragStart on the first
  // move past the tap-vs-drag threshold; we snapshot then so a long drag
  // collapses into a single undo entry. The same pattern wraps resize
  // (start/live/end fired by Arm3D's wheel-to-resize handler).
  const dragOpenRef = useRef(false);
  const resizeOpenRef = useRef(false);

  const onSelect = useCallback((id: string | null) => select(id), [select]);

  // Sleeve-plan truth mirror: when a finished canvas
  // gesture landed on a layer OWNED by the active draft's sleeve plan, write
  // the layer's settled geometry back into the plan piece — cm into
  // widthCm/heightCm (resize gestures) and (angleDeg, y) into manualDrop
  // (every gesture; resolvePlan places a manualDrop piece exactly there and
  // routes the solver around it). Without this the working corner grips were
  // a tool whose output the plan silently discarded: the next reblock (an
  // unrelated zone change, a stepper tap on another piece) reverted every
  // hand-adjusted block to solver geometry. Gesture-END only — never on live
  // ticks — so a drag stays one plan write, not sixty a second.
  const mirrorPlanPiece = useCallback((layerId: string, opts: { size: boolean }) => {
    const draftId = useDraftsStore.getState().activeDraftId;
    if (!draftId) return;
    const planStore = useSleevePlanStore.getState();
    const piece = planStore.plans[draftId]?.pieces.find((p) => p.layerId === layerId);
    if (!piece) return;
    const layer = useDesignStore.getState().layers.find((l) => l.id === layerId);
    if (!layer) return;
    planStore.updatePiece(draftId, piece.id, {
      manualDrop: { angleDeg: layer.angleDeg, y: layer.y },
      ...(opts.size ? { widthCm: layer.widthCm, heightCm: layer.heightCm } : {}),
    });
  }, []);

  const onLayerDragStart = useCallback(() => {
    if (dragOpenRef.current) return;
    dragOpenRef.current = true;
    beginInteraction();
  }, [beginInteraction]);

  const onLayerDragLive = useCallback(
    (
      id: string,
      patch: { angleDeg?: number; y?: number; rotation?: number },
    ) => {
      updateLayerLive(id, patch);
    },
    [updateLayerLive],
  );

  const onLayerDragEnd = useCallback(
    (id: string) => {
      dragOpenRef.current = false;
      mirrorPlanPiece(id, { size: false });
    },
    [mirrorPlanPiece],
  );

  const onLayerResizeStart = useCallback(() => {
    if (resizeOpenRef.current) return;
    resizeOpenRef.current = true;
    beginInteraction();
  }, [beginInteraction]);

  const onLayerResizeLive = useCallback(
    (
      id: string,
      patch: { widthCm?: number; heightCm?: number; rotation?: number },
    ) => {
      updateLayerLive(id, patch);
    },
    [updateLayerLive],
  );

  const onLayerResizeEnd = useCallback(
    (id: string) => {
      resizeOpenRef.current = false;
      mirrorPlanPiece(id, { size: true });
    },
    [mirrorPlanPiece],
  );

  return (
    <Arm3D
      arm={arm}
      layers={visibleLayers}
      fill={fill}
      heightPx={heightPx}
      selectedId={interactive ? selectedId : null}
      onSelect={interactive ? onSelect : undefined}
      onLayerDragStart={interactive ? onLayerDragStart : undefined}
      onLayerDragLive={interactive ? onLayerDragLive : undefined}
      onLayerDragEnd={interactive ? onLayerDragEnd : undefined}
      onLayerResizeStart={interactive ? onLayerResizeStart : undefined}
      onLayerResizeLive={interactive ? onLayerResizeLive : undefined}
      onLayerResizeEnd={interactive ? onLayerResizeEnd : undefined}
      initialAngleDeg={initialCam.angleDeg ?? undefined}
      initialPose={initialCam.pose ?? undefined}
      onPoseSettle={interactive ? onPoseSettle : undefined}
      elbowDeg={interactive ? elbowDeg : undefined}
      onElbowChange={interactive ? onElbowChange : undefined}
      landmarksVisible={interactive ? landmarks : undefined}
      onLandmarksChange={interactive ? onLandmarksChange : undefined}
      initialViewId={interactive ? (initialCam.viewId ?? undefined) : undefined}
      initialPovActive={interactive ? initialCam.povActive : undefined}
      onViewStateChange={interactive ? onViewStateChange : undefined}
      frameAt={interactive ? frameAt : undefined}
      dockInsetPx={dockInsetPx}
      dockHidden={dockHidden}
      onSkinLongPress={longPressEnabled ? onSkinLongPress : undefined}
      justPlacedLayerId={interactive ? justPlacedLayerId : undefined}
      onPlacedPulseDone={interactive ? onPlacedPulseDone : undefined}
    />
  );
}
