import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  Send,
  Loader2,
  ArrowUpRight,
  RotateCcw,
  BookmarkPlus,
  Check,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  AlertCircle,
  Sparkles,
  Maximize2,
  MoreHorizontal,
  Trash2,
} from 'lucide-react';
import {
  useRefineStore,
  activePath,
  siblingTurns,
  type RefineTurn,
} from '../stores/refineStore';
import { useDesignStore } from '../stores/designStore';
import { useArmStore } from '../stores/armStore';
import { nextFreeSpot } from '../lib/autoPlace';
import { useLibraryStore } from '../stores/libraryStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useImageFromBlobId } from '../hooks/useImageFromBlobId';
import { BrokenImage } from './BrokenImage';
import { useIsMobile, useIsCoarsePointer } from '../hooks/useViewport';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { useBackClose } from '../hooks/useBackClose';
import { PAPER_BG, ImageLightbox } from './ImageLightbox';
import { BottomSheet } from './BottomSheet';
import { startRefineRun } from '../lib/ai/refineRun';
import { genJobs } from '../stores/genJobsStore';
import { confirm } from '../stores/confirmStore';
import { layerNameForTile } from '../lib/layerName';
import { navigate } from '../lib/router';
import { toast } from '../stores/toastStore';
import { useRefineUiStore, deleteRefineThread } from '../stores/refineUiStore';
import { frameStudioAt } from '../lib/studioFraming';

/**
 * Full-screen conversational refine thread. Shows the seed image plus every
 * refinement as a chat-style history; the composer at the bottom sends the next
 * instruction, which is generated FROM the currently-active turn's image. Earlier
 * turns can be made active again to branch the conversation in a new direction.
 *
 * The send loop is NON-blocking: a send registers a background job (kind
 * 'refine' in genJobsStore — RunChip + cancel come for free) driven by
 * lib/ai/refineRun.ts, and all per-thread run state (composer draft, pending
 * instruction, last failure) lives in refineUiStore. Closing the modal mid-run
 * neither aborts the run nor loses the draft; reopening shows current progress.
 */
export function RefineThreadModal({
  threadId,
  onClose,
}: {
  threadId: string;
  onClose: () => void;
}) {
  const thread = useRefineStore((s) => s.threads.find((t) => t.id === threadId));
  const allTurns = useRefineStore((s) => s.turns);
  const setActiveTurn = useRefineStore((s) => s.setActiveTurn);

  const turns = useMemo(
    () => allTurns.filter((t) => t.threadId === threadId),
    [allTurns, threadId],
  );
  const byId = useMemo(() => new Map(turns.map((t) => [t.id, t])), [turns]);
  const path = useMemo(
    () => (thread ? activePath(turns, thread) : []),
    [turns, thread],
  );

  const isMobile = useIsMobile();
  const coarsePointer = useIsCoarsePointer();
  // iOS keyboard tracking: the keyboard overlays the layout viewport without
  // resizing it, so the bottom-anchored composer bar would sit underneath it.
  // Translate the bar up by the covered height (0 with the keyboard closed).
  const keyboardInset = useKeyboardInset();
  // Store-backed composer draft: what's typed mid-run must survive the modal
  // closing (component state used to eat it).
  const instruction = useRefineUiStore((s) => s.drafts[threadId] ?? '');
  const setDraft = useRefineUiStore((s) => s.setDraft);
  const inflight = useRefineUiStore((s) => s.inflight[threadId]);
  const error = useRefineUiStore((s) => s.errors[threadId]);
  const setError = useRefineUiStore((s) => s.setError);
  const [menuOpen, setMenuOpen] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  // Back-gesture contract: the modal is a real screen now — back closes it, a
  // second back navigates (instead of the router changing routes underneath a
  // still-open overlay). Always "open" while mounted; the host unmounts us.
  useBackClose(true, onClose);

  // Close on Escape (from anywhere in the modal, including the textarea) —
  // except while a stacked overlay (the ⋯ action sheet) is open: it has its
  // own Escape handling, and one keypress must not tear down both.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !menuOpen) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, menuOpen]);

  // Keep the latest turn / pending bubble in view.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [path.length, inflight]);

  // Focus the composer when the thread opens — but NOT on mobile, where it pops
  // the keyboard instantly and (because iOS zooms into any <16px control) leaves
  // the sheet zoomed with the header scrolled off. Mirrors AssistantModal.
  useEffect(() => {
    if (!isMobile) composerRef.current?.focus();
  }, [threadId, isMobile]);

  // Auto-grow the composer with its content. height:auto first so it can
  // shrink back (e.g. after send clears the input); the max-h-32 class caps
  // growth at ~5 lines, past which the textarea scrolls internally.
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [instruction]);

  if (!thread) {
    // Thread vanished (e.g. removed on another device). Bail out cleanly.
    return null;
  }

  const handleSend = () => {
    // This thread already has a run in flight — the composer stays open for
    // drafting the NEXT instruction, but a send must wait its turn.
    if (inflight) return;
    const active = byId.get(thread.activeTurnId);
    if (!active) return;
    const text = instruction.trim();
    if (!text) return;
    // Only clear the draft if the run actually started (the cross-thread
    // one-at-a-time gate may refuse with a toast).
    const jobId = startRefineRun({ threadId, source: active, instruction: text });
    if (jobId) setDraft(threadId, '');
  };

  const handleRegenerate = (turn: RefineTurn) => {
    const parent = turn.parentId ? byId.get(turn.parentId) : undefined;
    if (!parent || inflight) return;
    startRefineRun({ threadId, source: parent, instruction: turn.instruction });
  };

  const handleDeleteThread = async () => {
    setMenuOpen(false);
    const ok = await confirm({
      title: 'Delete this conversation?',
      message:
        'Every refinement in this thread is removed and its images are cleaned up. Anything you saved to your library stays.',
      confirmLabel: 'delete',
    });
    if (!ok) return;
    onClose();
    deleteRefineThread(threadId);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-black/70 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={`refine ${thread.title}`}
      data-testid="refine-modal"
    >
      <div
        className="mx-auto flex h-[100dvh] w-full max-w-[640px] flex-col border-x border-[var(--border)] bg-[var(--bg-1)] shadow-[0_0_60px_rgba(0,0,0,0.5)]"
        style={{
          paddingTop: 'env(safe-area-inset-top)',
          paddingBottom: 'env(safe-area-inset-bottom)',
        }}
      >
        {/* Header */}
        <div className="flex h-12 shrink-0 items-center gap-1 border-b border-[var(--border)] pl-4 pr-1">
          <Sparkles size={14} strokeWidth={1.6} className="text-[var(--accent)]" />
          <div className="min-w-0 flex-1 pl-1">
            <span className="eyebrow">refine</span>
            <p className="truncate text-sm text-[var(--text-1)]" title={thread.title}>
              {thread.title}
            </p>
          </div>
          <button
            onClick={() => setMenuOpen(true)}
            aria-label="conversation options"
            aria-haspopup="menu"
            data-testid="refine-menu"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--text-2)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)] active:bg-[var(--bg-3)] active:text-[var(--text-0)]"
          >
            <MoreHorizontal size={16} strokeWidth={1.6} />
          </button>
          <button
            onClick={onClose}
            aria-label="close refine"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--text-2)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)] active:bg-[var(--bg-3)] active:text-[var(--text-0)]"
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        {/* Conversation */}
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {/* justify-end keeps a short thread sitting just above the composer
              instead of stranded at the top above a big empty gap. */}
          <div className="flex min-h-full flex-col justify-end gap-4">
            {path.map((turn, i) => (
              <TurnBlock
                key={turn.id}
                turn={turn}
                threadTitle={thread.title}
                seedTileId={thread.seedTileId}
                isRoot={i === 0}
                isActive={turn.id === thread.activeTurnId}
                siblings={siblingTurns(turns, turn)}
                onSwitchSibling={(id) => setActiveTurn(threadId, id)}
                onContinueHere={() => setActiveTurn(threadId, turn.id)}
                onRegenerate={() => handleRegenerate(turn)}
                busy={!!inflight}
              />
            ))}

            {inflight && (
              <div className="flex flex-col gap-2">
                <InstructionBubble text={inflight.instruction} />
                {/* Pending card: skeleton at result size + a ≥44px cancel that
                    goes through the background job (RunChip cancel is the
                    same path). */}
                <div className="flex w-full max-w-[420px] flex-col gap-2 self-start rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-2">
                  <div
                    className="flex aspect-square w-full animate-pulse items-center justify-center rounded-md"
                    style={{ background: PAPER_BG }}
                  >
                    <Loader2 size={18} strokeWidth={1.6} className="animate-spin text-neutral-400" />
                  </div>
                  <button
                    type="button"
                    data-testid="refine-cancel"
                    onClick={() => genJobs.cancel(inflight.jobId)}
                    className="flex h-11 items-center gap-1.5 self-start rounded-md border border-[var(--border)] px-4 text-[12px] text-[var(--text-1)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)] active:bg-[var(--bg-3)]"
                  >
                    <X size={14} strokeWidth={1.6} />
                    stop
                  </button>
                </div>
              </div>
            )}

            {error && !inflight && (
              <div className="flex items-start gap-2 self-start rounded-md border border-[var(--warning)]/40 bg-[var(--bg-2)] px-3 py-2 text-[12px] text-[var(--warning)]">
                <AlertCircle size={13} strokeWidth={1.6} className="mt-0.5 shrink-0" />
                <span className="max-w-[48ch] break-words">
                  {error}
                  <span className="mt-0.5 block text-[11px] text-[var(--text-2)]">
                    your instruction is back in the box below — send to retry
                  </span>
                </span>
                <button
                  type="button"
                  aria-label="dismiss error"
                  onClick={() => setError(threadId, null)}
                  className="tap-target -mr-1 -mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded text-[var(--text-2)] hover:text-[var(--text-0)]"
                >
                  <X size={13} strokeWidth={1.6} />
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Composer — bg matters: when the bar is translated above the iOS
            keyboard it overlaps the conversation, and must not show it through. */}
        <div
          className="shrink-0 border-t border-[var(--border)] bg-[var(--bg-1)] p-3"
          style={
            keyboardInset > 0 ? { transform: `translateY(-${keyboardInset}px)` } : undefined
          }
        >
          <div className="flex items-end gap-2">
            <textarea
              ref={composerRef}
              value={instruction}
              onChange={(e) => setDraft(threadId, e.target.value)}
              onKeyDown={(e) => {
                // On touch devices Enter types a newline (sending is the
                // button's job); on fine pointers Enter sends, Shift+Enter
                // inserts a newline.
                if (e.key === 'Enter' && !e.shiftKey && !coarsePointer) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              onFocus={(e) => {
                // Belt-and-braces with the translateY above: if the composer is
                // inside any scrollable ancestor, make sure focusing it doesn't
                // leave it half-clipped once the keyboard settles.
                const el = e.currentTarget;
                window.setTimeout(() => el.scrollIntoView({ block: 'nearest' }), 250);
              }}
              rows={1}
              spellCheck={false}
              placeholder={
                inflight
                  ? 'draft your next change while this one generates…'
                  : 'describe a change — e.g. “make the leaves bolder”'
              }
              data-testid="refine-composer"
              className="input input-chat min-h-[40px] max-h-32 flex-1 resize-none"
            />
            <button
              onClick={handleSend}
              disabled={!!inflight || instruction.trim() === ''}
              aria-label="send refinement"
              data-testid="refine-send"
              className="btn btn-primary h-10 shrink-0 justify-center px-3"
            >
              {inflight ? (
                <Loader2 size={15} strokeWidth={1.6} className="animate-spin" />
              ) : (
                <Send size={15} strokeWidth={1.6} />
              )}
            </button>
          </div>
          <p className="mt-1.5 px-1 text-[10px] leading-relaxed text-[var(--text-3)]">
            each refinement edits the active image
            {!coarsePointer && ' · ⏎ to send, ⇧⏎ for a new line'}
          </p>
        </div>
      </div>

      {/* ⋯ overflow — the thread's lifecycle actions. */}
      <BottomSheet open={menuOpen} onClose={() => setMenuOpen(false)} label="conversation options">
        <div className="flex flex-col p-2 pb-3">
          <button
            type="button"
            data-testid="refine-delete-thread"
            onClick={() => void handleDeleteThread()}
            className="flex h-12 items-center gap-2.5 rounded-md px-3 text-left text-[13px] text-[var(--warning)] hover:bg-[var(--bg-3)] active:bg-[var(--bg-3)]"
          >
            <Trash2 size={15} strokeWidth={1.6} />
            delete conversation
          </button>
        </div>
      </BottomSheet>
    </div>
  );
}

/** One step in the conversation: (instruction bubble +) result image + actions. */
function TurnBlock({
  turn,
  threadTitle,
  seedTileId,
  isRoot,
  isActive,
  siblings,
  onSwitchSibling,
  onContinueHere,
  onRegenerate,
  busy,
}: {
  turn: RefineTurn;
  threadTitle: string;
  seedTileId: string;
  isRoot: boolean;
  isActive: boolean;
  siblings: RefineTurn[];
  onSwitchSibling: (turnId: string) => void;
  onContinueHere: () => void;
  onRegenerate: () => void;
  busy: boolean;
}) {
  const { img, status, retry } = useImageFromBlobId(turn.imageBlobId);
  const addLayer = useDesignStore((s) => s.addLayer);
  const addTile = useLibraryStore((s) => s.addTile);
  const inLibrary = useLibraryStore((s) =>
    s.tiles.some((t) => t.imageBlobId === turn.imageBlobId),
  );
  const displayName = useSettingsStore((s) => s.displayName);
  const [zoomed, setZoomed] = useState(false);

  const siblingIndex = siblings.findIndex((s) => s.id === turn.id);
  const hasSiblings = siblings.length > 1;

  const place = () => {
    // Same naming + confirmation the pieces grid uses, so a layer reads the
    // same no matter where it was placed from. The root turn has no
    // instruction ('') → layerNameForTile falls back to the style.
    const design = useDesignStore.getState();
    const existing = design.layers.map((l) => l.name);
    // Land in the first free slot rather than on top of the last piece.
    const spot = nextFreeSpot({
      layers: design.layers,
      region: design.activeRegion,
      heightCm: turn.heightCm,
      arm: useArmStore.getState().arm,
    });
    addLayer({
      name: layerNameForTile({ prompt: turn.instruction, style: turn.style }, existing),
      angleDeg: spot.angleDeg,
      y: spot.y,
      widthCm: turn.widthCm,
      heightCm: turn.heightCm,
      imageBlobId: turn.imageBlobId,
      swatch: turn.swatch,
    });
    // No tile flag to set: if this exact image is (or later gets) saved to the
    // library, the grid's "placed" chip DERIVES from the layer added above
    // (lib/placed.ts joins layers → tiles by blob id / flash id).
    // The jump must close this app-root modal BEFORE navigating — it outlives
    // route changes, so navigating under it visibly did nothing
    // — and frames the Studio camera at the spot the piece landed.
    toast.action('success', 'placed on your arm', 'view in studio', () => {
      useRefineUiStore.getState().close();
      frameStudioAt(spot.angleDeg);
      navigate('studio');
    });
  };

  const save = () => {
    if (inLibrary) return;
    addTile({
      id: turn.id,
      imageBlobId: turn.imageBlobId,
      widthCm: turn.widthCm,
      heightCm: turn.heightCm,
      swatch: turn.swatch,
      prompt: turn.instruction || threadTitle,
      style: turn.style,
      provider: turn.provider,
      parentId: seedTileId,
      threadId: turn.threadId,
      authorName: displayName.trim() || undefined,
      favorited: false,
      createdAt: turn.createdAt,
    });
    toast.success('saved to library');
  };

  const alt = isRoot ? 'original piece' : `refined: ${turn.instruction}`;

  return (
    <div className="flex flex-col gap-2">
      {!isRoot && <InstructionBubble text={turn.instruction} />}

      <div
        className={
          'flex w-full max-w-[420px] flex-col gap-2 self-start rounded-md border bg-[var(--bg-2)] p-2 ' +
          (isActive ? 'border-[var(--accent)]' : 'border-[var(--border)]')
        }
      >
        {/* Result at modal width (no 176px cap) — tapping opens the lightbox
            for a viewport-sized look on a swappable backdrop. Only the loaded
            image renders as a <button>: loading/error states stay a plain
            <div> so BrokenImage's retry button never nests inside another
            (disabled) button — invalid DOM, and its clicks are
            browser-dependent on iOS Safari. */}
        {img ? (
          <button
            type="button"
            data-testid="zoom-refine"
            aria-label={`view larger: ${alt}`}
            onClick={() => setZoomed(true)}
            className="relative flex aspect-square w-full items-center justify-center overflow-hidden rounded-md"
            style={{ background: PAPER_BG }}
          >
            <img
              src={img.src}
              alt={alt}
              className="h-full w-full object-contain"
              draggable={false}
            />
            {isRoot && (
              <span className="absolute left-1.5 top-1.5 chip text-[10px]">original</span>
            )}
            <span
              aria-hidden
              className="absolute bottom-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded bg-black/35 text-white/90 backdrop-blur-sm"
            >
              <Maximize2 size={12} strokeWidth={1.8} />
            </span>
          </button>
        ) : (
          <div
            className="relative flex aspect-square w-full items-center justify-center overflow-hidden rounded-md"
            style={{ background: PAPER_BG }}
          >
            {status === 'error' ? (
              <BrokenImage onRetry={retry} />
            ) : (
              <Loader2 size={16} strokeWidth={1.5} className="animate-spin text-neutral-400" />
            )}
            {isRoot && (
              <span className="absolute left-1.5 top-1.5 chip text-[10px]">original</span>
            )}
          </div>
        )}

        {/* Sibling (branch) switcher */}
        {hasSiblings && (
          <div className="flex items-center justify-center gap-1 text-[10px] text-[var(--text-2)]">
            <button
              aria-label="previous variation"
              disabled={siblingIndex <= 0}
              onClick={() => onSwitchSibling(siblings[siblingIndex - 1].id)}
              className="tap-target rounded p-0.5 hover:text-[var(--text-0)] active:text-[var(--text-0)] disabled:opacity-30"
            >
              <ChevronLeft size={13} strokeWidth={1.6} />
            </button>
            <span className="numeric">
              variation {siblingIndex + 1}/{siblings.length}
            </span>
            <button
              aria-label="next variation"
              disabled={siblingIndex >= siblings.length - 1}
              onClick={() => onSwitchSibling(siblings[siblingIndex + 1].id)}
              className="tap-target rounded p-0.5 hover:text-[var(--text-0)] active:text-[var(--text-0)] disabled:opacity-30"
            >
              <ChevronRight size={13} strokeWidth={1.6} />
            </button>
          </div>
        )}

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button className="chip chip-action chip-accent text-[10px]" onClick={place} disabled={!img}>
            place
            <ArrowUpRight size={11} strokeWidth={1.5} />
          </button>
          {!isRoot && (
            <button
              className="chip chip-action text-[10px]"
              onClick={save}
              disabled={!img || inLibrary}
              title={inLibrary ? 'already in your library' : 'save to library'}
            >
              {inLibrary ? (
                <>
                  <Check size={11} strokeWidth={1.6} />
                  saved
                </>
              ) : (
                <>
                  <BookmarkPlus size={11} strokeWidth={1.6} />
                  save
                </>
              )}
            </button>
          )}
          {!isRoot && (
            <button
              className="chip chip-action text-[10px]"
              onClick={onRegenerate}
              disabled={busy}
              title="regenerate this change for a different take"
            >
              <RotateCcw size={11} strokeWidth={1.6} />
              retry
            </button>
          )}
          {!isActive && (
            <button
              className="chip chip-action text-[10px]"
              onClick={onContinueHere}
              title="branch the conversation from this image"
            >
              <GitBranch size={11} strokeWidth={1.6} />
              continue here
            </button>
          )}
        </div>
      </div>

      {zoomed && img && (
        <ImageLightbox
          src={img.src}
          caption={isRoot ? threadTitle : turn.instruction}
          onClose={() => setZoomed(false)}
        />
      )}
    </div>
  );
}

/** Right-aligned "user" message bubble carrying a refinement instruction. */
function InstructionBubble({ text }: { text: string }) {
  return (
    <div className="self-end rounded-2xl rounded-br-sm bg-[var(--accent)] px-3 py-1.5 text-[12px] leading-snug text-[var(--bg-0)]">
      {text}
    </div>
  );
}
