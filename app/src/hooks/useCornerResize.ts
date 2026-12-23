import { useCallback, useEffect, useRef } from 'react';

// ===========================================================================
// useCornerResize — makes the drawn corner pips of a selected layer REAL
// resize grips (they used to be paint-only, and dragging one
// orbited the camera). Surface-agnostic: the caller projects the selected
// layer's corner pips to CSS-pixel screen space (getGrips) and this hook owns
// the pointer plumbing — claim a pointerdown that lands within `gripRadiusPx`
// of a pip, disable orbit, and drive a uniform scale about the piece's center
// through the same onResizeStart/Live/End contract the wheel + pinch paths
// use (one history entry per gesture, live updates in between).
//
// Event-ordering contract (why the listener sits on dom.parentElement in the
// CAPTURE phase): OrbitControls and r3f both listen on the canvas itself, and
// at-target listeners fire in registration order — which we don't control.
// A capture listener on the canvas's parent is GUARANTEED to run before any
// target listener, so the claim (setOrbitEnabled(false) + activeRef) lands
// before OrbitControls or r3f see the event. Mouse claims stop propagation
// outright; touch claims deliberately DON'T — the two-finger pinch tracker
// (useLayerPinch) must still see the first finger so a second finger can
// promote a corner-grab into a pinch (it cancels us via the returned
// `cancel`). r3f's own pointerdown path is expected to early-return while
// `activeRef.current` is true.
// ===========================================================================

/** One corner pip in screen space, tied to the screen-space center of the
 *  copy it belongs to (the scale pivot for the drag ratio). */
export type CornerGrip = {
  x: number;
  y: number;
  centerX: number;
  centerY: number;
};

export type UseCornerResizeOpts = {
  /** The WebGL canvas. Listener actually attaches to its parent (see above). */
  dom: HTMLElement | null;
  /** selectedId && editable && not locked — when false the hook is inert. */
  enabled: boolean;
  /** Caller-owned claim flag: true while a corner drag owns the pointer.
   *  Caller-owned (not hook-created) so surfaces can read it in handlers
   *  declared before this hook runs. */
  activeRef: React.MutableRefObject<boolean>;
  /** Screen-space pips of the selected layer (visible copies only). */
  getGrips: () => CornerGrip[];
  /** Live-read the selected layer (id + dims). */
  getSelected: () => { id: string; widthCm: number; heightCm: number } | undefined;
  /** Surface-specific min/max clamp (same one the wheel/pinch paths use). */
  clampDims: (widthCm: number, heightCm: number) => { widthCm: number; heightCm: number };
  setOrbitEnabled: (enabled: boolean) => void;
  /** Mid-gesture fast-paint flag shared with the paint scheduler. */
  gestureActiveRef: React.MutableRefObject<boolean>;
  /** Gesture-settle full-quality repaint (see paintPerf). */
  requestFullRepaint: () => void;
  onResizeStart?: (id: string) => void;
  onResizeLive?: (id: string, patch: { widthCm: number; heightCm: number }) => void;
  onResizeEnd?: (id: string) => void;
  /** Claim radius around a pip, CSS px. Audit floor is 22. */
  gripRadiusPx?: number;
};

const DEFAULT_GRIP_RADIUS_PX = 22;
// A pointer this close to the scale pivot can't produce a stable ratio.
const MIN_PIVOT_DIST_PX = 8;

export function useCornerResize(opts: UseCornerResizeOpts): {
  /** Abort the in-flight drag WITHOUT firing onResizeEnd (pinch takeover
   *  continues the same gesture; the wrapper's start-guard keeps it one
   *  undo entry). */
  cancel: () => void;
} {
  // Latest props, read at event time — re-renders mid-gesture must not
  // restart the gesture or capture stale callbacks.
  const stateRef = useRef(opts);
  stateRef.current = opts;

  const dragRef = useRef<{
    id: string;
    pointerId: number;
    startX: number;
    startY: number;
    centerX: number;
    centerY: number;
    initDist: number;
    initW: number;
    initH: number;
    started: boolean;
    onMove: (e: PointerEvent) => void;
    onUp: (e: PointerEvent) => void;
  } | null>(null);

  const teardown = useCallback(() => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    stateRef.current.activeRef.current = false;
    window.removeEventListener('pointermove', d.onMove);
    window.removeEventListener('pointerup', d.onUp);
    window.removeEventListener('pointercancel', d.onUp);
    stateRef.current.setOrbitEnabled(true);
  }, []);

  const cancel = useCallback(() => {
    // Pinch takeover: drop the pointer plumbing but leave gestureActiveRef +
    // the wrapper's open gesture alone — the pinch continues them.
    teardown();
  }, [teardown]);

  useEffect(() => {
    const dom = opts.dom;
    if (!dom || !opts.enabled) return;
    // Parent (r3f's wrapper div around the canvas) in the capture phase —
    // guaranteed to fire before OrbitControls/r3f target listeners.
    const host = dom.parentElement ?? dom;

    const nearestGrip = (
      x: number,
      y: number,
    ): { grip: CornerGrip; dist: number } | null => {
      const s = stateRef.current;
      let best: { grip: CornerGrip; dist: number } | null = null;
      for (const grip of s.getGrips()) {
        const d = Math.hypot(x - grip.x, y - grip.y);
        if (!best || d < best.dist) best = { grip, dist: d };
      }
      return best;
    };

    const onDown = (e: PointerEvent) => {
      const s = stateRef.current;
      if (dragRef.current) return;
      if (e.button != null && e.button !== 0) return;
      const radius = s.gripRadiusPx ?? DEFAULT_GRIP_RADIUS_PX;
      const hit = nearestGrip(e.clientX, e.clientY);
      if (!hit || hit.dist > radius) return;
      const layer = s.getSelected();
      if (!layer) return;

      // Claim. Mouse: swallow the event so r3f/orbit never see it. Touch:
      // let it propagate — useLayerPinch needs to track the finger for a
      // possible two-finger promotion; orbit is neutralized via enabled=false
      // and r3f via activeRef.
      s.activeRef.current = true;
      s.setOrbitEnabled(false);
      if (e.pointerType !== 'touch') {
        e.stopPropagation();
        e.preventDefault();
      }

      const centerX = hit.grip.centerX;
      const centerY = hit.grip.centerY;
      const initDist = Math.max(
        MIN_PIVOT_DIST_PX,
        Math.hypot(e.clientX - centerX, e.clientY - centerY),
      );

      const onMove = (me: PointerEvent) => {
        const d = dragRef.current;
        if (!d || me.pointerId !== d.pointerId) return;
        if (!d.started) {
          // Tap-vs-drag threshold so a stray tap on a pip is a no-op (no
          // history entry, no dimension change).
          if (Math.hypot(me.clientX - d.startX, me.clientY - d.startY) < 3) return;
          d.started = true;
          stateRef.current.gestureActiveRef.current = true;
          stateRef.current.onResizeStart?.(d.id);
        }
        const dist = Math.max(
          MIN_PIVOT_DIST_PX,
          Math.hypot(me.clientX - d.centerX, me.clientY - d.centerY),
        );
        const scale = dist / d.initDist;
        stateRef.current.onResizeLive?.(
          d.id,
          stateRef.current.clampDims(d.initW * scale, d.initH * scale),
        );
      };
      const onUp = (ue: PointerEvent) => {
        const d = dragRef.current;
        if (!d || ue.pointerId !== d.pointerId) return;
        const started = d.started;
        const id = d.id;
        teardown();
        if (started) {
          stateRef.current.gestureActiveRef.current = false;
          stateRef.current.requestFullRepaint();
          stateRef.current.onResizeEnd?.(id);
        }
      };

      dragRef.current = {
        id: layer.id,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        centerX,
        centerY,
        initDist,
        initW: layer.widthCm,
        initH: layer.heightCm,
        started: false,
        onMove,
        onUp,
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    };

    // Fine-pointer affordance: hovering a pip shows a resize cursor, so
    // desktop users learn the grips are real without touching the docs.
    const onHover = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      if (dragRef.current) return;
      const s = stateRef.current;
      const radius = s.gripRadiusPx ?? DEFAULT_GRIP_RADIUS_PX;
      const hit = nearestGrip(e.clientX, e.clientY);
      dom.style.cursor = hit && hit.dist <= radius ? 'nwse-resize' : '';
    };

    host.addEventListener('pointerdown', onDown, { capture: true });
    dom.addEventListener('pointermove', onHover);
    return () => {
      host.removeEventListener('pointerdown', onDown, { capture: true });
      dom.removeEventListener('pointermove', onHover);
      dom.style.cursor = '';
      const d = dragRef.current;
      if (d) {
        const started = d.started;
        const id = d.id;
        teardown();
        if (started) {
          stateRef.current.gestureActiveRef.current = false;
          stateRef.current.onResizeEnd?.(id);
        }
      }
    };
  }, [opts.dom, opts.enabled, teardown]);

  return { cancel };
}
