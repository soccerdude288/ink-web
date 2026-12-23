import { useEffect, useRef, useState } from 'react';
import { useDesignStore } from '../../stores/designStore';
import { useLibraryStore } from '../../stores/libraryStore';
import { useDraftsStore } from '../../stores/draftsStore';
import { useArmStore } from '../../stores/armStore';
import { layerDisplayName } from '../../lib/layerName';
import { widthAtY } from '../../lib/unwrap';
import { Copy, Crop, ChevronsDown, ChevronsUp, Trash2 } from 'lucide-react';
import { fmt, fromCm, toCm, unitLabel, lengthIn } from '../../lib/units';
import { useImageFromBlobId } from '../../hooks/useImageFromBlobId';
import { BrokenImage } from '../../components/BrokenImage';
import { useStudioViewStore } from '../../stores/studioViewStore';
import type { ImageCrop } from '../../lib/types';

export function Inspector({ onDelete }: { onDelete?: (id: string, name: string) => void } = {}) {
  const selectedId = useDesignStore((s) => s.selectedId);
  const layer = useDesignStore((s) => s.layers.find((l) => l.id === selectedId));
  const layerCount = useDesignStore((s) => s.layers.length);
  const updateLayer = useDesignStore((s) => s.updateLayer);
  const removeLayer = useDesignStore((s) => s.removeLayer);
  const duplicateLayer = useDesignStore((s) => s.duplicateLayer);
  const sendBack = useDesignStore((s) => s.sendBack);
  const bringForward = useDesignStore((s) => s.bringForward);
  const arm = useArmStore((s) => s.arm);
  // Lengths are STORED in cm and only presented in the user's units.
  const units = arm.units;
  // For layerDisplayName: legacy "style · Ncm" layers borrow their prompt-
  // derived name from the library tile they were placed from.
  const tiles = useLibraryStore((s) => s.tiles);
  const [cropOpen, setCropOpen] = useState(false);
  // View-role shared draft: every input is disabled and the action footer is
  // replaced with a "view only" note — the inspector stays a readout.
  const readOnly = useDraftsStore((s) => s.foreignActive?.role === 'view');

  // Local deletion handler: if a parent supplied an `onDelete` hook (used by
  // Studio to surface an in-canvas undo toast), defer to it so the toast can
  // capture the layer's display name before it's removed. Otherwise fall back
  // to the bare store action.
  const handleDelete = (id: string, name: string) => {
    if (onDelete) onDelete(id, name);
    else removeLayer(id);
  };

  if (!layer) {
    // Nothing selected. With zero layers there's nothing TO select, so the
    // "select a piece" copy would be a dead end — point at the create panel
    // instead.
    if (layerCount === 0) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <div>
            <div className="eyebrow mb-1">inspector</div>
            <div className="max-w-[200px] text-xs text-[var(--text-2)]">
              {readOnly
                ? 'no pieces in this shared draft yet.'
                : 'no pieces yet — generate flash or upload art to get started.'}
            </div>
          </div>
          {!readOnly && (
            <button
              className="btn"
              onClick={() => useStudioViewStore.getState().requestAdd({ tab: 'create' })}
            >
              new piece
            </button>
          )}
        </div>
      );
    }
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
        <div className="eyebrow mb-1">inspector</div>
        <div className="max-w-[200px] text-xs text-[var(--text-2)]">
          select a piece on the canvas to edit position, size, rotation, and wrap correction.
        </div>
      </div>
    );
  }

  // Back-surface pieces live on the flat Back3D canvas, which ignores `repeats`
  // and `wrapCorrection` and has no circumference. The wraps control, the wrap-
  // correction slider, and the "wider than arm — will wrap" warning are all
  // arm-only — for a back piece they're no-ops with copy describing the wrong
  // surface, so hide them.
  const isBack = layer.region === 'back';

  const displayName = layerDisplayName(layer, tiles);

  // Soft-warn if W exceeds the local circumference at the layer's center Y.
  const centerY = layer.y + layer.heightCm / 2;
  const localCirc = widthAtY(arm, centerY);
  const overflowsCirc = !isBack && layer.widthCm > localCirc;

  return (
    <>
    <div className="flex flex-1 flex-col gap-4 p-4 overflow-y-auto">
      <div>
        <div className="eyebrow">selected</div>
        <div className="mt-0.5 truncate text-sm text-[var(--text-0)]">{displayName}</div>
      </div>

      <div>
        <div className="grid grid-cols-3 gap-2">
          {/* Clamp to a positive, sane range. A typed 0 / negative width made the
              piece collapse to nothing and become un-clickable on the canvas. */}
          <PillNum label="W" value={fromCm(layer.widthCm, units)} suffix={unitLabel(units)} disabled={readOnly} onCommit={(v) => updateLayer(layer.id, { widthCm: Math.min(200, Math.max(0.5, toCm(v, units))) })} />
          <PillNum label="H" value={fromCm(layer.heightCm, units)} suffix={unitLabel(units)} disabled={readOnly} onCommit={(v) => updateLayer(layer.id, { heightCm: Math.min(200, Math.max(0.5, toCm(v, units))) })} />
          <PillNum label="ROT" value={layer.rotation} suffix="°" disabled={readOnly} onCommit={(v) => updateLayer(layer.id, { rotation: v })} />
        </div>
        {overflowsCirc && (
          <div
            className="mt-1.5 text-[10px] leading-snug text-[var(--accent)]"
            data-testid="w-overflow-warning"
          >
            wider than arm at this height — will wrap
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <PillNum label="ANGLE" value={layer.angleDeg} suffix="°" disabled={readOnly} onCommit={(v) => updateLayer(layer.id, { angleDeg: v })} />
        <PillNum label="Y" value={fromCm(layer.y, units)} suffix={unitLabel(units)} disabled={readOnly} onCommit={(v) => updateLayer(layer.id, { y: toCm(v, units) })} />
      </div>

      {!isBack && (
        <div>
          <div className="mb-1 flex items-baseline justify-between">
            <span className="eyebrow">wraps</span>
            <span className="numeric text-xs text-[var(--text-1)]">{layer.repeats ?? 1}×</span>
          </div>
          <div className="pill-group" role="radiogroup" aria-label="wraps">
            {[1, 2, 3, 4, 6, 8].map((n) => (
              <button
                key={n}
                type="button"
                aria-pressed={(layer.repeats ?? 1) === n}
                disabled={readOnly}
                onClick={() => updateLayer(layer.id, { repeats: n })}
                title={`${n} ${n === 1 ? 'copy' : 'copies'} around the arm`}
              >
                {n}×
              </button>
            ))}
          </div>
          <div className="mt-1 text-[10px] leading-snug text-[var(--text-3)]">
            tile the design N times evenly around the arm.
          </div>
        </div>
      )}

      {!isBack && (
        <div>
          <div className="mb-2 flex items-baseline justify-between">
            <span className="eyebrow">wrap correction</span>
            <span className="numeric text-xs text-[var(--text-1)]">{layer.wrapCorrection.toFixed(2)}</span>
          </div>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={layer.wrapCorrection}
            disabled={readOnly}
            onChange={(e) => updateLayer(layer.id, { wrapCorrection: parseFloat(e.target.value) })}
            className="w-full accent-[var(--accent)]"
          />
          <div className="mt-1 text-[10px] leading-snug text-[var(--text-3)]">
            compensates for curvature at this point on the arm.
          </div>
        </div>
      )}

      <div>
        <div className="eyebrow mb-2">fill</div>
        <div className="pill-group" role="radiogroup">
          {(['blackwork', 'color', 'greywash'] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={layer.fillMode === m}
              disabled={readOnly}
              onClick={() => updateLayer(layer.id, { fillMode: m })}
            >
              {m}
            </button>
          ))}
        </div>
      </div>

      <div>
        <div className="mb-2 flex items-baseline justify-between">
          <span className="eyebrow">opacity</span>
          <span className="numeric text-xs text-[var(--text-1)]">{Math.round(layer.opacity * 100)}%</span>
        </div>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={layer.opacity}
          disabled={readOnly}
          onChange={(e) => updateLayer(layer.id, { opacity: parseFloat(e.target.value) })}
          className="w-full accent-[var(--accent)]"
        />
      </div>

      {layer.imageBlobId && !readOnly && (
        <div>
          <div className="mb-2 flex items-baseline justify-between">
            <span className="eyebrow">source image</span>
            {layer.imageCrop && (
              <button
                className="text-[10px] text-[var(--accent)] hover:underline"
                onClick={() => updateLayer(layer.id, { imageCrop: undefined })}
              >
                reset crop
              </button>
            )}
          </div>
          <button
            className="btn w-full justify-center"
            onClick={() => setCropOpen(true)}
            data-testid="open-crop"
          >
            <Crop size={14} strokeWidth={1.5} />
            {layer.imageCrop ? 'edit crop' : 'crop image'}
          </button>
        </div>
      )}

      {readOnly ? (
        <div
          className="mt-auto border-t border-[var(--border)] pt-3 text-center text-[10px] uppercase tracking-wideish text-[var(--text-3)]"
          data-testid="inspector-view-only"
        >
          view only
        </div>
      ) : (
        <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3">
          <button
            className="btn"
            onClick={() => sendBack(layer.id)}
            title="send to back"
            aria-label="send to back"
          >
            <ChevronsDown size={14} strokeWidth={1.5} />
            to back
          </button>
          <button
            className="btn"
            onClick={() => bringForward(layer.id)}
            title="bring forward"
            aria-label="bring forward"
          >
            <ChevronsUp size={14} strokeWidth={1.5} />
            forward
          </button>
          <button className="btn" onClick={() => duplicateLayer(layer.id)} title="duplicate">
            <Copy size={14} strokeWidth={1.5} />
            duplicate
          </button>
          <button
            className="btn ml-auto"
            onClick={() => handleDelete(layer.id, displayName)}
            title="delete"
            aria-label="delete"
          >
            <Trash2 size={14} strokeWidth={1.5} />
          </button>
        </div>
      )}

      <div className="text-[10px] text-[var(--text-3)] numeric">
        {fmt(layer.angleDeg)}° · {lengthIn(layer.y, units)} · {fmt(fromCm(layer.widthCm, units))} × {lengthIn(layer.heightCm, units)}
      </div>
    </div>
    {cropOpen && layer.imageBlobId && (
      <CropModal
        blobId={layer.imageBlobId}
        crop={layer.imageCrop}
        onApply={(c) => {
          updateLayer(layer.id, { imageCrop: c });
          setCropOpen(false);
        }}
        onClose={() => setCropOpen(false)}
      />
    )}
    </>
  );
}

/**
 * Modal crop editor for a placed swatch's source image. Shows the image and a
 * draggable crop rectangle (drag the body to reposition, the corners to
 * resize). Crop is stored in normalized [0,1] coordinates of the source image
 * so it's resolution-independent and survives sync. Applying a full-frame crop
 * clears it (stored as undefined) to keep serialization clean.
 */
function CropModal({
  blobId,
  crop,
  onApply,
  onClose,
}: {
  blobId: string;
  crop?: ImageCrop;
  onApply: (crop: ImageCrop | undefined) => void;
  onClose: () => void;
}) {
  const { img, status, retry } = useImageFromBlobId(blobId);
  const [rect, setRect] = useState<ImageCrop>(crop ?? { x: 0, y: 0, w: 1, h: 1 });
  const boxRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    mode: 'move' | 'nw' | 'ne' | 'sw' | 'se';
    startX: number;
    startY: number;
    start: ImageCrop;
  } | null>(null);

  const MIN = 0.06;
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Lock background scroll while the crop modal is open — belt-and-suspenders
  // with touch-none so a drag gesture can never bleed into a page scroll.
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const norm = (e: React.PointerEvent) => {
    const box = boxRef.current?.getBoundingClientRect();
    if (!box || box.width === 0 || box.height === 0) return null;
    return { x: (e.clientX - box.left) / box.width, y: (e.clientY - box.top) / box.height };
  };

  const onDown = (mode: NonNullable<typeof dragRef.current>['mode']) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const p = norm(e);
    if (!p) return;
    dragRef.current = { mode, startX: p.x, startY: p.y, start: rect };
    boxRef.current?.setPointerCapture(e.pointerId);
  };

  const onMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    const p = norm(e);
    if (!d || !p) return;
    const dx = p.x - d.startX;
    const dy = p.y - d.startY;
    const f = d.start;
    let L = f.x;
    let T = f.y;
    let R = f.x + f.w;
    let B = f.y + f.h;
    if (d.mode === 'move') {
      const nl = Math.max(0, Math.min(1 - f.w, f.x + dx));
      const nt = Math.max(0, Math.min(1 - f.h, f.y + dy));
      L = nl;
      T = nt;
      R = nl + f.w;
      B = nt + f.h;
    } else {
      if (d.mode === 'nw' || d.mode === 'sw') L = Math.min(clamp01(f.x + dx), R - MIN);
      if (d.mode === 'ne' || d.mode === 'se') R = Math.max(clamp01(f.x + f.w + dx), L + MIN);
      if (d.mode === 'nw' || d.mode === 'ne') T = Math.min(clamp01(f.y + dy), B - MIN);
      if (d.mode === 'sw' || d.mode === 'se') B = Math.max(clamp01(f.y + f.h + dy), T + MIN);
    }
    setRect({ x: L, y: T, w: R - L, h: B - T });
  };

  const onUp = (e: React.PointerEvent) => {
    dragRef.current = null;
    try {
      boxRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* pointer already released */
    }
  };

  const isFull = rect.x <= 0.001 && rect.y <= 0.001 && rect.w >= 0.999 && rect.h >= 0.999;
  const pct = (v: number) => `${v * 100}%`;
  // Each corner is a 28px transparent hit area (grabbable on touch) wrapping a
  // smaller visible dot. `touch-none` MUST be on every draggable element, not
  // just the container — iOS Safari ignores an ancestor's touch-action, so
  // without it a drag starting on a handle scrolls the page instead of grabbing.
  const handleHit = 'absolute flex h-7 w-7 touch-none items-center justify-center';
  const handleDot =
    'pointer-events-none h-3.5 w-3.5 rounded-full border-2 border-white bg-[var(--accent)] shadow';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-[var(--border)] bg-[var(--bg-1)] p-4 shadow-xl">
        <div className="flex items-center justify-between">
          <span className="eyebrow">crop image</span>
          <span className="text-[10px] text-[var(--text-3)]">drag the box · pull the corners</span>
        </div>

        {/* Gutter around the image so the corner handles (which sit ~14px
            OUTSIDE the crop edge) always land in clear, grabbable space —
            never jammed against the modal header or the screen edge, which made
            the top handles feel un-grabbable on phones. */}
        <div className="flex items-center justify-center p-4">
          <div
            ref={boxRef}
            className="relative inline-block touch-none select-none"
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
          >
            {img ? (
              <img
                src={img.src}
                alt="source"
                draggable={false}
                className="block max-h-[52vh] max-w-full rounded"
              />
            ) : status === 'error' ? (
              <div className="flex h-48 w-72 items-center justify-center rounded bg-[var(--bg-2)]">
                <BrokenImage onRetry={retry} />
              </div>
            ) : (
              <div className="flex h-48 w-72 items-center justify-center rounded bg-[var(--bg-2)] text-xs text-[var(--text-3)]">
                loading image…
              </div>
            )}
            {img && (
              <div
                className="absolute cursor-move touch-none select-none border-2 border-[var(--accent)]"
                style={{
                  left: pct(rect.x),
                  top: pct(rect.y),
                  width: pct(rect.w),
                  height: pct(rect.h),
                  boxShadow: '0 0 0 9999px rgba(0,0,0,0.55)',
                }}
                onPointerDown={onDown('move')}
              >
                <div className={`${handleHit} -left-3.5 -top-3.5 cursor-nwse-resize`} onPointerDown={onDown('nw')}>
                  <span className={handleDot} />
                </div>
                <div className={`${handleHit} -right-3.5 -top-3.5 cursor-nesw-resize`} onPointerDown={onDown('ne')}>
                  <span className={handleDot} />
                </div>
                <div className={`${handleHit} -bottom-3.5 -left-3.5 cursor-nesw-resize`} onPointerDown={onDown('sw')}>
                  <span className={handleDot} />
                </div>
                <div className={`${handleHit} -bottom-3.5 -right-3.5 cursor-nwse-resize`} onPointerDown={onDown('se')}>
                  <span className={handleDot} />
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2">
          <button
            className="btn"
            onClick={() => setRect({ x: 0, y: 0, w: 1, h: 1 })}
            disabled={isFull}
          >
            reset
          </button>
          <div className="flex items-center gap-2">
            <button className="btn" onClick={onClose}>
              cancel
            </button>
            <button
              className="btn btn-primary"
              data-testid="apply-crop"
              onClick={() => onApply(isFull ? undefined : rect)}
            >
              apply
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Numeric input with blur-commit semantics:
 * - Local state holds the editing string; the underlying store value is only
 *   written on blur or when the user presses Enter.
 * - Escape reverts the field to the last committed value without writing.
 * - This prevents per-keystroke `updateLayer` calls from flooding the 50-entry
 *   undo stack (two numeric edits used to consume it entirely).
 */
function PillNum({
  label,
  value,
  suffix,
  disabled = false,
  onCommit,
}: {
  label: string;
  value: number;
  suffix: string;
  disabled?: boolean;
  onCommit: (v: number) => void;
}) {
  const formatted = (v: number) => (Number.isFinite(v) ? Number(v.toFixed(1)).toString() : '0');
  // `draft` holds the working text while the user is editing; `editing` is
  // flipped on focus and cleared on blur/Enter/Escape. While not editing,
  // we display the canonical formatted value derived from `value` so external
  // updates (drag, transformer, undo) are mirrored without a useEffect.
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string>(() => formatted(value));
  const displayed = editing ? draft : formatted(value);

  const commit = () => {
    const n = parseFloat(draft);
    if (Number.isFinite(n) && Math.abs(n - value) > 1e-6) {
      onCommit(n);
    }
    setEditing(false);
  };

  return (
    <label className="flex h-10 items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-3">
      <span className="text-[10px] uppercase tracking-wideish text-[var(--text-3)]">{label}</span>
      <input
        className="numeric flex-1 bg-transparent text-sm text-[var(--text-0)] outline-none [appearance:textfield] disabled:opacity-60"
        type="number"
        step="0.1"
        disabled={disabled}
        value={displayed}
        onFocus={() => {
          setDraft(formatted(value));
          setEditing(true);
        }}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            (e.target as HTMLInputElement).blur();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            setDraft(formatted(value));
            setEditing(false);
            (e.target as HTMLInputElement).blur();
          }
        }}
      />
      <span className="text-[10px] text-[var(--text-3)] numeric">{suffix}</span>
    </label>
  );
}
