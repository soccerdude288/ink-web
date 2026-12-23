// Vertical layer list for the studio's mobile bottom sheet — easier to scan
// on a phone than the desktop horizontal strip. Extracted verbatim from the
// old StudioMobileSheet when the two stacked mobile accordions were replaced
// by the ONE StudioSheet; every
// mobile-layer-vis/-lock/-delete-{id} testid is unchanged.

import { Eye, EyeOff, Lock, Trash2, Unlock } from 'lucide-react';
import { LayerThumb } from './LayersStrip';
import { useDesignStore } from '../../stores/designStore';
import { useArmStore } from '../../stores/armStore';
import { fromCm, unitLabel } from '../../lib/units';
import { useLibraryStore } from '../../stores/libraryStore';
import { useDraftsStore } from '../../stores/draftsStore';
import { layerDisplayName } from '../../lib/layerName';
import { useStudioViewStore } from '../../stores/studioViewStore';

export function MobileLayersList({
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
  // View-role shared draft: rows lose eye/lock/delete; the add button
  // disappears.
  const readOnly = useDraftsStore((s) => s.foreignActive?.role === 'view');
  return (
    <div className="flex h-full flex-col gap-1.5 overflow-y-auto p-3">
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
              'flex cursor-pointer items-center justify-between gap-2 rounded-md border px-3 py-2 text-left transition-colors ' +
              (selected
                ? 'border-[rgba(231,86,58,0.55)] bg-[var(--accent-soft)]'
                : 'border-[var(--border)] bg-[var(--bg-2)]')
            }
          >
            <div className="flex min-w-0 items-center gap-2">
              <LayerThumb imageBlobId={l.imageBlobId} swatch={l.swatch} size={32} />
              <div className="flex min-w-0 flex-col">
                <span
                  className={
                    'truncate text-sm text-[var(--text-0)] ' +
                    (l.hidden ? 'opacity-50 line-through' : '')
                  }
                >
                  {displayName}
                </span>
                <span className="flex items-center gap-1.5 text-[10px] text-[var(--text-2)]">
                  <span className="numeric">
                    {Math.round(fromCm(l.widthCm, units))}×{Math.round(fromCm(l.heightCm, units))}{unitLabel(units)}
                  </span>
                  <span className="numeric">{Math.round(l.opacity * 100)}%</span>
                  <span>{l.fillMode}</span>
                </span>
              </div>
            </div>
            {/* Per-row controls at phone-friendly hit sizes (44px via
                .tap-target on coarse pointers — the shared touch-size
                mechanism). Eye + lock existed only on the desktop strip
                before (locked layers were un-fixable from a
                phone on a synced app). */}
            {!readOnly && (
              <div className="flex shrink-0 items-center gap-2.5">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleVis(l.id);
                  }}
                  title={l.hidden ? 'show' : 'hide'}
                  aria-label={l.hidden ? 'show layer' : 'hide layer'}
                  aria-pressed={l.hidden}
                  data-testid={`mobile-layer-vis-${l.id}`}
                  className={
                    'tap-target inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-[var(--text-2)] hover:text-[var(--text-0)] ' +
                    (l.hidden ? 'opacity-70' : '')
                  }
                >
                  {l.hidden
                    ? <EyeOff size={14} strokeWidth={1.5} />
                    : <Eye size={14} strokeWidth={1.5} />}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleLock(l.id);
                  }}
                  title={l.locked ? 'unlock' : 'lock'}
                  aria-label={l.locked ? 'unlock layer' : 'lock layer'}
                  aria-pressed={l.locked}
                  data-testid={`mobile-layer-lock-${l.id}`}
                  className={
                    'tap-target inline-flex h-7 w-7 shrink-0 items-center justify-center rounded hover:text-[var(--text-0)] ' +
                    (l.locked ? 'text-[var(--accent)]' : 'text-[var(--text-2)]')
                  }
                >
                  {l.locked
                    ? <Lock size={14} strokeWidth={1.5} />
                    : <Unlock size={14} strokeWidth={1.5} />}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    deleteLayer(l.id, displayName);
                  }}
                  title="delete layer"
                  aria-label="delete layer"
                  data-testid={`mobile-layer-delete-${l.id}`}
                  className="tap-target inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-[var(--text-2)] hover:text-[var(--warning)] active:text-[var(--warning)]"
                >
                  <Trash2 size={14} strokeWidth={1.5} />
                </button>
              </div>
            )}
          </div>
        );
      })}
      {/* Adding goes through the in-Studio add sheet (stage 3) — a bare empty
          layer isn't a useful thing to make on a phone. Hidden on read-only. */}
      {!readOnly && (
        <button
          onClick={() => useStudioViewStore.getState().requestAdd({ tab: 'pieces' })}
          className="btn justify-center border-dashed"
        >
          + add a piece
        </button>
      )}
      {readOnly && layers.length === 0 && (
        <div className="rounded-md border border-dashed border-[var(--border)] p-4 text-center text-xs text-[var(--text-3)]">
          no pieces in this shared draft
        </div>
      )}
    </div>
  );
}
