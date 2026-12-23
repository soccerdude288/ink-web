import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  Loader2,
  RotateCcw,
  Ruler,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useIsMobile } from '../../hooks/useViewport';
import { useCaptureStore, type CapturedItem } from '../../stores/captureStore';
import { convertCaptureToPiece } from '../../lib/captureToPiece';
import { navigate } from '../../lib/router';

type Props = {
  blob: Blob;
  modeLabel: string;
  /** Optional small line of metadata (e.g. "scale: 84.2 px/cm"). */
  meta?: string;
  /** If non-null, the most recent save attempt failed with this message. */
  error?: string | null;
  /** True while putBlob → addCapture is in flight. */
  saving?: boolean;
  onSave: () => void;
  onRetake: () => void;
  onDiscard: () => void;
};

/**
 * Modal-ish review surface shown after the shutter fires. Renders the freshly
 * captured frame and offers save / retake / discard. Object URL is generated
 * lazily and revoked on unmount so we don't leak memory between shots.
 */
export function CaptureReview({
  blob,
  modeLabel,
  meta,
  error,
  saving,
  onSave,
  onRetake,
  onDiscard,
}: Props) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);

  return (
    <div className="absolute inset-0 z-40 flex flex-col bg-[var(--bg-0)]">
      <div className="flex shrink-0 items-center justify-between px-4 py-3">
        <span className="chip chip-accent text-[10px]">{modeLabel}</span>
        {meta && (
          <span className="numeric text-[10px] text-[var(--text-2)]">{meta}</span>
        )}
      </div>

      <div className="relative flex-1 overflow-hidden">
        {url && (
          <img
            src={url}
            alt="captured photo"
            className="absolute inset-0 m-auto h-full w-full object-contain"
          />
        )}
      </div>

      {error && (
        <div
          className="flex shrink-0 items-start gap-2 border-t border-[var(--warning)]/40 bg-[var(--warning)]/10 px-4 py-2 text-[11px] text-[var(--warning)]"
          role="alert"
        >
          <AlertCircle size={12} strokeWidth={1.6} className="mt-0.5 shrink-0" />
          <span className="break-words">{error}</span>
        </div>
      )}
      <div
        className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border)] bg-[var(--bg-1)] px-4 py-3"
        style={{ paddingBottom: 'max(env(safe-area-inset-bottom, 0px), 12px)' }}
      >
        <button
          className="btn"
          onClick={onDiscard}
          disabled={saving}
          aria-label="discard photo"
        >
          <Trash2 size={13} strokeWidth={1.6} />
          discard
        </button>
        <button
          className="btn"
          onClick={onRetake}
          disabled={saving}
          aria-label="retake photo"
        >
          <RotateCcw size={13} strokeWidth={1.6} />
          retake
        </button>
        <button
          className="btn btn-primary"
          onClick={onSave}
          disabled={saving}
          aria-label="save photo"
        >
          {saving ? (
            <Loader2 size={13} strokeWidth={1.8} className="animate-spin" />
          ) : (
            <Check size={13} strokeWidth={1.8} />
          )}
          {saving ? 'saving…' : error ? 'retry save' : 'save'}
        </button>
      </div>
    </div>
  );
}

/* ────────────────────────────────────────────── post-save action sheet ─── */

/**
 * The "what now?" actions for a saved capture. Two hosts share these:
 * CaptureActionSheet below (mobile bottom sheet / desktop dialog, opened
 * post-save and from capture-list thumbs) and the desktop post-upload button
 * row (rendered inline under the preview card in Capture/index.tsx).
 *
 * `context` distinguishes the fresh-save moment ("just save it" dismisses —
 * saving already happened) from revisiting an older capture in the list
 * (dismiss is "close", and a delete row appears).
 */
export function CaptureActionButtons({
  item,
  context,
  stacked,
  onDone,
}: {
  item: CapturedItem;
  context: 'post-save' | 'list';
  /** true → full-width rows (sheet/dialog); false → compact button row. */
  stacked: boolean;
  onDone: () => void;
}) {
  const removeCapture = useCaptureStore((s) => s.removeCapture);
  const [converting, setConverting] = useState(false);

  const handleConvert = async () => {
    if (converting) return;
    setConverting(true);
    const ok = await convertCaptureToPiece(item.blobKey);
    setConverting(false);
    // Failure keeps the actions up (toast carries the message) so the user
    // can retry without re-finding the capture.
    if (ok) onDone();
  };

  const primary = (
    <button
      data-testid="capture-make-piece"
      disabled={converting}
      onClick={() => void handleConvert()}
      className={
        (stacked
          ? 'flex h-12 w-full items-center justify-center gap-1.5 rounded-md text-[13px] font-medium '
          : 'btn btn-primary ') +
        (stacked
          ? 'bg-[var(--accent)] text-white hover:brightness-105 disabled:opacity-60'
          : 'disabled:opacity-60')
      }
    >
      {converting ? (
        <Loader2 size={14} strokeWidth={1.6} className="animate-spin" />
      ) : (
        <Sparkles size={14} strokeWidth={1.5} />
      )}
      {converting ? 'converting…' : 'make it a piece on your arm'}
    </button>
  );

  const sub = (
    <p className="text-[10px] leading-relaxed text-[var(--text-3)]">
      converts your photo to clean linework and places it
    </p>
  );

  const measureBtn = (
    <button
      className={stacked ? stackedRowClass() : 'btn'}
      onClick={() => {
        navigate('measurements');
        onDone();
      }}
    >
      <Ruler size={13} strokeWidth={1.6} />
      use to measure
    </button>
  );

  const deleteBtn = context === 'list' && (
    <button
      className={
        (stacked ? stackedRowClass() : 'btn') +
        ' text-[var(--warning)] hover:text-[var(--warning)]'
      }
      onClick={() => {
        removeCapture(item.id);
        onDone();
      }}
    >
      <Trash2 size={13} strokeWidth={1.6} />
      delete
    </button>
  );

  const dismissBtn = (
    <button className={stacked ? stackedRowClass() : 'btn'} onClick={onDone}>
      {context === 'post-save' ? 'just save it' : 'close'}
    </button>
  );

  if (stacked) {
    return (
      <div className="flex flex-col gap-2">
        {primary}
        {sub}
        <div className="flex flex-col">
          {measureBtn}
          {deleteBtn}
          {dismissBtn}
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center gap-1.5">
      <div className="flex flex-wrap items-center justify-center gap-2">
        {primary}
        {measureBtn}
        {deleteBtn}
        {dismissBtn}
      </div>
      {sub}
    </div>
  );
}

// Quiet full-width row for the stacked (sheet) layout — mirrors PieceSheet's
// quietRowClass so the two sheets read as one family.
function stackedRowClass(): string {
  return 'flex h-11 w-full items-center gap-2 rounded-md px-3 text-left text-[12px] text-[var(--text-1)] transition-colors hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]';
}

/**
 * Modal host for CaptureActionButtons: bottom sheet on mobile (PieceSheet's
 * mobile pattern — slide-up over a scrim), small centered dialog on desktop
 * (used for capture-list thumb taps; the desktop post-SAVE moment renders the
 * buttons inline under the preview instead of opening this).
 */
export function CaptureActionSheet({
  item,
  context,
  onClose,
}: {
  item: CapturedItem;
  context: 'post-save' | 'list';
  onClose: () => void;
}) {
  const isMobile = useIsMobile();
  // Slide-up: mount closed, transition in on the next frame (PieceSheet's trick).
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Capture-phase so the Escape never also closes whatever's beneath.
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const header = (
    <div className="flex items-center gap-2">
      <span className="eyebrow">saved photo</span>
      <span className="chip text-[10px]">{item.mode}</span>
    </div>
  );

  if (isMobile) {
    return (
      <>
        <div
          className="fixed inset-0 z-[115] bg-black/40"
          onPointerDown={onClose}
        />
        <div
          role="dialog"
          aria-modal="true"
          aria-label="capture actions"
          data-testid="capture-action-sheet"
          className={
            'fixed inset-x-0 bottom-0 z-[120] flex flex-col gap-3 rounded-t-xl border-t border-[var(--border)] bg-[var(--bg-1)] p-4 shadow-[0_-20px_40px_rgba(0,0,0,0.6)] transition-transform duration-[180ms] ease-out ' +
            (entered ? 'translate-y-0' : 'translate-y-full')
          }
          style={{ paddingBottom: 'calc(1rem + env(safe-area-inset-bottom))' }}
        >
          <div className="mx-auto h-1 w-9 shrink-0 rounded-full bg-[var(--border-strong)]" />
          {header}
          <CaptureActionButtons item={item} context={context} stacked onDone={onClose} />
        </div>
      </>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="capture actions"
      data-testid="capture-action-sheet"
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/70 p-4"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex w-full max-w-[380px] flex-col gap-3 rounded-lg border border-[var(--border)] bg-[var(--bg-1)] p-4 shadow-xl">
        {header}
        <CaptureActionButtons item={item} context={context} stacked onDone={onClose} />
      </div>
    </div>
  );
}
