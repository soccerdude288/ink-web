// The chat-thread control row shared by both sleeve-chat hosts:
// history clock + "new" chip, plus the conversation-
// history BottomSheet they open. Extracted from CreatePanel's chat lane so
// handleNewThread's confirm copy and resumeThread/handleDeleteThread exist
// exactly once — the Pieces drawer and the Studio plan tab are two views of
// the same assistantUiStore thread pointers, and their thread management must
// never drift apart.
//
// ChatThreadControls is the mode-parameterized core (CreatePanel passes its
// live piece/sleeve chatMode and `elevated` because its history sheet opens
// from INSIDE another BottomSheet). SleeveChatControls is the Studio plan
// tab's thin fixed-sleeve wrapper: a 36px row — eyebrow "sleeve chat" +
// the controls — with the history sheet at the default z-tier (nothing else
// is raised over the non-modal StudioSheet).

import { useMemo, useState } from 'react';
import { History, Plus, X } from 'lucide-react';
import { BottomSheet } from './BottomSheet';
import { confirm } from '../stores/confirmStore';
import { useDraftsStore } from '../stores/draftsStore';
import { useSleevePlanStore } from '../stores/sleevePlanStore';
import { useAssistantStore, threadMessages } from '../stores/assistantStore';
import {
  useAssistantUiStore,
  resolveIntakeThreadId,
  resolveSleeveThreadId,
  startNewIntakeThread,
  startNewSleeveThread,
} from '../stores/assistantUiStore';

/**
 * The one "walk away from this conversation" flow, shared by the header "new"
 * chip and the in-conversation resume divider's "start fresh" button so the
 * confirm copy can never drift between them. Confirms when the thread has
 * real content (>1 message — the greeting is message one), then repoints the
 * mode's active thread. Returns the new thread id, or null if the user kept
 * the current conversation.
 */
export async function confirmAndStartNewThread(
  chatMode: 'piece' | 'sleeve',
  currentThreadId: string | null,
): Promise<string | null> {
  const msgs = currentThreadId
    ? threadMessages(useAssistantStore.getState().messages, currentThreadId)
    : [];
  if (msgs.length > 1) {
    const hasPlan =
      chatMode === 'sleeve' &&
      (() => {
        const draftId = useDraftsStore.getState().activeDraftId;
        return !!draftId && !!useSleevePlanStore.getState().plans[draftId];
      })();
    const ok = await confirm({
      title: 'start a fresh conversation?',
      message: hasPlan
        ? 'your plan stays on the arm and stays editable — this conversation moves to your history (the clock icon).'
        : 'this conversation stays in your history — reopen it any time from the clock icon.',
      confirmLabel: 'start fresh',
    });
    if (!ok) return null;
  }
  return chatMode === 'sleeve' ? startNewSleeveThread() : startNewIntakeThread();
}

export function ChatThreadControls({
  chatMode,
  chatThreadId,
  onThreadChange,
  elevated = false,
}: {
  chatMode: 'piece' | 'sleeve';
  chatThreadId: string | null;
  /** The host's "show this thread now" — fired by new/resume/delete-current. */
  onThreadChange: (threadId: string) => void;
  /** True when the history sheet opens from inside another BottomSheet
   *  (CreatePanel's mobile create sheet) and needs the higher z-tier. */
  elevated?: boolean;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const assistantThreads = useAssistantStore((s) => s.threads);
  const assistantMessages = useAssistantStore((s) => s.messages);

  // Every past thread of the CURRENT chat mode, newest first. Seeded
  // (per-tile) threads stay out — they belong to the piece sheet's refine
  // entry, not these lanes. This is what makes "this one is kept" true:
  // "new" repoints, and the old conversation is reachable (and deletable —
  // removeThread's one caller) right here.
  const historyThreads = useMemo(
    () =>
      assistantThreads
        .filter((t) =>
          chatMode === 'sleeve' ? t.mode === 'sleeve' : !t.mode && t.seedTileId === null,
        )
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [assistantThreads, chatMode],
  );

  const resolveCurrent = () =>
    chatMode === 'sleeve' ? resolveSleeveThreadId() : resolveIntakeThreadId();

  // First thing the user actually said — a far better row label than the
  // generic thread titles ('new design' / 'sleeve plan').
  const threadFirstLine = (threadId: string): string | null => {
    const m = assistantMessages.find(
      (m) => m.threadId === threadId && m.kind === 'text' && m.role === 'user',
    );
    if (!m || m.kind !== 'text') return null;
    const t = m.text.trim();
    return t.length > 64 ? `${t.slice(0, 63)}…` : t;
  };
  const threadWhen = (t: number): string => {
    const d = new Date(t);
    return d.toDateString() === new Date().toDateString()
      ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };

  const resumeThread = (id: string) => {
    if (chatMode === 'sleeve') useAssistantUiStore.getState().setActiveSleeveThread(id);
    else useAssistantUiStore.getState().setActiveIntakeThread(id);
    onThreadChange(id);
    setHistoryOpen(false);
  };

  const handleDeleteThread = async (id: string) => {
    const ok = await confirm({
      title: 'delete this conversation?',
      message: 'the messages are gone for good — generated pieces stay in your library.',
      confirmLabel: 'delete',
    });
    if (!ok) return;
    useAssistantStore.getState().removeThread(id);
    // Deleting the conversation on screen: resolve a fresh (or remembered)
    // one immediately so the host never renders a dead thread id.
    if (id === chatThreadId) onThreadChange(resolveCurrent());
  };

  // "new" walks away from the current conversation. It stays in history (the
  // clock icon) rather than being destroyed — but it still deserves a confirm
  // on ANY non-empty thread: the greeting is message one, so >1 message means
  // real content.
  const handleNewThread = async () => {
    const id = await confirmAndStartNewThread(chatMode, chatThreadId);
    if (id) onThreadChange(id);
  };

  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        className="chip chip-action hover:border-[var(--border-strong)]"
        title="past conversations"
        aria-label="conversation history"
        data-testid="chat-history-open"
        onClick={() => setHistoryOpen(true)}
      >
        <History size={11} strokeWidth={1.6} />
      </button>
      <button
        type="button"
        className="chip chip-action hover:border-[var(--border-strong)]"
        title="start a fresh conversation (this one moves to history)"
        onClick={() => void handleNewThread()}
      >
        <Plus size={11} strokeWidth={1.6} />
        new
      </button>

      {/* Conversation history — this mode's threads, resumable + deletable. */}
      <BottomSheet
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        label="conversation history"
        title={chatMode === 'sleeve' ? 'sleeve conversations' : 'design conversations'}
        elevated={elevated}
      >
        <div
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3 pt-1"
          data-testid="chat-history-sheet"
        >
          {historyThreads.length === 0 && (
            <p className="px-3 py-6 text-center text-[11px] text-[var(--text-3)]">
              no conversations yet
            </p>
          )}
          {historyThreads.map((t) => {
            const current = t.id === chatThreadId;
            return (
              <div key={t.id} className="flex items-center gap-1">
                <button
                  type="button"
                  data-testid="chat-history-row"
                  onClick={() => resumeThread(t.id)}
                  className={
                    'flex h-12 min-w-0 flex-1 flex-col items-start justify-center rounded-md px-3 text-left ' +
                    (current
                      ? 'text-[var(--accent)]'
                      : 'text-[var(--text-1)] hover:bg-[var(--bg-3)]')
                  }
                >
                  <span className="w-full truncate text-[12px]">
                    {threadFirstLine(t.id) ?? t.title}
                  </span>
                  <span className="text-[10px] text-[var(--text-3)]">
                    {threadWhen(t.updatedAt)}
                    {t.mode === 'sleeve' ? ' · sleeve' : ''}
                    {current ? ' · current' : ''}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label="delete conversation"
                  title="delete conversation"
                  data-testid="chat-history-delete"
                  onClick={() => void handleDeleteThread(t.id)}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-[var(--text-3)] hover:text-[var(--warning)]"
                >
                  <X size={14} strokeWidth={1.6} />
                </button>
              </div>
            );
          })}
        </div>
      </BottomSheet>
    </div>
  );
}

/** The Studio plan tab's chat-subview control row: fixed sleeve mode, default
 *  z-tier history sheet (the StudioSheet is non-modal — nothing else raised). */
export function SleeveChatControls({
  chatThreadId,
  onThreadChange,
}: {
  chatThreadId: string | null;
  onThreadChange: (threadId: string) => void;
}) {
  return (
    <div className="flex h-9 shrink-0 items-center justify-between px-3">
      <span className="eyebrow">sleeve chat</span>
      <ChatThreadControls
        chatMode="sleeve"
        chatThreadId={chatThreadId}
        onThreadChange={onThreadChange}
      />
    </div>
  );
}
