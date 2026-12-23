import { useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  Heart,
  Globe,
  Wand2,
  Eraser,
  Archive,
  ArchiveRestore,
  Trash2,
  ChevronDown,
  ArrowUpRight,
  Loader2,
  Check,
} from 'lucide-react';
import { navigate } from '../lib/router';
import { useLibraryStore, type LibraryTile } from '../stores/libraryStore';
import { useDraftsStore } from '../stores/draftsStore';
import { useDesignStore } from '../stores/designStore';
import { useArmStore } from '../stores/armStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useImageFromBlobId } from '../hooks/useImageFromBlobId';
import { BrokenImage } from './BrokenImage';
import { useIsMobile } from '../hooks/useViewport';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { useBackClose } from '../hooks/useBackClose';
import { BACKDROPS, type Backdrop } from './ImageLightbox';
import { layerNameForTile } from '../lib/layerName';
import { isDefaultArm } from '../lib/arm';
import { fmt, fromCm, lengthIn } from '../lib/units';
import { armSurfaceLengthCm, nextFreeSpot } from '../lib/autoPlace';
import { useStudioViewStore } from '../stores/studioViewStore';
import { isBgRemoved, toggleTileBackground } from '../lib/tileBackground';
import { frameStudioAt } from '../lib/studioFraming';
import { tilePlacedInLayers } from '../lib/placed';
import { openRefineForTile, deleteRefineThread } from '../stores/refineUiStore';
import { useRefineStore } from '../stores/refineStore';
import { toast } from '../stores/toastStore';
import { confirm } from '../stores/confirmStore';

// The single detail surface for a library tile. Every per-piece action that
// used to be an inline icon on the grid cards (favorite, refine, share, remove
// background, collection, archive, delete) lives here now, so cards stay
// scannable and the actions get real touch targets.
//
// Root keeps data-testid="flash-lightbox" + the lightbox-bd-*/lightbox-close
// testids so flash-lightbox.spec keeps passing against this sheet.

/** Shared body of both place paths: add the layer (auto-selects) with the
 *  identical patch either entry point used. Returns the new layer id. */
function addTileLayerAt(tile: LibraryTile, spot: { angleDeg: number; y: number }): string {
  const design = useDesignStore.getState();
  return design.addLayer({
    name: layerNameForTile(
      tile,
      design.layers.map((l) => l.name),
    ),
    angleDeg: spot.angleDeg,
    y: spot.y,
    widthCm: tile.widthCm,
    heightCm: tile.heightCm,
    imageBlobId: tile.imageBlobId,
    swatch: tile.swatch,
  });
}

/** First placement on an unmeasured (default) arm: sizes on screen are for an
 *  average arm, not theirs. Nudge once per device toward real measurements. */
function calibrateNudgeOnce(): void {
  const settings = useSettingsStore.getState();
  if (isDefaultArm(useArmStore.getState().arm) && !settings.calibrateNudgeShown) {
    settings.setCalibrateNudgeShown(true);
    toast.action(
      'info',
      'placed on an average arm — set your measurements for true scale',
      'measure',
      () => navigate('measurements'),
    );
  }
}

/**
 * Place a tile on the arm: adds a studio layer named via layerNameForTile,
 * then NAVIGATES to Studio with the new piece selected and the camera facing
 * where it landed (the payoff navigates you; a toast link was
 * physically missable). The toast is confirmation only. Once per device this
 * also nudges un-measured users toward Measurements. Placement state is
 * DERIVED from the layer itself (lib/placed.ts) — no tile flag to set. Shared
 * by the grid card's "place" pill and the sheet's primary action so both
 * behave alike.
 */
export function placeTileOnArm(tile: LibraryTile): void {
  const design = useDesignStore.getState();
  // Without an explicit spot this fell through to addLayer's defaults, so
  // every piece landed at the same coordinates and buried the last one.
  const spot = nextFreeSpot({
    layers: design.layers,
    region: design.activeRegion,
    heightCm: tile.heightCm,
    arm: useArmStore.getState().arm,
  });
  addTileLayerAt(tile, spot);
  // addLayer selected the new layer; frame the camera at its spot and go.
  // (Framing is arm-only — back-surface angleDeg isn't a cylinder azimuth.)
  if (design.activeRegion === 'arm') frameStudioAt(spot.angleDeg);
  navigate('studio');
  toast.success('placed on your arm');
  calibrateNudgeOnce();
}

/**
 * Place a tile from INSIDE Studio (the in-Studio add sheet/modal). Same layer patch as placeTileOnArm, but the host is
 * already looking at the live arm, so: NO navigation, NO "placed" toast (the
 * piece appearing on the arm is the signal), the selection spring is
 * suppressed (the sheet must not rise over the payoff), the add flow closes,
 * the camera live-tweens to the spot, and the new layer gets the one-shot
 * placement pulse. A long-press `pendingSpot` (studioViewStore) wins over
 * nextFreeSpot — its y is the pressed point (piece center) in cm, converted
 * to a clamped layer-top so the piece lands under the finger.
 */
export function placeTileInStudio(tile: LibraryTile): void {
  const design = useDesignStore.getState();
  const sv = useStudioViewStore.getState();
  const arm = useArmStore.getState().arm;
  const pending = design.activeRegion === 'arm' ? sv.pendingSpot : null;
  const spot = pending
    ? {
        angleDeg: pending.angleDeg,
        y: Math.min(
          Math.max(0, armSurfaceLengthCm(arm) - tile.heightCm),
          Math.max(0, pending.y - tile.heightCm / 2),
        ),
      }
    : nextFreeSpot({
        layers: design.layers,
        region: design.activeRegion,
        heightCm: tile.heightCm,
        arm,
      });
  // addLayer auto-selects; the flag keeps StudioSheet's selection
  // subscription from springing the sheet over the arm (set-before-mutate,
  // cleared in finally — the stage-2 programmatic-select pattern).
  sv.setSuppressSelectionSpring(true);
  let layerId: string;
  try {
    layerId = addTileLayerAt(tile, spot);
  } finally {
    sv.setSuppressSelectionSpring(false);
  }
  sv.closeAdd(); // also clears pendingSpot
  if (design.activeRegion === 'arm') frameStudioAt(spot.angleDeg);
  sv.setJustPlaced(layerId);
  calibrateNudgeOnce();
}

/** Source provenance label shown in the sheet's meta line + grid cards. */
export function tileSource(tile: LibraryTile): 'saved' | 'upload' | 'generated' {
  if (tile.imageBlobId.startsWith('shared:')) return 'saved';
  if (tile.provider === 'upload') return 'upload';
  return 'generated';
}

/**
 * Detail sheet for one library piece: large preview on a switchable backdrop
 * plus every per-piece action (place, refine, favorite, share, collection,
 * archive, delete). Desktop dialog / mobile slide-up sheet.
 * @category overlays
 */
export function PieceSheet({
  tile,
  context,
  onClose,
}: {
  tile: LibraryTile;
  /** 'archive' swaps the archive row for "restore to library". */
  context: 'pieces' | 'archive';
  onClose: () => void;
}) {
  const isMobile = useIsMobile();
  // Back-gesture contract (the BottomSheet/useBackClose sentinel): this sheet
  // only mounts while open, so `open` is simply `true` — mounting pushes ONE
  // history sentinel, and an iOS edge-swipe / browser back closes the sheet
  // instead of navigating #/pieces → #/studio underneath it. Closing any other
  // way (✕, backdrop, Escape, post-place auto-close) pops the sentinel back
  // off via the hook's cleanup, so the next back navigates normally.
  useBackClose(true, onClose);
  // iOS keyboard tracking for the bottom action/meta region: it's a scrollable
  // area pinned to the bottom of a full-screen sheet, so any input focused
  // inside it (rename & friends) would sit under the keyboard. Padding the
  // region by the covered height lets the focused control scroll clear.
  const keyboardInset = useKeyboardInset();
  const { img, status: imgStatus, retry: retryImg } = useImageFromBlobId(tile.imageBlobId);
  // Derived "on the ACTIVE draft" check — the design view store mirrors the
  // active draft, so its layers are the right placement source here.
  const layers = useDesignStore((s) => s.layers);
  const placed = useMemo(() => tilePlacedInLayers(tile, layers), [tile, layers]);
  const toggleFavorite = useLibraryStore((s) => s.toggleFavorite);
  const toggleShared = useLibraryStore((s) => s.toggleShared);
  const archiveTile = useLibraryStore((s) => s.archiveTile);
  const unarchiveTile = useLibraryStore((s) => s.unarchiveTile);
  const removeTile = useLibraryStore((s) => s.removeTile);
  const assignToCollection = useLibraryStore((s) => s.assignToCollection);
  const collections = useLibraryStore((s) => s.collections);
  // Resume hint for the refine button: how many refinement rounds (non-root
  // turns) this tile's thread already holds. 0 when no thread / never sent.
  const refineRounds = useRefineStore((s) => {
    const thread = s.threads.find((t) => t.seedTileId === tile.id);
    if (!thread) return 0;
    return s.turns.filter((t) => t.threadId === thread.id && t.parentId !== null).length;
  });
  // Sizes are stored in cm; show them in whatever the user picked.
  const units = useArmStore((s) => s.arm.units);

  const [bd, setBd] = useState<Backdrop>(BACKDROPS[0]);
  // Brief "placed ✓" confirmation on the primary button before auto-closing.
  const [placedFlash, setPlacedFlash] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const assignRef = useRef<HTMLDivElement>(null);
  // Mobile slide-up: mount closed, then transition in on the next frame.
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Capture-phase so an Escape meant for the sheet never also tears down
        // whatever opened it (mirrors ImageLightbox).
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  // Desktop anchored assign menu: click-outside + Escape close.
  useEffect(() => {
    if (!assignOpen || isMobile) return;
    const onDown = (e: MouseEvent) => {
      if (assignRef.current && !assignRef.current.contains(e.target as Node)) {
        setAssignOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [assignOpen, isMobile]);

  const source = tileSource(tile);
  const canShare = source !== 'saved';
  const bgRemoved = isBgRemoved(tile);
  const collectionName = collections.find((c) => c.id === tile.collectionId)?.name;

  const title = tile.prompt?.trim() || tile.style || 'flash piece';

  // Placing writes into the ACTIVE draft's design — on a view-role shared
  // draft that write is dropped by the binding, so surface the rule instead
  // of a button that silently does nothing.
  const viewOnlyShare = useDraftsStore((s) => s.foreignActive?.role === 'view');

  const handlePrimary = () => {
    if (placed) {
      onClose();
      navigate('studio');
      return;
    }
    if (viewOnlyShare) {
      toast.info('this shared draft is view only — fork it to place pieces');
      return;
    }
    placeTileOnArm(tile);
    setPlacedFlash(true);
    window.setTimeout(onClose, 600);
  };

  const handleRefine = () => {
    // Close FIRST — the refine thread is its own full-screen modal and we
    // never stack the two.
    onClose();
    openRefineForTile({
      tileId: tile.id,
      imageBlobId: tile.imageBlobId,
      widthCm: tile.widthCm,
      heightCm: tile.heightCm,
      swatch: tile.swatch,
      prompt: tile.prompt,
      style: tile.style,
      provider: tile.provider,
    });
  };

  const handleShare = () => {
    const nowShared = toggleShared(tile.id);
    if (nowShared) toast.success('shared to discover');
    else toast.info('removed from discover');
  };

  const handleArchive = () => {
    if (context === 'archive') {
      onClose();
      unarchiveTile(tile.id);
      toast.undo('restored to library', () => archiveTile(tile.id));
      return;
    }
    onClose();
    archiveTile(tile.id);
    toast.undo('archived', () => unarchiveTile(tile.id));
  };

  const handleDelete = async () => {
    const ok = await confirm({
      title: 'Delete this piece?',
      message:
        'This permanently removes it from your library and can’t be undone. Archive it instead if you might want it back.' +
        (refineRounds > 0 ? ' Its refine conversation is removed with it.' : ''),
      confirmLabel: 'delete',
    });
    if (ok) {
      onClose();
      // The tile's refine threads go with it — otherwise they orphan (the
      // thread resumes against a deleted seed) and pin every turn's result
      // blob in sync forever (scheduleBlobGc keeps refineStore turns' blobs).
      const threads = useRefineStore.getState().threads.filter((t) => t.seedTileId === tile.id);
      for (const t of threads) deleteRefineThread(t.id);
      removeTile(tile.id);
    }
  };

  const bgToggleButton = (variant: 'secondary' | 'quiet') => (
    <button
      key="bg-toggle"
      onClick={() => void toggleTileBackground(tile)}
      aria-pressed={bgRemoved}
      className={
        variant === 'secondary'
          ? secondaryBtnClass(bgRemoved)
          : quietRowClass()
      }
    >
      <Eraser size={15} strokeWidth={1.6} />
      {bgRemoved ? 'restore background' : 'remove background'}
    </button>
  );

  const assignList = (
    <div
      role="menu"
      data-testid="assignMenu"
      className={
        isMobile
          ? 'flex flex-col overflow-y-auto p-1'
          : 'absolute bottom-full left-0 z-30 mb-1 max-h-48 w-56 overflow-y-auto rounded-md border border-[var(--border)] bg-[var(--bg-2)] py-1 text-[12px] shadow-lg'
      }
    >
      {collections.length === 0 && (
        <span className="block px-3 py-2 text-[11px] text-[var(--text-3)]">
          no collections yet
        </span>
      )}
      {collections.map((c) => (
        <button
          key={c.id}
          role="menuitem"
          onClick={() => {
            assignToCollection(tile.id, c.id);
            setAssignOpen(false);
          }}
          className={
            'flex h-11 w-full items-center justify-between rounded-md px-3 text-left hover:bg-[var(--bg-3)] hover:text-[var(--text-0)] ' +
            (tile.collectionId === c.id ? 'text-[var(--accent)]' : 'text-[var(--text-1)]')
          }
        >
          <span className="truncate">{c.name}</span>
          {tile.collectionId === c.id && <Check size={13} strokeWidth={1.8} />}
        </button>
      ))}
      {tile.collectionId && (
        <button
          role="menuitem"
          onClick={() => {
            assignToCollection(tile.id, null);
            setAssignOpen(false);
          }}
          className="flex h-11 w-full items-center rounded-md px-3 text-left text-[var(--warning)] hover:bg-[var(--bg-3)]"
        >
          remove from collection
        </button>
      )}
    </div>
  );

  const body = (
    <>
      {/* Header */}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--border)] px-3">
        {placed && <span className="chip chip-accent text-[10px]">placed</span>}
        <p
          className="min-w-0 flex-1 truncate text-sm text-[var(--text-1)]"
          title={title}
        >
          {title}
        </p>
        <button
          onClick={onClose}
          aria-label="close preview"
          data-testid="lightbox-close"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--text-2)] transition-colors hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]"
        >
          <X size={18} strokeWidth={1.7} />
        </button>
      </div>

      {/* Preview on a switchable backdrop */}
      <div
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden"
        style={{ background: bd.css }}
      >
        {img ? (
          <img
            src={img.src}
            alt={title}
            className="h-full w-full object-contain"
            draggable={false}
          />
        ) : imgStatus === 'error' ? (
          <BrokenImage onRetry={retryImg} />
        ) : (
          <Loader2 size={20} strokeWidth={1.5} className="animate-spin text-neutral-400" />
        )}
        {/* Floating backdrop swatches: 32px circles inside 44px pressables. */}
        <div
          className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center rounded-full bg-black/35 px-1 backdrop-blur-sm"
          role="group"
          aria-label="preview backdrop"
        >
          {BACKDROPS.map((b) => (
            <button
              key={b.id}
              onClick={() => setBd(b)}
              aria-label={`${b.label} backdrop`}
              aria-pressed={bd.id === b.id}
              title={b.label}
              data-testid={`lightbox-bd-${b.id}`}
              className="flex h-11 w-11 items-center justify-center"
            >
              <span
                className={
                  'block h-8 w-8 rounded-full border transition-transform ' +
                  (bd.id === b.id
                    ? 'scale-110 border-[var(--accent)]'
                    : 'border-[var(--border)]')
                }
                style={{ background: b.css }}
              />
            </button>
          ))}
        </div>
      </div>

      {/* Meta + actions */}
      <div
        className="flex max-h-[55%] shrink-0 flex-col gap-2 overflow-y-auto border-t border-[var(--border)] p-4"
        style={
          isMobile
            ? {
                // keyboardInset keeps a focused input in this region reachable
                // above the iOS keyboard (which overlays, never resizes, the
                // layout viewport this fixed sheet is anchored to).
                paddingBottom: `calc(1rem + env(safe-area-inset-bottom) + ${keyboardInset}px)`,
              }
            : undefined
        }
      >
        <p className="text-[11px] text-[var(--text-2)]">
          <span className="numeric">
            {fmt(fromCm(tile.widthCm, units))} × {lengthIn(tile.heightCm, units)}
          </span>
          {tile.style && <> · {tile.style.toLowerCase()}</>}
          {' · '}
          {source}
          {tile.shared && <> · shared to discover</>}
        </p>

        {/* Primary */}
        <button
          onClick={handlePrimary}
          className={
            'flex h-12 w-full items-center justify-center gap-1.5 rounded-md text-[13px] font-medium transition-colors ' +
            (placed && !placedFlash
              ? 'border border-[var(--border-strong)] text-[var(--text-0)] hover:bg-[var(--bg-3)]'
              : 'bg-[var(--accent)] text-white hover:brightness-105')
          }
        >
          {placedFlash ? (
            <>placed ✓</>
          ) : placed ? (
            <>view in studio →</>
          ) : (
            <>
              place on your arm
              <ArrowUpRight size={15} strokeWidth={1.7} />
            </>
          )}
        </button>

        {/* Secondary */}
        <div className="grid grid-cols-3 gap-2">
          <button onClick={handleRefine} className={secondaryBtnClass(false)}>
            <Wand2 size={15} strokeWidth={1.6} />
            {/* "refine · N" = there's a conversation to resume (N rounds). */}
            {refineRounds > 0 ? `refine · ${refineRounds}` : 'refine'}
          </button>
          <button
            onClick={() => toggleFavorite(tile.id)}
            aria-label="toggle favorite"
            aria-pressed={tile.favorited}
            className={secondaryBtnClass(tile.favorited)}
          >
            <Heart
              size={15}
              strokeWidth={1.6}
              fill={tile.favorited ? 'currentColor' : 'none'}
            />
            {tile.favorited ? 'favorited' : 'favorite'}
          </button>
          {canShare ? (
            <button
              onClick={handleShare}
              aria-pressed={!!tile.shared}
              className={secondaryBtnClass(!!tile.shared)}
            >
              <Globe size={15} strokeWidth={1.6} />
              {tile.shared ? 'shared' : 'share'}
            </button>
          ) : (
            // Saved-from-discover pieces can't be re-published; the slot goes
            // to remove-background so the grid stays a tidy 3-up.
            bgToggleButton('secondary')
          )}
        </div>

        {/* Quiet rows */}
        <div className="flex flex-col">
          {canShare && bgToggleButton('quiet')}
          <div className="relative" ref={assignRef}>
            <button
              data-testid="assignToggle"
              aria-label="add to collection"
              aria-haspopup="menu"
              aria-expanded={assignOpen}
              onClick={() => setAssignOpen((v) => !v)}
              className={quietRowClass()}
            >
              <ChevronDown size={15} strokeWidth={1.6} />
              collection
              {collectionName && (
                <span className="ml-auto truncate text-[11px] text-[var(--accent)]">
                  {collectionName}
                </span>
              )}
            </button>
            {assignOpen && !isMobile && assignList}
          </div>
          <button onClick={handleArchive} className={quietRowClass()}>
            {context === 'archive' ? (
              <>
                <ArchiveRestore size={15} strokeWidth={1.6} />
                restore to library
              </>
            ) : (
              <>
                <Archive size={15} strokeWidth={1.6} />
                archive
              </>
            )}
          </button>
          <button
            onClick={() => void handleDelete()}
            className={quietRowClass() + ' text-[var(--warning)] hover:text-[var(--warning)]'}
          >
            <Trash2 size={15} strokeWidth={1.6} />
            delete
          </button>
        </div>
      </div>

      {/* Mobile assign picker: a small sheet over this sheet (not a stacked
          modal — same dialog, just an anchored-panel substitute for touch). */}
      {assignOpen && isMobile && (
        <>
          <div
            className="fixed inset-0 z-[125] bg-black/40"
            onPointerDown={() => setAssignOpen(false)}
          />
          <div className="fixed inset-x-0 bottom-0 z-[130] flex max-h-[60vh] flex-col rounded-t-xl border-t border-[var(--border)] bg-[var(--bg-1)] p-2 shadow-[0_-20px_40px_rgba(0,0,0,0.6)]"
            style={{ paddingBottom: 'calc(0.5rem + env(safe-area-inset-bottom))' }}
          >
            <div className="mx-auto mb-2 h-1 w-9 shrink-0 rounded-full bg-[var(--border-strong)]" />
            {assignList}
          </div>
        </>
      )}
    </>
  );

  if (isMobile) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label="piece details"
        data-testid="flash-lightbox"
        className={
          'fixed inset-0 z-[120] flex flex-col bg-[var(--bg-1)] transition-transform duration-[180ms] ease-out ' +
          (entered ? 'translate-y-0' : 'translate-y-full')
        }
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        {body}
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="piece details"
      data-testid="flash-lightbox"
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/70 p-4"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-full max-h-[90vh] w-full max-w-[560px] flex-col overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--bg-1)] shadow-xl">
        {body}
      </div>
    </div>
  );
}

// Class helpers (not components — keeps JSX above terse without prop plumbing).
function secondaryBtnClass(active: boolean): string {
  return (
    'flex h-11 items-center justify-center gap-1.5 rounded-md border text-[12px] transition-colors ' +
    (active
      ? 'border-[var(--accent)]/50 bg-[var(--accent-soft)] text-[var(--accent)]'
      : 'border-[var(--border)] bg-[var(--bg-2)] text-[var(--text-1)] hover:border-[var(--border-strong)] hover:text-[var(--text-0)]')
  );
}

function quietRowClass(): string {
  return 'flex h-11 w-full items-center gap-2 rounded-md px-3 text-left text-[12px] text-[var(--text-1)] transition-colors hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]';
}
