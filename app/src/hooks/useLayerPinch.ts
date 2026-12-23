import { useEffect, useRef } from 'react';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';

// ===========================================================================
// useLayerPinch — two-finger pinch + twist on a selected layer, extracted from
// Arm3D so Back3D gets touch resize/rotate parity. Distance
// ratio between the fingers = uniform scale; angle delta = rotation.
//
// SCOPE RULE (so pinch doesn't hijack camera zoom): the gesture claims
// the pinch ONLY when the FIRST finger landed on the selected piece — the
// caller answers that via `ownsPoint` (surface-specific raycast + rect test
// with fat-finger slack). Any other two-finger touch is left entirely to
// OrbitControls, whose enableZoom is now always-true.
//
// While a claimed gesture is active, OrbitControls' touch handlers are
// silenced (enabled=false + touches cleared) so the camera doesn't fight the
// layer manipulation; both are restored on gesture end. Reads live state
// through a ref so re-renders mid-gesture don't restart it (which would
// explode the undo stack).
// ===========================================================================

export type PinchTargetLayer = {
  id: string;
  widthCm: number;
  heightCm: number;
  rotation: number;
  locked?: boolean;
};

export type UseLayerPinchOpts = {
  /** The WebGL canvas (pointerdown source; moves/ups are window-level). */
  dom: HTMLElement | null;
  /** selectedId && editable — when false the hook is inert. */
  enabled: boolean;
  /** Re-attach key: the effect re-subscribes when the selection changes. */
  selectedId: string | null;
  orbitRef?: React.MutableRefObject<OrbitControlsImpl | null>;
  setOrbitEnabled: (enabled: boolean) => void;
  /** Does this CSS-pixel point land on the selected piece (with slack)? */
  ownsPoint: (clientX: number, clientY: number) => boolean;
  /** Live-read the selected layer. */
  getSelected: () => PinchTargetLayer | undefined;
  /** Surface-specific min/max clamp (same as the wheel path's). */
  clampDims: (widthCm: number, heightCm: number) => { widthCm: number; heightCm: number };
  /**
   * Twist direction. -1 on the arm: its cylinder texture is X-mirrored
   * (tex.repeat.x = -1) so the arm shows visible_rotation = -layer.rotation,
   * and the raw screen-space twist must be NEGATED for a clockwise
   * finger-twist to read clockwise on the skin (regression guarded by
   * e2e/studio-twist.spec.ts). +1 on the unmirrored back panel.
   */
  twistSign: 1 | -1;
  /** Mid-gesture fast-paint flag shared with the paint scheduler. */
  gestureActiveRef: React.MutableRefObject<boolean>;
  /** Gesture-settle full-quality repaint (see paintPerf). */
  requestFullRepaint: () => void;
  /** Cancel any single-finger move drag / corner-grip drag in flight — the
   *  second finger promotes those into this pinch. */
  cancelInProgressDrag: () => void;
  onResizeStart?: (id: string) => void;
  onResizeLive?: (
    id: string,
    patch: { widthCm: number; heightCm: number; rotation: number },
  ) => void;
  onResizeEnd?: (id: string) => void;
};

export function useLayerPinch(opts: UseLayerPinchOpts): void {
  // Latest props, read at event time (see header).
  const stateRef = useRef(opts);
  stateRef.current = opts;

  useEffect(() => {
    const dom = opts.dom;
    if (!dom || !opts.enabled || !opts.selectedId) return;
    const selectedId = opts.selectedId;
    const pointers = new Map<number, { x: number; y: number }>();
    type Gesture = {
      id: string;
      initDist: number;
      initAngleRad: number;
      initWidth: number;
      initHeight: number;
      initRotation: number;
      started: boolean;
    };
    let gesture: Gesture | null = null;
    const orbit = opts.orbitRef?.current;
    const priorTouches = orbit
      ? { ONE: orbit.touches.ONE, TWO: orbit.touches.TWO }
      : null;

    const start = () => {
      const s = stateRef.current;
      const layer = s.getSelected();
      if (!layer || layer.id !== selectedId || layer.locked) return;
      const [a, b] = Array.from(pointers.values());
      if (!a || !b) return;
      // Scope rule: the FIRST finger (insertion order) must be on the piece;
      // otherwise this two-finger touch is a camera zoom and orbit keeps it.
      if (!s.ownsPoint(a.x, a.y)) return;
      s.cancelInProgressDrag();
      s.setOrbitEnabled(false);
      if (orbit) {
        // Silence OrbitControls during the gesture. Single-finger orbit is
        // also paused (setOrbitEnabled(false)) so a stray finger lift doesn't
        // hand control back mid-pinch.
        orbit.touches = {
          ONE: undefined as unknown as (typeof orbit.touches)['ONE'],
          TWO: undefined as unknown as (typeof orbit.touches)['TWO'],
        };
      }
      gesture = {
        id: layer.id,
        initDist: Math.hypot(b.x - a.x, b.y - a.y) || 1,
        initAngleRad: Math.atan2(b.y - a.y, b.x - a.x),
        initWidth: layer.widthCm,
        initHeight: layer.heightCm,
        initRotation: layer.rotation,
        started: false,
      };
    };

    const update = () => {
      if (!gesture) return;
      const [a, b] = Array.from(pointers.values());
      if (!a || !b) return;
      const s = stateRef.current;
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const angleRad = Math.atan2(b.y - a.y, b.x - a.x);
      const scale = Math.max(0.1, dist / gesture.initDist);
      const rotation =
        gesture.initRotation +
        s.twistSign * (((angleRad - gesture.initAngleRad) * 180) / Math.PI);
      const dims = s.clampDims(gesture.initWidth * scale, gesture.initHeight * scale);
      if (!gesture.started) {
        gesture.started = true;
        s.gestureActiveRef.current = true;
        s.onResizeStart?.(gesture.id);
      }
      s.onResizeLive?.(gesture.id, { ...dims, rotation });
    };

    const end = () => {
      const s = stateRef.current;
      if (gesture?.started) {
        // Pinch settle → full-quality repaint (see the paintScheduler doc).
        s.gestureActiveRef.current = false;
        s.requestFullRepaint();
        s.onResizeEnd?.(gesture.id);
      }
      gesture = null;
      s.setOrbitEnabled(true);
      if (orbit && priorTouches) orbit.touches = { ...priorTouches };
    };

    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2 && !gesture) start();
    };
    const onMove = (e: PointerEvent) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (gesture) {
        e.preventDefault();
        update();
      }
    };
    const onUp = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (gesture && pointers.size < 2) end();
    };

    dom.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      dom.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (gesture?.started) {
        stateRef.current.gestureActiveRef.current = false;
        stateRef.current.onResizeEnd?.(gesture.id);
      }
      if (orbit && priorTouches) orbit.touches = { ...priorTouches };
    };
    // enabled/selectedId re-attach on selection change (rare); everything else
    // is read live through stateRef.
  }, [opts.dom, opts.enabled, opts.selectedId, opts.orbitRef]);
}
