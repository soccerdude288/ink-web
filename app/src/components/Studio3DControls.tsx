import type { MutableRefObject } from 'react';
import { Plus, Minus, X, Undo2, Redo2 } from 'lucide-react';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { useDesignStore } from '../stores/designStore';
import { useIsMobile } from '../hooks/useViewport';

/**
 * On-canvas overlay controls shared by the arm + back 3D surfaces.
 *
 *   - Undo / redo buttons for direct-manipulation edits (move, resize, rotate,
 *     add, delete). The designStore already keeps a history stack and a ⌘Z
 *     handler exists on desktop; these give phones (no keyboard) a visible way
 *     to step back a botched drag. Undo is always shown (disabled until there's
 *     history); redo appears only when there's something to redo.
 *   - Zoom in / out buttons that dolly the OrbitControls camera DIRECTLY,
 *     independent of selection state. This is the fix for "I can't zoom when a
 *     swatch is selected": the wheel is reserved for resizing the selected
 *     layer (enableZoom={!selectedId}), so without these buttons there was no
 *     way to change camera distance while a piece was selected.
 *   - A visible "deselect" button (only while something is selected) so there's
 *     an obvious, mobile-friendly way to clear the selection — previously the
 *     ONLY ways were tapping bare skin precisely or pressing Escape (desktop).
 *
 * Layout is breakpoint-split: desktop keeps the vertical mid-right stack;
 * mobile lays the same buttons in a horizontal row pinned to the bottom-right
 * corner, so the middle of a small canvas stays clear for the arm itself
 * (the vertical stack used to collide with a selected piece's silhouette).
 * Because this component is shared by Arm3D and Back3D, both surfaces get
 * the mobile fix at once.
 *
 * Rendered as a DOM sibling of <Canvas>, so it reads orbitRef.current lazily on
 * click (the canvas has mounted and populated the ref by the time a user taps).
 * @category studio
 */
export function Studio3DControls({
  orbitRef,
  selectedId,
  onSelect,
}: {
  orbitRef: MutableRefObject<OrbitControlsImpl | null>;
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
}) {
  const isMobile = useIsMobile();
  const undo = useDesignStore((s) => s.undo);
  const redo = useDesignStore((s) => s.redo);
  const canUndo = useDesignStore((s) => s.past.length > 0);
  const canRedo = useDesignStore((s) => s.future.length > 0);
  // Scale the camera→target distance by `factor`, clamped to the controls'
  // own min/max so we can't dolly through the model or fly away. factor < 1
  // moves closer (zoom in); > 1 moves away (zoom out).
  const zoomBy = (factor: number) => {
    const orbit = orbitRef.current;
    if (!orbit) return;
    const cam = orbit.object;
    const t = orbit.target;
    const ox = cam.position.x - t.x;
    const oy = cam.position.y - t.y;
    const oz = cam.position.z - t.z;
    const dist = Math.hypot(ox, oy, oz);
    if (dist === 0) return;
    const min = orbit.minDistance ?? 0.1;
    const max = orbit.maxDistance ?? Infinity;
    const next = Math.min(max, Math.max(min, dist * factor));
    const k = next / dist;
    cam.position.set(t.x + ox * k, t.y + oy * k, t.z + oz * k);
    orbit.update();
  };

  const btn =
    'tap-target flex h-8 w-8 items-center justify-center rounded-full border border-[var(--border)] ' +
    'bg-[var(--bg-1)]/85 text-[var(--text-1)] shadow-sm backdrop-blur transition-colors ' +
    'hover:border-[var(--border-strong)] hover:text-[var(--text-0)] active:text-[var(--text-0)]';

  const undoBtn = (
    <button
      className={btn + (canUndo ? '' : ' pointer-events-none opacity-40')}
      onClick={undo}
      disabled={!canUndo}
      aria-label="undo"
      title="undo (⌘Z)"
      data-testid="undo-action"
    >
      <Undo2 size={15} strokeWidth={1.8} />
    </button>
  );
  const redoBtn = canRedo ? (
    <button className={btn} onClick={redo} aria-label="redo" title="redo (⌘⇧Z)" data-testid="redo-action">
      <Redo2 size={15} strokeWidth={1.8} />
    </button>
  ) : null;
  const zoomInBtn = (
    <button className={btn} onClick={() => zoomBy(0.8)} aria-label="zoom in" title="zoom in" data-testid="zoom-in">
      <Plus size={15} strokeWidth={1.8} />
    </button>
  );
  const zoomOutBtn = (
    <button className={btn} onClick={() => zoomBy(1.25)} aria-label="zoom out" title="zoom out" data-testid="zoom-out">
      <Minus size={15} strokeWidth={1.8} />
    </button>
  );
  const deselectBtn =
    selectedId && onSelect ? (
      <button
        className={
          (isMobile ? '' : 'mt-1 ') +
          'tap-target flex h-8 w-8 items-center justify-center rounded-full border ' +
          'border-[rgba(231,86,58,0.5)] bg-[var(--accent-soft)] text-[var(--accent)] ' +
          'shadow-sm backdrop-blur transition-colors hover:bg-[rgba(231,86,58,0.18)]'
        }
        onClick={() => onSelect(null)}
        aria-label="deselect piece"
        title="deselect (Esc)"
        data-testid="deselect-piece"
      >
        <X size={15} strokeWidth={2} />
      </button>
    ) : null;

  if (isMobile) {
    // Horizontal bottom-right row: undo · redo · zoom-out · zoom-in · deselect.
    // No divider — every pixel of width counts at 320px, and the row reads
    // fine without it.
    return (
      <div className="pointer-events-auto absolute bottom-2 right-2 z-10 flex flex-row items-center gap-1">
        {undoBtn}
        {redoBtn}
        {zoomOutBtn}
        {zoomInBtn}
        {deselectBtn}
      </div>
    );
  }

  return (
    <div className="pointer-events-auto absolute right-3 top-1/2 z-10 flex -translate-y-1/2 flex-col items-center gap-1.5">
      {undoBtn}
      {redoBtn}
      {/* visual break between edit-history and camera/selection controls */}
      <div className="my-0.5 h-px w-5 bg-[var(--border)]" aria-hidden />
      {zoomInBtn}
      {zoomOutBtn}
      {deselectBtn}
    </div>
  );
}
