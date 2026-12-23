import { useEffect, useRef } from 'react';

/**
 * Back-gesture contract for overlays (sheets, modals, lightboxes).
 *
 * The app router is hash-based (`lib/router.ts` listens to `hashchange` only).
 * While an overlay is open we push ONE same-URL history entry carrying a
 * `__sheetDepth` marker. `pushState` fires no `hashchange`, so the router
 * never sees it. A back press (browser button or iOS edge-swipe) pops the
 * sentinel → `popstate` (again no `hashchange`; the URL is identical) → the
 * overlay closes instead of the app navigating underneath it. A second back
 * then performs the real navigation. Closing by any other means (backdrop
 * tap, ✕ button, drag-dismiss, Escape) pops the sentinel back off via
 * `history.back()` so the stack stays balanced.
 *
 * Stacked overlays each push their own sentinel with an incremented depth;
 * a pop closes only the overlay(s) whose depth is above the entry landed on.
 *
 * Sheet HANDOFF (one closes, another opens in the same React commit — every
 * overflow-menu row that opens settings/drafts does this): the closing sheet
 * must NOT fire `history.back()` synchronously in its cleanup, or the queued
 * traversal lands AFTER the opening sheet pushes its own sentinel and pops
 * the new sheet's entry — its popstate handler then closes it instantly.
 * Instead the cleanup increments a module-level pending-back counter and
 * defers the actual `history.go()` to a microtask; an overlay opening in the
 * same flush (React runs all cleanups before all setups in a commit, and the
 * microtask runs after both) cancels one pending back and ADOPTS the
 * still-current sentinel entry as its own instead of pushing a new one.
 *
 * Usage — any overlay with boolean open state:
 *
 *   useBackClose(open, () => setOpen(false));
 *
 * BottomSheet wires this in automatically; other overlays (lightbox, refine
 * modal, …) can adopt it directly.
 */

// --- module-level handoff coordination --------------------------------------
// Number of sentinel entries whose overlays closed via UI and are waiting to
// be popped off the stack. Flushed in one history.go(-n) per microtask so
// multiple same-tick closes don't race each other either.
let pendingBacks = 0;
let flushScheduled = false;

function scheduleBackFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(() => {
    flushScheduled = false;
    if (pendingBacks > 0) {
      const n = pendingBacks;
      pendingBacks = 0;
      window.history.go(-n);
    }
  });
}

export function useBackClose(open: boolean, onClose: () => void): void {
  // Latest-callback ref so the effect only re-runs on open/close, not on
  // every render of a parent that passes an inline arrow.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;
    const depthNow = (): number => {
      const s = window.history.state as { __sheetDepth?: number } | null;
      return typeof s?.__sheetDepth === 'number' ? s.__sheetDepth : 0;
    };

    let depth: number;
    if (pendingBacks > 0) {
      // HANDOFF: a sheet that closed in this same flush left its sentinel as
      // the current entry and queued a back to remove it. Cancel the queued
      // back(s) and adopt the entry as our own sentinel — no push, no
      // traversal, so nothing can pop us out from under ourselves.
      pendingBacks = 0;
      depth = Math.max(1, depthNow());
      const base = window.history.state;
      window.history.replaceState(
        { ...(typeof base === 'object' && base !== null ? base : {}), __sheetDepth: depth },
        '',
        window.location.href,
      );
    } else {
      depth = depthNow() + 1;
      const base = window.history.state;
      window.history.pushState(
        { ...(typeof base === 'object' && base !== null ? base : {}), __sheetDepth: depth },
        '',
        window.location.href,
      );
    }

    let closedByPop = false;
    const onPop = () => {
      if (depthNow() < depth) {
        closedByPop = true;
        onCloseRef.current();
      }
    };
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      // Closed by UI (not the back gesture) while our sentinel is still the
      // top entry: queue a deferred pop so the next back press navigates
      // normally — deferred (not history.back() here) so a sheet opening in
      // this same flush can cancel it and adopt the entry (see HANDOFF above).
      if (!closedByPop && depthNow() >= depth) {
        pendingBacks++;
        scheduleBackFlush();
      }
    };
  }, [open]);
}
