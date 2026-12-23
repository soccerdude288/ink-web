// Store-bound wrapper around the pure Back3D component. Mirrors ArmPreview3D:
// reads layers + selection from Zustand, forwards the studio's direct-
// manipulation callbacks, and shows + edits ONLY layers whose effective region
// is 'back'. Arm layers (region 'arm' or missing) are filtered out so each
// surface stays scoped to its own pieces. Hidden layers are dropped too.
//
// interactive instances persist the camera pose
// per region via studioViewStore (`camera.back`), so arm↔back flips and
// pieces↔studio round trips restore the exact view. No framing channel here —
// frameStudioAt is arm-only by spec.

import { useCallback, useMemo, useRef, useState } from 'react';
import { useDesignStore } from '../../stores/designStore';
import { useStudioViewStore, type CameraPose } from '../../stores/studioViewStore';
import { Back3D } from '../../components/Back3D';
import { layerRegion } from '../../lib/types';

export function BackPreview3D({
  heightPx,
  fill = false,
  interactive = false,
  dockInsetPx,
  dockHidden,
}: {
  heightPx?: number;
  fill?: boolean;
  interactive?: boolean;
  /** Mobile StudioSheet dock riser — forwarded verbatim to Back3D (stage 2). */
  dockInsetPx?: number;
  dockHidden?: boolean;
}) {
  const layers = useDesignStore((s) => s.layers);
  const selectedId = useDesignStore((s) => s.selectedId);
  const select = useDesignStore((s) => s.select);
  const beginInteraction = useDesignStore((s) => s.beginInteraction);
  const updateLayerLive = useDesignStore((s) => s.updateLayerLive);

  // Camera pose persistence (interactive surfaces only) — captured once at
  // mount; written back on orbit settle + unmount.
  const setCamera = useStudioViewStore((s) => s.setCamera);
  const [initialPose] = useState<CameraPose | null>(() =>
    interactive ? (useStudioViewStore.getState().camera.back ?? null) : null,
  );
  const onPoseSettle = useCallback(
    (pose: CameraPose) => setCamera('back', pose),
    [setCamera],
  );

  // Back layers only, visible only. (xNorm/y are reinterpreted per Layer's
  // back-region docs — no wrap correction; the back panel is flat-ish.)
  const visibleLayers = useMemo(
    () => layers.filter((l) => layerRegion(l) === 'back' && !l.hidden),
    [layers],
  );

  // Once-per-gesture history push, same pattern as the arm wrapper.
  const dragOpenRef = useRef(false);
  const resizeOpenRef = useRef(false);

  const onSelect = useCallback((id: string | null) => select(id), [select]);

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

  const onLayerDragEnd = useCallback(() => {
    dragOpenRef.current = false;
  }, []);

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

  const onLayerResizeEnd = useCallback(() => {
    resizeOpenRef.current = false;
  }, []);

  return (
    <Back3D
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
      initialPose={initialPose ?? undefined}
      onPoseSettle={interactive ? onPoseSettle : undefined}
      dockInsetPx={dockInsetPx}
      dockHidden={dockHidden}
    />
  );
}
