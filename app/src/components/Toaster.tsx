import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, AlertCircle, Info, X } from 'lucide-react';
import {
  useToastStore,
  MAX_VISIBLE_TOASTS,
  UNDO_DURATION_MS,
  type Toast,
  type UndoEntry,
} from '../stores/toastStore';
import { useIsMobile } from '../hooks/useViewport';
import { useGenJobsStore } from '../stores/genJobsStore';

// Height of MobileBottomNav's content box (py-2.5 + 24px icon row + label),
// used to float toasts ABOVE the nav instead of over it. The nav additionally
// pads itself by env(safe-area-inset-bottom), so that inset is added on top.
const MOBILE_NAV_PX = 64;

// Height of the RunChip's in-flow mobile bar (py-1.5 wrapper + 44px chip +
// border/padding). While a background job renders the chip above the nav, the
// toast stack shifts up by this much so the two STACK instead of overlapping.
const RUN_CHIP_PX = 62;

// Horizontal swipe distance (px) that counts as dismiss-intent on touch.
const SWIPE_DISMISS_PX = 56;

/**
 * Bottom-center feedback stack, mounted once in AppShell:
 *   - up to MAX_VISIBLE_TOASTS transient toasts (rest queue in the store);
 *   - the single-occupancy undo bar (12s, hold/hover pauses, big undo pill,
 *     time-remaining bar)
 *     pinned at the bottom of the stack — directly above the mobile nav.
 * Placement was settled earlier (above nav + safe-area) and is unchanged.
 * @category overlays
 */
export function Toaster() {
  const toasts = useToastStore((s) => s.toasts);
  const undoEntry = useToastStore((s) => s.undoEntry);
  // Mirror RunChip's pickJob: only running/error/done jobs render the chip —
  // a cancelled job lingers in the array with no chip, and budgeting height
  // for it would float every toast over an empty gap forever.
  const runChipVisible = useGenJobsStore((s) => s.jobs.some((j) => j.status !== 'cancelled'));
  const isMobile = useIsMobile();
  if (toasts.length === 0 && !undoEntry) return null;
  // Cap what's on screen; queued toasts mount (and start their timer) only
  // when a visible slot frees up.
  const visible = toasts.slice(0, MAX_VISIBLE_TOASTS);
  const mobileOffset = MOBILE_NAV_PX + (runChipVisible ? RUN_CHIP_PX : 0);
  return (
    <div
      className="pointer-events-none fixed inset-x-0 z-[100] flex flex-col items-center gap-2 px-4"
      style={{
        bottom: isMobile
          ? `calc(${mobileOffset}px + env(safe-area-inset-bottom, 0px) + 12px)`
          : '16px',
      }}
    >
      {visible.map((t) => (
        <ToastRow key={t.id} toast={t} />
      ))}
      {/* Keyed by id so a REPLACING undoable action (single-occupancy: last
          undo wins) remounts the bar — countdown, pause state and the CSS
          drain animation all restart from zero for the new entry. */}
      {undoEntry && <UndoBar key={undoEntry.id} entry={undoEntry} />}
    </div>
  );
}

function ToastRow({ toast }: { toast: Toast }) {
  const dismiss = useToastStore((s) => s.dismiss);
  useEffect(() => {
    // Action toasts (e.g. "view") linger longer so there's time to click.
    const ms = toast.kind === 'error' ? 6000 : toast.action ? 6000 : 3500;
    const id = setTimeout(() => dismiss(toast.id), ms);
    return () => clearTimeout(id);
  }, [toast.id, toast.kind, toast.action, dismiss]);

  // Swipe-to-dismiss (touch): track horizontal pointer drag on the row; past
  // the threshold the toast dismisses, otherwise it springs back. Pointer
  // capture is claimed only AFTER ~10px of travel — capturing on pointerdown
  // would retarget the eventual click at the row and break plain taps on the
  // action/dismiss buttons inside.
  const [dx, setDx] = useState(0);
  const dragRef = useRef<{ pointerId: number; startX: number; captured: boolean } | null>(null);
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'touch') return;
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, captured: false };
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.pointerId) return;
    const delta = e.clientX - d.startX;
    if (!d.captured) {
      if (Math.abs(delta) < 10) return; // still a tap, leave clicks alone
      d.captured = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    setDx(delta);
  };
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.pointerId) return;
    dragRef.current = null;
    if (d.captured && Math.abs(e.clientX - d.startX) >= SWIPE_DISMISS_PX) dismiss(toast.id);
    else setDx(0);
  };

  const Icon = toast.kind === 'success' ? CheckCircle2 : toast.kind === 'error' ? AlertCircle : Info;
  const iconColor =
    toast.kind === 'success'
      ? 'text-[var(--success)]'
      : toast.kind === 'error'
        ? 'text-[var(--warning)]'
        : 'text-[var(--text-2)]';

  // The action/dismiss buttons keep their compact visual footprint but carry
  // a full 44px hit area (padding pulled back into the row via negative
  // margins) so they're actually tappable on touch before the auto-dismiss.
  // Errors are role="alert" (assistive tech announces immediately) and their
  // text wraps in full — never truncated.
  return (
    <div
      role={toast.kind === 'error' ? 'alert' : 'status'}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      className="toast-enter pointer-events-auto flex w-full max-w-md touch-pan-y items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-2)] py-2.5 pl-3.5 pr-1.5 text-xs text-[var(--text-0)] shadow-lg"
      style={{
        transform: dx ? `translateX(${dx}px)` : undefined,
        opacity: dx ? Math.max(0.35, 1 - Math.abs(dx) / 200) : undefined,
        transition: dragRef.current ? 'none' : 'transform 160ms ease, opacity 160ms ease',
      }}
    >
      <Icon size={15} className={`shrink-0 ${iconColor}`} />
      <span className="flex-1 break-words py-0.5 pl-1 leading-relaxed">{toast.message}</span>
      {toast.action && (
        <button
          onClick={() => {
            toast.action?.run();
            dismiss(toast.id);
          }}
          className="-my-2.5 flex min-h-11 shrink-0 items-center px-2.5 font-medium text-[var(--accent)] hover:underline"
        >
          {toast.action.label}
        </button>
      )}
      <button
        onClick={() => dismiss(toast.id)}
        aria-label="dismiss"
        className="-my-2.5 flex min-h-11 min-w-11 shrink-0 items-center justify-center text-[var(--text-3)] hover:text-[var(--text-0)]"
      >
        <X size={15} />
      </button>
    </div>
  );
}

/**
 * THE undo surface (single-occupancy — one undoable action at a time, app
 * wide). 12 seconds, a ≥44px undo pill with a time-remaining bar draining
 * underneath it, and deliberately NO dismiss X next to the pill (the
 * old X sat ~20px from undo — a mis-tap threw the recovery away).
 * The countdown PAUSES while a pointer is over the bar or a touch is held on
 * it — reading the message (mouse hover) or reaching for the pill (touch
 * down fires pointerenter) must never race the timer — and resumes with the
 * remaining time when the pointer leaves/lifts. Carries
 * data-testid="undo-toast" — the contract selector the studio layer-delete
 * spec (and the old Studio UndoToast) uses.
 */
function UndoBar({ entry }: { entry: UndoEntry }) {
  const clearUndo = useToastStore((s) => s.clearUndo);
  // Remaining wall-clock budget; only running (unpaused) time drains it. The
  // component remounts per entry (key={entry.id} above), so no reset needed.
  const [paused, setPaused] = useState(false);
  const remainingRef = useRef(UNDO_DURATION_MS);
  useEffect(() => {
    if (paused) return;
    const startedAt = Date.now();
    const t = setTimeout(() => clearUndo(entry.id), remainingRef.current);
    return () => {
      clearTimeout(t);
      remainingRef.current = Math.max(
        0,
        remainingRef.current - (Date.now() - startedAt),
      );
    };
  }, [paused, entry.id, clearUndo]);

  // paused = hovering OR pressing. Touch: pointerenter fires on touch-down and
  // pointerleave on lift, so a touch-hold pauses through the same pair; the
  // down/up pair additionally covers pointer types that don't enter/leave.
  const hoverRef = useRef(false);
  const pressRef = useRef(false);
  const syncPaused = () => setPaused(hoverRef.current || pressRef.current);

  return (
    <div
      key={entry.id}
      data-testid="undo-toast"
      role="status"
      aria-live="polite"
      onPointerEnter={() => {
        hoverRef.current = true;
        syncPaused();
      }}
      onPointerLeave={() => {
        hoverRef.current = false;
        pressRef.current = false;
        syncPaused();
      }}
      onPointerDown={() => {
        pressRef.current = true;
        syncPaused();
      }}
      onPointerUp={() => {
        pressRef.current = false;
        syncPaused();
      }}
      onPointerCancel={() => {
        hoverRef.current = false;
        pressRef.current = false;
        syncPaused();
      }}
      className="toast-enter pointer-events-auto relative flex w-full max-w-md items-center gap-2 overflow-hidden rounded-md border border-[var(--border-strong)] bg-[var(--bg-2)] py-1.5 pl-3.5 pr-1.5 text-xs text-[var(--text-0)] shadow-lg"
    >
      <span className="flex-1 break-words py-1 leading-relaxed">{entry.message}</span>
      <button
        type="button"
        onClick={() => {
          entry.run();
          clearUndo(entry.id);
        }}
        className="flex min-h-11 shrink-0 items-center justify-center rounded-md border border-[var(--border)] px-4 font-medium text-[var(--accent)] transition-colors hover:bg-[var(--bg-3)] active:bg-[var(--bg-3)]"
      >
        undo
      </button>
      {/* Time remaining: drains over UNDO_DURATION_MS (see .undo-countdown).
          Play-state mirrors the JS countdown's pause, so the visual drain and
          the actual timer stay in sync (both accumulate running time only). */}
      <span
        aria-hidden
        className="undo-countdown absolute bottom-0 left-0 h-0.5 w-full bg-[var(--accent)]"
        style={{
          animationDuration: `${UNDO_DURATION_MS}ms`,
          animationPlayState: paused ? 'paused' : 'running',
        }}
      />
    </div>
  );
}
