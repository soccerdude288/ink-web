// The shared body of the in-Studio ADD flow.
// Two thin hosts render it: StudioAddSheet (mobile BottomSheet) and
// AddDesktopModal (centered dialog). Two panes, both kept mounted with
// display toggling (the shipped CreatePanel/BottomSheet pattern):
//
//   your pieces — the library as a 3-up tap-to-place grid. Tapping a tile
//     calls placeTileInStudio: the piece lands on the LIVE arm behind this
//     surface (long-press pendingSpot wins over nextFreeSpot), the camera
//     tweens to it, the host closes. Zero navigations, zero WebGL remounts.
//   create new — the Pieces CreatePanel re-hosted (`hosted` prop): chat +
//     form lanes, background flash runs, everything unchanged.
//
// A long-press "place here" arrival shows the pending-spot chip in the
// header; clearing it falls back to nextFreeSpot placement.

import { useMemo } from 'react';
import { Loader2, Plus, X } from 'lucide-react';
import { CreatePanel } from '../Pieces/CreatePanel';
import { placeTileInStudio } from '../../components/PieceSheet';
import { useImageFromBlobId } from '../../hooks/useImageFromBlobId';
import { useLibraryStore, type LibraryTile } from '../../stores/libraryStore';
import { useGenJobsStore } from '../../stores/genJobsStore';
import { useStudioViewStore } from '../../stores/studioViewStore';
import { usePlacedTileIds } from '../../lib/placed';
import { frameStudioAt } from '../../lib/studioFraming';
import { PAPER_BG } from '../../components/ImageLightbox';

export function AddPanelContent() {
  const open = useStudioViewStore((s) => s.addOpen);
  const tab = useStudioViewStore((s) => s.addTab);
  const pendingSpot = useStudioViewStore((s) => s.pendingSpot);
  const closeAdd = useStudioViewStore((s) => s.closeAdd);

  // Stage 4: the sleeve conversation's one Studio home is the plan tab's chat
  // subview — the hosted CreatePanel never opens in sleeve mode any more (its
  // sleeve-mode pill is hidden when `hosted`), so no CreateRequest is sent.

  const setTab = (t: 'pieces' | 'create') =>
    // Direct patch, NOT requestAdd — switching panes must never clear an
    // armed pendingSpot or bump the create-request seq.
    useStudioViewStore.setState({ addTab: t });

  // Chat-lane placement (AssistantConversation `onPlaced`): the host is the
  // live arm, so frame it and get out of the way — no navigation, no toast.
  const onChatPlaced = (angleDeg: number | null) => {
    if (angleDeg != null) frameStudioAt(angleDeg);
    useStudioViewStore.getState().closeAdd();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Header: eyebrow / place-here chip + pane pills + close. */}
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--border)] px-3">
        {pendingSpot ? (
          <span
            className="chip chip-accent min-w-0 shrink"
            data-testid="add-place-here-chip"
          >
            <span className="truncate">placing at your chosen spot</span>
            <button
              type="button"
              aria-label="clear chosen spot"
              data-testid="add-place-here-clear"
              onClick={() => useStudioViewStore.setState({ pendingSpot: null })}
              className="-mr-1 flex h-5 w-5 items-center justify-center"
            >
              <X size={11} strokeWidth={1.8} />
            </button>
          </span>
        ) : (
          <span className="eyebrow shrink-0">add a piece</span>
        )}
        <div className="pill-group pill-group-sm" role="tablist" aria-label="add from">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'pieces'}
            data-testid="add-tab-pieces"
            onClick={() => setTab('pieces')}
          >
            your pieces
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'create'}
            data-testid="add-tab-create"
            onClick={() => setTab('create')}
          >
            create new
          </button>
        </div>
        <div className="flex-1" />
        <button
          type="button"
          onClick={closeAdd}
          aria-label="close add"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--text-2)] transition-colors hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]"
        >
          <X size={16} strokeWidth={1.6} />
        </button>
      </div>

      {/* Panes — kept mounted; display toggles (form drafts + the chat thread
          survive pane flips, exactly like the Pieces host). */}
      <div className={(tab === 'pieces' ? 'flex ' : 'hidden ') + 'min-h-0 flex-1 flex-col'}>
        <PiecesGrid />
      </div>
      <div className={(tab === 'create' ? 'flex ' : 'hidden ') + 'min-h-0 flex-1 flex-col'}>
        {pendingSpot && (
          <p className="shrink-0 px-4 pt-2 text-[10px] leading-relaxed text-[var(--text-3)]">
            your chosen spot applies to "your pieces" taps — fresh generations land in the
            grid first.
          </p>
        )}
        <CreatePanel hosted open={open} onClose={closeAdd} request={null} onPlaced={onChatPlaced} />
      </div>
    </div>
  );
}

// ── "your pieces" grid ──────────────────────────────────────────────────────

function PiecesGrid() {
  const tiles = useLibraryStore((s) => s.tiles);
  const placedIds = usePlacedTileIds();
  // Live flash run → skeletons for the still-cooking variants; fresh tiles
  // arrive at the top via the existing library sync (addTile prepends).
  const flashJob = useGenJobsStore((s) =>
    s.jobs.find((j) => j.kind === 'flash' && j.status === 'running'),
  );
  const skeletons = flashJob ? Math.max(0, flashJob.total - flashJob.done) : 0;

  // Unplaced-on-this-draft first (most likely intent), then placed (muted
  // chip, still tappable — duplicates are legal). Store order (newest first)
  // is kept within each group.
  const ordered = useMemo(() => {
    const visible = tiles.filter((t) => !t.archived);
    return [
      ...visible.filter((t) => !placedIds.has(t.id)),
      ...visible.filter((t) => placedIds.has(t.id)),
    ];
  }, [tiles, placedIds]);

  if (ordered.length === 0 && skeletons === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <p className="text-xs leading-relaxed text-[var(--text-2)]">
          nothing in your library yet — generate flash or upload art, then place it here.
        </p>
        <button
          type="button"
          className="btn"
          onClick={() => useStudioViewStore.setState({ addTab: 'create' })}
        >
          <Plus size={13} strokeWidth={1.6} />
          create new
        </button>
      </div>
    );
  }

  return (
    <div
      className="grid min-h-0 flex-1 auto-rows-min grid-cols-3 gap-2 overflow-y-auto overscroll-contain p-3"
      data-testid="add-piece-grid"
    >
      {/* Cell 0: the create-new shortcut. */}
      <button
        type="button"
        onClick={() => useStudioViewStore.setState({ addTab: 'create' })}
        className="flex aspect-[3/4] min-h-[96px] flex-col items-center justify-center gap-1 rounded-md border border-dashed border-[var(--border-strong)] text-[11px] text-[var(--text-2)] hover:text-[var(--text-0)]"
      >
        <Plus size={16} strokeWidth={1.5} />
        create new
      </button>
      {Array.from({ length: skeletons }).map((_, i) => (
        <div
          key={`sk-${i}`}
          className="flex aspect-[3/4] min-h-[96px] items-center justify-center rounded-md border border-[var(--border)]"
          style={{ background: PAPER_BG }}
        >
          <Loader2 size={16} strokeWidth={1.5} className="animate-spin text-neutral-400" />
        </div>
      ))}
      {ordered.map((tile) => (
        <AddTile key={tile.id} tile={tile} placed={placedIds.has(tile.id)} />
      ))}
    </div>
  );
}

function AddTile({ tile, placed }: { tile: LibraryTile; placed: boolean }) {
  const { img, status } = useImageFromBlobId(tile.imageBlobId);
  const title = tile.prompt?.trim() || tile.style || 'flash piece';
  return (
    <button
      type="button"
      data-testid={`add-piece-tile-${tile.id}`}
      onClick={() => placeTileInStudio(tile)}
      title={placed ? `${title} — already on this draft (places a copy)` : title}
      className="relative flex aspect-[3/4] min-h-[96px] items-center justify-center overflow-hidden rounded-md border border-[var(--border)] transition-colors hover:border-[var(--border-strong)]"
      style={{ background: PAPER_BG }}
    >
      {img ? (
        <img
          src={img.src}
          alt={title}
          className="h-full w-full object-contain"
          draggable={false}
        />
      ) : status === 'error' ? (
        <span className="h-8 w-8 rounded-full" style={{ background: tile.swatch }} />
      ) : (
        <Loader2 size={14} strokeWidth={1.5} className="animate-spin text-neutral-400" />
      )}
      {placed && (
        <span className="absolute left-1 top-1 chip bg-[var(--bg-1)]/80 text-[9px] text-[var(--text-2)]">
          placed
        </span>
      )}
    </button>
  );
}
