import { create } from 'zustand';
import { useRefineStore, type RefineSeed } from './refineStore';
import { genJobs } from './genJobsStore';

// Refine view state. `openThreadId` (which thread the full-screen modal is
// showing) is ephemeral view state — a single <RefineThreadHost> at app root
// reads it, so any tile (Flash, Library, …) can launch a thread without
// prop-drilling a modal.
//
// The per-thread maps exist because the modal UNMOUNTS on close while the work
// does not stop (a refine run is a background job in genJobsStore):
// - `drafts`   — the typed-but-unsent NEXT instruction. Component state died
//   with the modal, losing whatever the user had drafted mid-run; store-backed, it survives close/reopen.
// - `inflight` — the run currently generating for a thread. Reopening the
//   modal mid-run re-renders the pending card from this instead of showing a
//   thread that's silently "missing" its newest instruction.
// - `errors`   — the last failure. A run that dies while the modal is closed
//   used to be swallowed with the component's error state; now it surfaces on
//   reopen (and via the RunChip's error state).
//
// Deliberately NON-persisted (in-memory): all three describe or annotate a
// live run, and an in-flight fetch dies with the page anyway — rehydrating a
// "running" entry would fabricate a zombie (same reasoning as genJobsStore).

export type RefineInflight = {
  /** genJobsStore job id — cancel goes through genJobs.cancel(jobId). */
  jobId: string;
  /** The instruction being generated (renders as the pending bubble). */
  instruction: string;
  /** The turn the run branches from. */
  sourceTurnId: string;
};

type RefineUiState = {
  openThreadId: string | null;
  /** Per-thread composer drafts (threadId → typed-but-unsent instruction). */
  drafts: Record<string, string>;
  /** Per-thread in-flight run (threadId → job handle + pending instruction). */
  inflight: Record<string, RefineInflight>;
  /** Per-thread last failure (threadId → humanized message). */
  errors: Record<string, string>;
  open: (threadId: string) => void;
  close: () => void;
  setDraft: (threadId: string, text: string) => void;
  /** Record (or clear, with null) a thread's in-flight run. */
  setInflight: (threadId: string, inflight: RefineInflight | null) => void;
  /** Record (or clear, with null) a thread's last failure. */
  setError: (threadId: string, message: string | null) => void;
  /** Drop every per-thread entry for a deleted thread. */
  forgetThread: (threadId: string) => void;
};

/** Immutable single-key update for the per-thread records: set or delete. */
function withKey<V>(
  rec: Record<string, V>,
  key: string,
  value: V | null,
): Record<string, V> {
  const next = { ...rec };
  if (value === null) delete next[key];
  else next[key] = value;
  return next;
}

export const useRefineUiStore = create<RefineUiState>((set) => ({
  openThreadId: null,
  drafts: {},
  inflight: {},
  errors: {},
  open: (threadId) => set({ openThreadId: threadId }),
  close: () => set({ openThreadId: null }),
  setDraft: (threadId, text) =>
    set((s) => ({ drafts: withKey(s.drafts, threadId, text || null) })),
  setInflight: (threadId, inflight) =>
    set((s) => ({ inflight: withKey(s.inflight, threadId, inflight) })),
  setError: (threadId, message) =>
    set((s) => ({ errors: withKey(s.errors, threadId, message) })),
  forgetThread: (threadId) =>
    set((s) => ({
      drafts: withKey(s.drafts, threadId, null),
      inflight: withKey(s.inflight, threadId, null),
      errors: withKey(s.errors, threadId, null),
    })),
}));

/**
 * Open (or resume) the refine conversation for a tile. Find-or-create lives in
 * refineStore.createThread, so re-opening a tile lands back on its existing
 * thread rather than spawning duplicates.
 */
export function openRefineForTile(seed: RefineSeed): void {
  const threadId = useRefineStore.getState().createThread(seed);
  useRefineUiStore.getState().open(threadId);
}

/**
 * Remove a refine thread and everything that hangs off it: its turns (dropping
 * them un-pins their result blobs — scheduleBlobGc's keep set is built from
 * refineStore turns, so the images are collected on next load), any in-flight
 * run (cancelled through its job), and the per-thread UI state above.
 */
export function deleteRefineThread(threadId: string): void {
  const inflight = useRefineUiStore.getState().inflight[threadId];
  if (inflight) {
    // genJobs.cancel aborts the run's controller; the runner's catch sees
    // cancelRequested and treats it as a clean stop.
    genJobs.cancel(inflight.jobId);
  }
  useRefineUiStore.getState().forgetThread(threadId);
  useRefineStore.getState().removeThread(threadId);
}
