import { useEffect, useRef } from 'react';
import { useConfirmStore } from '../stores/confirmStore';

/**
 * Renders the active confirmation request. Mounted once in AppShell.
 * @category overlays
 */
export function ConfirmHost() {
  const current = useConfirmStore((s) => s.current);
  const close = useConfirmStore((s) => s.close);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Land focus on cancel so a stray Enter triggers cancel, not confirm.
  useEffect(() => {
    if (current) cancelRef.current?.focus();
  }, [current]);

  useEffect(() => {
    if (!current) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(false);
      // Enter confirms only when focus is outside the dialog. When a dialog
      // button is focused, this handler (window, bubble phase) would fire
      // before the button's default click — so stand down and let the
      // focused button decide (cancel button cancels, confirm confirms).
      else if (e.key === 'Enter' && !dialogRef.current?.contains(e.target as Node)) close(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [current, close]);

  if (!current) return null;

  return (
    <div
      // z-[150]: confirms must sit above every other overlay — sheets (z-[90]/
      // z-[120]/z-[130]), lightbox (z-[120]), and the z-[140] dialogs
      // (DraftMenu rename, ShareDraftModal). Highest tier in the app.
      className="fixed inset-0 z-[150] flex items-center justify-center bg-black/60 p-4"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close(false);
      }}
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        className="w-full max-w-sm rounded-lg border border-[var(--border)] bg-[var(--bg-1)] p-5 shadow-xl"
      >
        <h2 className="text-sm font-medium text-[var(--text-0)]">{current.title}</h2>
        {current.message && (
          <p className="mt-2 text-xs leading-relaxed text-[var(--text-2)]">{current.message}</p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button ref={cancelRef} className="btn" onClick={() => close(false)}>
            {current.cancelLabel ?? 'cancel'}
          </button>
          <button className="btn btn-primary" onClick={() => close(true)} data-testid="confirm-ok">
            {current.confirmLabel ?? 'confirm'}
          </button>
        </div>
      </div>
    </div>
  );
}
