import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useKeyboardInset } from '../hooks/useKeyboardInset';
import { useBackClose } from '../hooks/useBackClose';

/**
 * THE mobile bottom sheet (one sheet primitive, not three).
 *
 * What every consumer gets for free:
 * - Portal-rendered at one z-tier pair: backdrop z-[125] / sheet z-[130] —
 *   above the full-screen PieceSheet (z-[120]), below the z-[140] dialogs
 *   (new-draft, share) and ConfirmHost (z-[150], must stay topmost).
 * - Backdrop that closes on pointerdown — nothing behind a sheet is tappable.
 * - REAL drag-to-dismiss on the grab handle (translate follows the finger;
 *   release past ⅓ height / 160px, or a downward flick, dismisses).
 * - Back-gesture contract via useBackClose: back closes the sheet, a second
 *   back navigates.
 * - Safe-area bottom padding + keyboard tracking (useKeyboardInset) so
 *   bottom-anchored inputs rise above the iOS keyboard.
 * - Slide-up entrance, disabled under prefers-reduced-motion (.sheet-enter).
 * - Escape closes.
 *
 * Props:
 * - `label`    — required aria-label for the dialog.
 * - `height`   — 'auto' (content-sized, ≤70dvh, default) | 'tall' (85dvh) |
 *                'full' (92dvh).
 * - `title`    — optional built-in header row: eyebrow title + 44px ✕.
 *                Omit it when the content brings its own header.
 * - `keepMounted` — children stay mounted (display:none) while closed, for
 *                sheets whose state must survive close (the create panel).
 * - `elevated` — one z-tier up (backdrop 135 / sheet 140) for a sheet opened
 *                FROM INSIDE another sheet (e.g. the spec editor inside the
 *                create panel): at the default tier its backdrop would sit
 *                under the host sheet, leaving the host tappable. Still below
 *                ConfirmHost (z-150, must stay topmost).
 */
export function BottomSheet({
  open,
  onClose,
  label,
  children,
  height = 'auto',
  title,
  keepMounted = false,
  elevated = false,
}: {
  open: boolean;
  onClose: () => void;
  /** aria-label for the sheet dialog. */
  label: string;
  children: ReactNode;
  height?: 'auto' | 'tall' | 'full';
  /** Optional built-in header: eyebrow title + close button. */
  title?: string;
  /** Keep children mounted (hidden) while closed. */
  keepMounted?: boolean;
  /** Render one z-tier up, for sheets nested inside another sheet. */
  elevated?: boolean;
}) {
  const kb = useKeyboardInset();
  useBackClose(open, onClose);

  // Escape closes (parity with the desktop dropdowns this replaces).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Lock the page behind the sheet. Without this, iOS lets a drag that starts
  // on non-scrollable sheet content (or chains past a scroller's end) scroll
  // the SCREEN underneath — live-reported as "scrolling this overlay scrolls
  // the whole page". Save/restore is LIFO-safe for nested (elevated) sheets:
  // the inner sheet saves 'hidden' and restores 'hidden'. (PieceSheet uses the
  // same pattern.)
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  // --- drag-to-dismiss (pointer events on the grab-handle strip) -----------
  const panelRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startY: number; lastY: number; lastT: number; vy: number } | null>(
    null,
  );

  // A fresh open always starts untranslated, whatever a past drag left behind.
  useEffect(() => {
    const p = panelRef.current;
    if (p) {
      p.style.transform = '';
      p.style.transition = '';
    }
  }, [open]);

  const reducedMotion = () =>
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const onHandleDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = { startY: e.clientY, lastY: e.clientY, lastT: e.timeStamp, vy: 0 };
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = panelRef.current;
    if (p) p.style.transition = 'none';
  };

  const onHandleMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    const p = panelRef.current;
    if (!d || !p) return;
    const dt = e.timeStamp - d.lastT;
    if (dt > 0) d.vy = (e.clientY - d.lastY) / dt; // px/ms, + = downward
    d.lastY = e.clientY;
    d.lastT = e.timeStamp;
    p.style.transform = `translateY(${Math.max(0, e.clientY - d.startY)}px)`;
  };

  const onHandleUp = () => {
    const d = dragRef.current;
    const p = panelRef.current;
    dragRef.current = null;
    if (!d || !p) return;
    const dy = Math.max(0, d.lastY - d.startY);
    const flicked = d.vy > 0.5;
    const pastThreshold = dy > Math.min(160, p.offsetHeight / 3);
    if (flicked || pastThreshold) {
      p.style.transform = '';
      p.style.transition = '';
      onClose();
    } else {
      // Snap back.
      p.style.transition = reducedMotion() ? 'none' : 'transform 160ms ease-out';
      p.style.transform = '';
    }
  };

  if (!open && !keepMounted) return null;

  const heightClass =
    height === 'full' ? 'h-[92dvh]' : height === 'tall' ? 'h-[85dvh]' : 'max-h-[70dvh]';

  return createPortal(
    <>
      {open && (
        <div
          className={
            'fixed inset-0 touch-none bg-black/40 ' + (elevated ? 'z-[135]' : 'z-[125]')
          }
          onPointerDown={onClose}
          aria-hidden
        />
      )}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className={
          (open ? 'flex ' : 'hidden ') +
          heightClass +
          (elevated ? ' z-[140]' : ' z-[130]') +
          ' sheet-enter fixed inset-x-0 bottom-0 flex-col rounded-t-xl border-t border-[var(--border)] bg-[var(--bg-1)] shadow-[0_-20px_40px_rgba(0,0,0,0.6)]'
        }
        style={{
          // Keyboard open: pad by its height so bottom-anchored inputs stay
          // visible (iOS never resizes the layout viewport). Keyboard closed:
          // the home-indicator safe area.
          paddingBottom: kb > 0 ? kb : 'env(safe-area-inset-bottom, 0px)',
        }}
      >
        <div
          className="flex shrink-0 cursor-grab touch-none items-center justify-center pb-1.5 pt-2"
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleUp}
          onPointerCancel={onHandleUp}
          aria-hidden
        >
          <div className="h-1 w-9 rounded-full bg-[var(--border-strong)]" />
        </div>
        {title && (
          <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border)] pl-3 pr-1">
            <span className="eyebrow">{title}</span>
            <button
              type="button"
              onClick={onClose}
              aria-label={`close ${title}`}
              className="flex h-11 w-11 items-center justify-center rounded-md text-[var(--text-2)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)] active:bg-[var(--bg-3)] active:text-[var(--text-0)]"
            >
              <X size={16} strokeWidth={1.6} />
            </button>
          </div>
        )}
        {children}
      </div>
    </>,
    document.body,
  );
}
