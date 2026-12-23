// Desktop host for the in-Studio ADD flow: the
// same AddPanelContent in a centered modal dialog, so desktop adds stop
// hash-navigating to Pieces (and stop throwing away the WebGL context) too.
// z-tier 125/130 — same pair as BottomSheet, below the elevated (135/140)
// history/spec sheets that can stack above it and ConfirmHost (150).
// keepMounted (display:none while closed) so the hosted CreatePanel keeps
// its drafts + chat thread across closes, matching the mobile host.

import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useStudioViewStore } from '../../stores/studioViewStore';
import { AddPanelContent } from './AddPanelContent';

export function AddDesktopModal() {
  const open = useStudioViewStore((s) => s.addOpen);
  const closeAdd = useStudioViewStore((s) => s.closeAdd);

  // Escape closes the modal. Studio's own Esc/Delete handler early-returns
  // while the add flow is open (topmost-first — cross-cutting gesture table),
  // so this is the only Escape consumer while up.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeAdd();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, closeAdd]);

  return createPortal(
    <>
      {open && (
        <div
          className="fixed inset-0 z-[125] bg-black/40"
          onPointerDown={closeAdd}
          aria-hidden
        />
      )}
      <div
        role="dialog"
        aria-modal="true"
        aria-label="add a piece"
        className={
          (open ? 'flex ' : 'hidden ') +
          'fixed left-1/2 top-1/2 z-[130] h-[min(640px,80vh)] w-[720px] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--bg-1)] shadow-xl'
        }
      >
        <AddPanelContent />
      </div>
    </>,
    document.body,
  );
}
