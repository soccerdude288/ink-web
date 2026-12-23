// Lightweight, NON-persisted store for the save/sync indicator. stateSync.ts
// drives it; the header reads it so the user always knows whether their work
// has reached the server (the review flagged that persistence was fully
// implicit with no signal). Deliberately session-only — there's nothing worth
// persisting about "are we currently saving".
//
// Two channels since collab landed:
//   - the flat fields = the OWN-account channel (stateSync.ts), unchanged;
//   - `collab` = the shared-draft channel (lib/collabSync.ts). The header
//     picks whichever channel matches the active draft (collab when a foreign
//     draft is open, account otherwise) — see AppShell's SyncIndicator.

import { create } from 'zustand';

export type SyncPhase = 'idle' | 'saving' | 'saved' | 'error' | 'conflict';

/** Status of the collab (shared-draft) channel. `lastEditor` /
 *  `remoteUpdatedAt` also power the header attribution chip
 *  ("last edit by @handle · Xm ago") while a foreign draft is open. */
export type CollabStatus = {
  phase: SyncPhase;
  /** Short human message for the error/conflict phases. */
  message: string | null;
  /** Epoch ms of the last successful collab push, or null. */
  lastSavedAt: number | null;
  /** Handle of whoever wrote the shared draft's last edit (server-stamped). */
  lastEditor: string | null;
  /** The shared draft's updatedAt as last seen on the wire. */
  remoteUpdatedAt: number | null;
};

const COLLAB_INITIAL: CollabStatus = {
  phase: 'idle',
  message: null,
  lastSavedAt: null,
  lastEditor: null,
  remoteUpdatedAt: null,
};

type SyncStatusState = {
  phase: SyncPhase;
  /** Epoch ms of the last successful push, or null. */
  lastSavedAt: number | null;
  /** Short human message for the error/conflict phases. */
  message: string | null;
  setPhase: (phase: SyncPhase, message?: string | null) => void;
  markSaved: (at: number) => void;
  /** The collab channel's status — reset whenever the channel restarts. */
  collab: CollabStatus;
  setCollabPhase: (phase: SyncPhase, message?: string | null) => void;
  markCollabSaved: (at: number) => void;
  /** Attribution metadata from a collab pull/push (partial merge). */
  setCollabInfo: (info: { lastEditor?: string | null; remoteUpdatedAt?: number | null }) => void;
  resetCollab: () => void;
};

export const useSyncStatus = create<SyncStatusState>((set) => ({
  phase: 'idle',
  lastSavedAt: null,
  message: null,
  setPhase: (phase, message = null) => set({ phase, message }),
  markSaved: (at) => set({ phase: 'saved', lastSavedAt: at, message: null }),

  collab: COLLAB_INITIAL,
  setCollabPhase: (phase, message = null) =>
    set((s) => ({ collab: { ...s.collab, phase, message } })),
  markCollabSaved: (at) =>
    set((s) => ({ collab: { ...s.collab, phase: 'saved', lastSavedAt: at, message: null } })),
  setCollabInfo: (info) => set((s) => ({ collab: { ...s.collab, ...info } })),
  resetCollab: () => set({ collab: COLLAB_INITIAL }),
}));
