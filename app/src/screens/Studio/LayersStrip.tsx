import { useDesignStore } from '../../stores/designStore';
import { useArmStore } from '../../stores/armStore';
import { fromCm, unitLabel } from '../../lib/units';
import { useLibraryStore } from '../../stores/libraryStore';
import { useDraftsStore } from '../../stores/draftsStore';
import { layerDisplayName } from '../../lib/layerName';
import { useImageFromBlobId } from '../../hooks/useImageFromBlobId';
import { BrokenImage } from '../../components/BrokenImage';
import { PAPER_BG } from '../../components/ImageLightbox';
import { useStudioViewStore } from '../../stores/studioViewStore';
import { Plus, Eye, EyeOff, Lock, Unlock, Trash2 } from 'lucide-react';
import type { MouseEvent } from 'react';

/**
 * Small square preview of a layer's artwork for the layer lists — "which piece
 * is this" at a glance, which the name alone can't always answer. Falls back
 * to the old swatch-dot presentation (inside the same fixed footprint, so the
 * row doesn't jump when the image resolves) while the blob loads or when the
 * layer has no artwork. Paper backdrop, not bg-2: linework is dark-on-
 * transparent, invisible on the app's dark surfaces.
 *
 * Shared by the desktop strip and the mobile sheet's layer list.
 */
export function LayerThumb({
  imageBlobId,
  swatch,
  size,
}: {
  imageBlobId?: string;
  swatch: string;
  size: number;
}) {
  const { img, status, retry } = useImageFromBlobId(imageBlobId);
  if (status === 'error') {
    // Broken blob: a compact tap-to-retry (`.tap-target` grows the hit area
    // to 44px on touch) instead of pretending the layer has no image.
    return (
      <span
        className="flex shrink-0 items-center justify-center"
        style={{ width: size, height: size }}
      >
        <BrokenImage onRetry={retry} compact />
      </span>
    );
  }
  if (!img) {
    return (
      <span
        className="flex shrink-0 items-center justify-center"
        style={{ width: size, height: size }}
      >
        <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: swatch }} />
      </span>
    );
  }
  return (
    <img
      src={img.src}
      alt=""
      draggable={false}
      className="shrink-0 rounded-sm object-contain"
      style={{ width: size, height: size, background: PAPER_BG }}
    />
  );
}

/**
 * `onDelete` is the parent Studio's undoable delete (deleteWithToast) so a
 * quick canvas-strip delete shows the same in-canvas undo toast as the
 * Inspector button and the Backspace/Delete shortcut. Falls back to a plain
 * store removeLayer when not supplied (e.g. an isolated render).
 */
export function LayersStrip({
  onDelete,
}: {
  onDelete?: (id: string, name?: string) => void;
}) {
  const units = useArmStore((st) => st.arm.units);
  const layers = useDesignStore((s) => s.layers);
  const selectedId = useDesignStore((s) => s.selectedId);
  const select = useDesignStore((s) => s.select);
  const removeLayer = useDesignStore((s) => s.removeLayer);
  const toggleVis = useDesignStore((s) => s.toggleLayerVisibility);
  const toggleLock = useDesignStore((s) => s.toggleLayerLock);
  // For layerDisplayName: legacy "style · Ncm" layers borrow their prompt-
  // derived name from the library tile they were placed from.
  const tiles = useLibraryStore((s) => s.tiles);
  const deleteLayer = onDelete ?? ((id: string) => removeLayer(id));
  // View-role shared draft: no add / lock / delete / visibility affordances —
  // the strip becomes a plain readout of the owner's layers.
  const readOnly = useDraftsStore((s) => s.foreignActive?.role === 'view');

  // Zero layers: the whole strip is one dashed add-a-piece affordance —
  // there's nothing to list, so don't render the list chrome. (Read-only
  // shares get a plain note instead — nothing can be added to them.)
  if (layers.length === 0) {
    return (
      <div className="flex h-[110px] shrink-0 items-stretch border-t border-[var(--border)] bg-[var(--bg-1)] px-3 py-2">
        {readOnly ? (
          <div className="flex flex-1 items-center justify-center rounded-md border border-dashed border-[var(--border)] text-xs text-[var(--text-3)]">
            no pieces in this shared draft
          </div>
        ) : (
          <button
            onClick={() => useStudioViewStore.getState().requestAdd()}
            aria-label="add a piece"
            className="flex flex-1 items-center justify-center gap-1.5 rounded-md border border-dashed border-[var(--border-strong)] text-xs text-[var(--text-2)] hover:text-[var(--text-0)]"
          >
            <Plus size={14} strokeWidth={1.5} />
            add a piece
          </button>
        )}
      </div>
    );
  }

  // Stop the pill's click handler from firing when the user taps the
  // inner icon buttons (eye/lock) — otherwise toggling visibility would
  // also select the layer, which is annoying for power users.
  const stop = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
  };

  return (
    <div className="flex h-[110px] shrink-0 items-stretch gap-2 border-t border-[var(--border)] bg-[var(--bg-1)] px-3 py-2 overflow-x-auto">
      <div className="flex shrink-0 flex-col justify-between pr-2 no-select">
        <div className="eyebrow">layers</div>
        <div className="text-[10px] text-[var(--text-3)]">front → back of arm</div>
      </div>
      {layers.map((l) => {
        const selected = l.id === selectedId;
        const displayName = layerDisplayName(l, tiles);
        return (
          <div
            key={l.id}
            role="button"
            tabIndex={0}
            onClick={() => select(l.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                select(l.id);
              }
            }}
            aria-pressed={selected}
            className={
              // 200px, not the old 170: the thumbnail costs ~44px of row width
              // and the name needs its truncation room back.
              'group flex w-[200px] shrink-0 cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-left transition-colors ' +
              (selected
                ? 'border-[rgba(231,86,58,0.55)] bg-[var(--accent-soft)]'
                : 'border-[var(--border)] bg-[var(--bg-2)] hover:border-[var(--border-strong)]')
            }
          >
            <LayerThumb imageBlobId={l.imageBlobId} swatch={l.swatch} size={36} />
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex items-center gap-1.5">
                <span
                  title={displayName}
                  className={
                    'min-w-0 flex-1 truncate text-xs text-[var(--text-0)] ' +
                    (l.hidden ? 'opacity-50 line-through' : '')
                  }
                >
                  {displayName}
                </span>
                {!readOnly && (
                  <>
                    <button
                      type="button"
                      onClick={(e) => {
                        stop(e);
                        toggleVis(l.id);
                      }}
                      title={l.hidden ? 'show' : 'hide'}
                      aria-label={l.hidden ? 'show layer' : 'hide layer'}
                      aria-pressed={l.hidden}
                      data-testid={`layer-vis-${l.id}`}
                      className={
                        'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-2)] hover:text-[var(--text-0)] ' +
                        (l.hidden ? 'opacity-70' : '')
                      }
                    >
                      {l.hidden
                        ? <EyeOff size={12} strokeWidth={1.5} />
                        : <Eye size={12} strokeWidth={1.5} />}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        stop(e);
                        toggleLock(l.id);
                      }}
                      title={l.locked ? 'unlock' : 'lock'}
                      aria-label={l.locked ? 'unlock layer' : 'lock layer'}
                      aria-pressed={l.locked}
                      data-testid={`layer-lock-${l.id}`}
                      className={
                        'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded hover:text-[var(--text-0)] ' +
                        (l.locked ? 'text-[var(--accent)]' : 'text-[var(--text-2)]')
                      }
                    >
                      {l.locked
                        ? <Lock size={12} strokeWidth={1.5} />
                        : <Unlock size={12} strokeWidth={1.5} />}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        stop(e);
                        deleteLayer(l.id, displayName);
                      }}
                      title="delete layer"
                      aria-label="delete layer"
                      data-testid={`layer-delete-${l.id}`}
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-2)] hover:text-[var(--warning)] active:text-[var(--warning)]"
                    >
                      <Trash2 size={12} strokeWidth={1.5} />
                    </button>
                  </>
                )}
              </div>
              <div className="flex items-center justify-between gap-1 text-[10px] text-[var(--text-2)]">
                <span className="numeric">
                  {Math.round(fromCm(l.widthCm, units))}×{Math.round(fromCm(l.heightCm, units))}{unitLabel(units)}
                </span>
                <span className="numeric">{Math.round(l.opacity * 100)}%</span>
                <span className="chip h-5 px-2 text-[10px]">{l.fillMode}</span>
              </div>
            </div>
          </div>
        );
      })}
      {/* Adding goes through the pieces create panel (generate / upload) —
          an empty placeholder layer was a dead end. Hidden on read-only. */}
      {!readOnly && (
        <button
          onClick={() => useStudioViewStore.getState().requestAdd()}
          className="flex w-[80px] shrink-0 flex-col items-center justify-center gap-1 rounded-md border border-dashed border-[var(--border-strong)] text-[10px] text-[var(--text-2)] hover:text-[var(--text-0)]"
          aria-label="add a piece"
        >
          <Plus size={16} strokeWidth={1.5} />
          add a piece
        </button>
      )}
    </div>
  );
}
