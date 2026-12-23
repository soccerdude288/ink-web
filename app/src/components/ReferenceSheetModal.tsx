import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useIsMobile } from '../hooks/useViewport';
import { gatherReferenceSheet, type GatherPhase } from '../lib/referenceSheet';

// ===========================================================================
// ReferenceSheetModal — full-screen preview of the printable reference sheet.
//
// Replaces the old "click → invisible iframe → surprise print dialog" flow:
// the sheet is built (blobs resolved, 3D views captured), shown in a real
// iframe the user can scroll, and only THEN printed on request.
//
// iOS Safari has no window.print-to-PDF path worth using from an iframe —
// 'open in tab' is the iOS route (share sheet → Print → pinch out → save
// PDF). It must run synchronously in the click gesture or the popup blocker
// eats it, which is why the handler builds the object URL inline instead of
// awaiting anything.
// ===========================================================================

type Phase = GatherPhase | 'ready' | 'error';

export function ReferenceSheetModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const isMobile = useIsMobile();
  const [phase, setPhase] = useState<Phase>('building');
  const [html, setHtml] = useState<string | null>(null);
  // Desktop preview column: the iframe is sized to its document so the OUTER
  // column scrolls (one scrollbar, page shadow stays glued to the content).
  const [frameH, setFrameH] = useState(1100);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setPhase('building');
    setHtml(null);
    void (async () => {
      try {
        const { html } = await gatherReferenceSheet((p) => {
          if (!cancelled) setPhase(p);
        });
        if (cancelled) return;
        setHtml(html);
        setPhase('ready');
      } catch {
        if (!cancelled) setPhase('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handlePrint = () => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.focus();
      win.print();
    } catch {
      /* headless / blocked contexts — swallow */
    }
  };

  // Synchronous in the click gesture — see header comment.
  const handleOpenTab = () => {
    if (!html) return;
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    window.open(url, '_blank');
  };

  const busyLabel = phase === 'building' ? 'building sheet…' : 'capturing 3d views…';

  const iframe = html ? (
    <iframe
      ref={iframeRef}
      title="reference sheet preview"
      srcDoc={html}
      className={isMobile ? 'h-full w-full border-0 bg-white' : 'block w-full border-0 bg-white'}
      style={isMobile ? undefined : { height: frameH }}
      onLoad={() => {
        const doc = iframeRef.current?.contentDocument;
        if (doc) setFrameH(Math.max(800, doc.documentElement.scrollHeight));
      }}
    />
  ) : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="reference sheet"
      className="fixed inset-0 z-50 flex flex-col bg-[var(--bg-0)]"
    >
      <header
        className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border)] bg-[var(--bg-1)] px-3"
        style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
      >
        <h2 className="eyebrow">reference sheet</h2>
        <div className="flex items-center gap-2">
          {!isMobile && (
            <>
              <button className="btn" onClick={handleOpenTab} disabled={phase !== 'ready'}>
                open in tab
              </button>
              <button
                className="btn btn-primary"
                onClick={handlePrint}
                disabled={phase !== 'ready'}
              >
                print / save pdf
              </button>
            </>
          )}
          <button
            aria-label="close"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border)] text-[var(--text-1)] hover:border-[var(--border-strong)] hover:text-[var(--text-0)]"
          >
            <X size={14} strokeWidth={1.6} />
          </button>
        </div>
      </header>

      {phase !== 'ready' ? (
        <div className="flex flex-1 items-center justify-center px-6 text-sm text-[var(--text-2)]">
          {phase === 'error' ? (
            <span>couldn&#39;t build the reference sheet — close and try again</span>
          ) : (
            <span className="flex items-center gap-2">
              <span className="inline-block h-3 w-3 animate-spin rounded-full border border-[var(--text-3)] border-t-transparent" />
              {busyLabel}
            </span>
          )}
        </div>
      ) : isMobile ? (
        // Mobile: edge-to-edge document under the header; actions in a fixed-
        // height bottom bar (safe-area padded) since the header is too tight
        // for two buttons at 390px.
        <>
          <div className="min-h-0 flex-1">{iframe}</div>
          <div
            className="flex h-14 shrink-0 items-stretch gap-2 border-t border-[var(--border)] bg-[var(--bg-1)] p-2"
            style={{
              height: 'calc(56px + env(safe-area-inset-bottom, 0px))',
              paddingBottom: 'calc(8px + env(safe-area-inset-bottom, 0px))',
            }}
          >
            <button className="btn flex-1 justify-center" onClick={handleOpenTab}>
              open in tab
            </button>
            <button className="btn btn-primary flex-1 justify-center" onClick={handlePrint}>
              print / save pdf
            </button>
          </div>
        </>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[820px] px-4 py-6">
            <div className="overflow-hidden rounded-md bg-white shadow-[0_16px_48px_rgba(0,0,0,0.55)]">
              {iframe}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
