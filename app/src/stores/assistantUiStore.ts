import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { namespacedLocalStorage } from '../lib/storage/namespacedStorage';
import { useAccountStore } from './accountStore';
import { useAssistantStore, type AssistantSeed } from './assistantStore';

// Assistant view state. `openThreadId` (which thread the full-screen modal is
// showing, if any) is ephemeral — a single <AssistantHost> at app root reads
// it, so any screen can launch the design chat without prop-drilling a modal.
// `activeIntakeThreadId` IS persisted (per-account, namespaced): it's the one
// ongoing "help me design" conversation, so closing the chat — or reloading —
// resumes the same thread instead of littering the store with orphaned
// one-message intakes. Seeded (per-tile) threads are resumed by seedTileId in
// assistantStore.createThread and don't need this.
//
// `activeSleeveThreadId` is the same idea for the "plan a sleeve" lane — a
// SEPARATE pointer, not a reuse of activeIntakeThreadId, because a user can
// have one ongoing single-piece conversation AND one ongoing sleeve plan at
// once (CreatePanel's chat lane lets them flip between the two without
// losing either thread).
type AssistantUiState = {
  openThreadId: string | null;
  activeIntakeThreadId: string | null;
  activeSleeveThreadId: string | null;
  /**
   * Threads with a model turn (or a confirmed generation) in flight, keyed by
   * thread id. Lives in the STORE — not AssistantConversation state — so a
   * chat↔form lane flip, a create-sheet close, or a route bounce can't reset
   * the flag and re-arm a "generate N" button mid-run (the double-spend gate,
   * same reasoning as genJobsStore for flash runs). Ephemeral: deliberately
   * excluded from partialize so a reload never resurrects a stale busy flag.
   */
  busyByThread: Record<string, boolean>;
  open: (threadId: string) => void;
  close: () => void;
  setActiveIntakeThread: (threadId: string | null) => void;
  setActiveSleeveThread: (threadId: string | null) => void;
  setThreadBusy: (threadId: string, busy: boolean) => void;
};

export const useAssistantUiStore = create<AssistantUiState>()(
  persist(
    (set) => ({
      openThreadId: null,
      activeIntakeThreadId: null,
      activeSleeveThreadId: null,
      busyByThread: {},
      open: (threadId) => set({ openThreadId: threadId }),
      close: () => set({ openThreadId: null }),
      setActiveIntakeThread: (threadId) => set({ activeIntakeThreadId: threadId }),
      setActiveSleeveThread: (threadId) => set({ activeSleeveThreadId: threadId }),
      setThreadBusy: (threadId, busy) =>
        set((s) => {
          const next = { ...s.busyByThread };
          if (busy) next[threadId] = true;
          else delete next[threadId];
          return { busyByThread: next };
        }),
    }),
    {
      name: 'ink.assistant-ui',
      storage: namespacedLocalStorage(),
      // Only the resume pointers survive reloads — a persisted openThreadId
      // would resurrect the modal on every page load.
      partialize: (s) => ({
        activeIntakeThreadId: s.activeIntakeThreadId,
        activeSleeveThreadId: s.activeSleeveThreadId,
      }),
      skipHydration: true,
    },
  ),
);

// Namespaced storage reads return null until an account namespace exists, so
// (like every persisted store) this one needs a rehydrate when the account
// changes. AuthGate owns the canonical rehydrate list; this subscription is a
// self-contained safety net so the intake thread survives a reload even if
// this store isn't on that list yet. Double-rehydration is harmless.
let hydratedNs: string | null = useAccountStore.getState().currentNs;
if (hydratedNs) void useAssistantUiStore.persist.rehydrate();
useAccountStore.subscribe((s) => {
  if (s.currentNs !== hydratedNs) {
    hydratedNs = s.currentNs;
    if (s.currentNs) void useAssistantUiStore.persist.rehydrate();
  }
});

/**
 * Resolve the ongoing intake conversation: reuse the remembered thread while
 * it still exists (it may have been deleted, or belong to a previous account's
 * in-memory state), otherwise start a fresh one and remember it. Exported for
 * the embedded chat lane, which needs the thread without opening the modal.
 */
export function resolveIntakeThreadId(): string {
  const remembered = useAssistantUiStore.getState().activeIntakeThreadId;
  if (
    remembered &&
    useAssistantStore.getState().threads.some((t) => t.id === remembered)
  ) {
    return remembered;
  }
  const threadId = useAssistantStore.getState().createThread();
  useAssistantUiStore.getState().setActiveIntakeThread(threadId);
  return threadId;
}

/**
 * Explicitly abandon the current intake conversation and start a fresh one
 * (the "new" ghost chip in the chat-lane header). The old thread stays in
 * assistantStore — nothing is deleted. Returns the new thread id.
 */
export function startNewIntakeThread(): string {
  const threadId = useAssistantStore.getState().createThread();
  useAssistantUiStore.getState().setActiveIntakeThread(threadId);
  return threadId;
}

/**
 * Resolve the ongoing "plan a sleeve" conversation — same reuse-while-it-
 * still-exists rule as resolveIntakeThreadId, against the separate
 * activeSleeveThreadId pointer. This IS the sleeve-mode entry point: nothing
 * seeds a sleeve thread (there's no tile to resume from), so mode:'sleeve' is
 * the only thing that distinguishes it from a fresh intake.
 */
export function resolveSleeveThreadId(): string {
  const remembered = useAssistantUiStore.getState().activeSleeveThreadId;
  if (
    remembered &&
    useAssistantStore.getState().threads.some((t) => t.id === remembered)
  ) {
    return remembered;
  }
  const threadId = useAssistantStore.getState().createThread(undefined, 'sleeve');
  useAssistantUiStore.getState().setActiveSleeveThread(threadId);
  return threadId;
}

/** Abandon the current sleeve conversation and start a fresh one — the
 *  sleeve-lane equivalent of startNewIntakeThread. */
export function startNewSleeveThread(): string {
  const threadId = useAssistantStore.getState().createThread(undefined, 'sleeve');
  useAssistantUiStore.getState().setActiveSleeveThread(threadId);
  return threadId;
}

/** Open (or resume) the intake conversation (the "help me design" front door). */
export function openAssistant(): void {
  useAssistantUiStore.getState().open(resolveIntakeThreadId());
}

/** Open (or resume) a conversation seeded from an existing library tile, so the
 *  user can refine that piece by chatting about it. */
export function openAssistantForTile(seed: AssistantSeed): void {
  const threadId = useAssistantStore.getState().createThread(seed);
  useAssistantUiStore.getState().open(threadId);
}
