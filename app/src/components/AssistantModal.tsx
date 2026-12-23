import { useEffect } from 'react';
import { X, Sparkles } from 'lucide-react';
import { useAssistantStore } from '../stores/assistantStore';
import { AssistantConversation } from './AssistantConversation';

/**
 * Full-screen overlay host for the design assistant. All the actual chat UI
 * lives in AssistantConversation — this wrapper only contributes the modal
 * chrome: dimmed backdrop, centered column, header with title + close, and
 * Escape-to-close. Still the entry point for tile-seeded threads opened from
 * the pieces grid (openAssistantForTile); the Flash chat lane embeds the
 * conversation directly instead.
 * @category overlays
 */
export function AssistantModal({
  threadId,
  onClose,
}: {
  threadId: string;
  onClose: () => void;
}) {
  const thread = useAssistantStore((s) => s.threads.find((t) => t.id === threadId));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  if (!thread) return null;

  return (
    <div
      className="assistant-modal fixed inset-0 z-50 flex flex-col bg-black/70 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="design assistant"
    >
      {/* h-[100dvh] (not h-full) tracks the *visible* viewport on iOS Safari, so
          the composer never lands below the address bar; safe-area padding keeps
          the header out from under the notch and the composer above the home
          indicator (viewport-fit=cover is set in index.html). Embedded hosts of
          AssistantConversation need the same treatment if they own the viewport. */}
      <div
        className="mx-auto flex h-[100dvh] w-full max-w-[680px] flex-col border-x border-[var(--border)] bg-[var(--bg-1)] shadow-[0_0_60px_rgba(0,0,0,0.5)]"
        style={{
          paddingTop: 'env(safe-area-inset-top)',
          paddingBottom: 'env(safe-area-inset-bottom)',
        }}
      >
        {/* Header */}
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--border)] px-4">
          <Sparkles size={14} strokeWidth={1.6} className="text-[var(--accent)]" />
          <div className="min-w-0 flex-1">
            <span className="eyebrow">design assistant</span>
            <p className="truncate text-sm text-[var(--text-1)]" title={thread.title}>
              {thread.title}
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="close assistant"
            className="flex h-8 w-8 items-center justify-center rounded-md text-[var(--text-2)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]"
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>

        <AssistantConversation threadId={threadId} />
      </div>
    </div>
  );
}
