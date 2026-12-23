import { create } from 'zustand';

// Lightweight, non-persisted toast queue. Replaces the app's scattered
// window.alert() calls with non-blocking, on-brand notifications. Errors linger
// longer than info/success; the <Toaster> auto-dismisses each.
//
// Feedback-layer contract:
//   - identical consecutive pushes dedupe (a retry-loop can't stack 10 copies);
//   - at most MAX_VISIBLE_TOASTS render at once — the rest queue in order and
//     surface as older ones dismiss (the store keeps the full array, <Toaster>
//     slices);
//   - undo is a SEPARATE single-occupancy surface (`undoEntry`), rendered as
//     one 12s bar above the nav with a big undo pill — never a stacked toast.
//     `toast.undo(...)` routes there; a new undoable action replaces the
//     previous bar (last undo wins, same as before with faster toasts).
export type ToastKind = 'info' | 'success' | 'error';
/** Optional inline action (e.g. "view"). Running it auto-dismisses the toast. */
export type ToastAction = { label: string; run: () => void };
export type Toast = { id: string; kind: ToastKind; message: string; action?: ToastAction };

/** The single-occupancy undo bar's payload. */
export type UndoEntry = { id: string; message: string; run: () => void };

/** How long the undo bar stays up. Long enough to read AND reach — the old
 *  4s/6s toasts made dropped pieces unrecoverable in practice, and
 *  8s still expired while the bar was being read. 12s, plus
 *  <Toaster> pauses the countdown while a pointer is over/down on the bar. */
export const UNDO_DURATION_MS = 12000;
/** Max toasts rendered at once; the rest wait in the queue. */
export const MAX_VISIBLE_TOASTS = 3;

type ToastState = {
  toasts: Toast[];
  undoEntry: UndoEntry | null;
  push: (kind: ToastKind, message: string, action?: ToastAction) => void;
  dismiss: (id: string) => void;
  /** Show (or replace) the undo bar. */
  setUndo: (message: string, run: () => void) => void;
  /** Clear the undo bar. Pass the entry id so a stale auto-dismiss timer
   *  can't tear down a NEWER entry that replaced it. */
  clearUndo: (id?: string) => void;
};

let seq = 0;

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  undoEntry: null,
  push: (kind, message, action) =>
    set((s) => {
      // Dedupe identical consecutive messages: re-toasting the newest entry
      // (same kind + text + action label) is noise, not information.
      const last = s.toasts[s.toasts.length - 1];
      if (
        last &&
        last.kind === kind &&
        last.message === message &&
        last.action?.label === action?.label
      ) {
        return s;
      }
      return { toasts: [...s.toasts, { id: `toast_${++seq}`, kind, message, action }] };
    }),
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  setUndo: (message, run) => set({ undoEntry: { id: `undo_${++seq}`, message, run } }),
  clearUndo: (id) =>
    set((s) => (id === undefined || s.undoEntry?.id === id ? { undoEntry: null } : s)),
}));

// Module-level convenience so non-component code (lib/, event handlers) can fire
// a toast without wiring the hook: `toast.error('…')`.
export const toast = {
  info: (message: string) => useToastStore.getState().push('info', message),
  success: (message: string) => useToastStore.getState().push('success', message),
  error: (message: string) => useToastStore.getState().push('error', message),
  /** Route an undoable action to the single undo bar (NOT the toast stack). */
  undo: (message: string, onUndo: () => void) =>
    useToastStore.getState().setUndo(message, onUndo),
  /** A toast carrying a custom action button (e.g. "view in studio"). */
  action: (kind: ToastKind, message: string, label: string, run: () => void) =>
    useToastStore.getState().push(kind, message, { label, run }),
};
