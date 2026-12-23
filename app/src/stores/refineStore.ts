import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { namespacedLocalStorage } from '../lib/storage/namespacedStorage';

/**
 * Conversational "refine" threads. Each thread is anchored to a library tile and
 * holds an ordered tree of turns: the seed image (root) plus every refinement
 * the user asked for. A turn's image is sent back to the image-conditioned edits
 * endpoint as the source for the *next* turn, so refinements compound.
 *
 * Like libraryStore, this is persisted per-account AND mirrored into the synced
 * server doc (see stateSync) so a thread the user starts on their phone shows up
 * on their laptop. The PNG bytes live on the server under flashStore (the same
 * /api/blob/:id store the library uses); here we keep only metadata + blob ids.
 *
 * Lineage: each turn has a `parentId` (null for the root). The current view is
 * the path from the root down to `thread.activeTurnId`. Generating a turn while
 * an earlier turn is active creates a *branch* (a sibling), so the same starting
 * point can be taken in multiple directions.
 */
export type RefineTurn = {
  id: string;
  threadId: string;
  /** Parent turn this one was refined from. null marks the seed/root turn. */
  parentId: string | null;
  /** The instruction that produced THIS turn's image. '' for the seed. */
  instruction: string;
  /** Blob id of this turn's image (a flash blob, resolved via loadImageBlob). */
  imageBlobId: string;
  widthCm: number;
  heightCm: number;
  /** Fallback preview colour while the blob loads. */
  swatch: string;
  style?: string;
  provider?: string;
  createdAt: number;
};

export type RefineThread = {
  id: string;
  /** Short label derived from the seed tile's prompt. */
  title: string;
  /** Library tile this thread was seeded from — re-opening it reuses the thread. */
  seedTileId: string;
  rootTurnId: string;
  /** The turn the composer currently appends to (drives the visible path). */
  activeTurnId: string;
  createdAt: number;
  updatedAt: number;
};

/** Minimal seed shape a tile must provide to start a thread. */
export type RefineSeed = {
  tileId: string;
  imageBlobId: string;
  widthCm: number;
  heightCm: number;
  swatch: string;
  prompt?: string;
  style?: string;
  provider?: string;
};

const uid = (p: string) => `${p}_${Math.random().toString(36).slice(2, 10)}`;

function seedTitle(prompt?: string): string {
  const t = (prompt ?? '').trim();
  if (!t) return 'refine';
  return t.length > 48 ? `${t.slice(0, 47)}…` : t;
}

type RefineState = {
  threads: RefineThread[];
  turns: RefineTurn[];
  /** Create a thread seeded from a tile (or return the existing one). Returns id. */
  createThread: (seed: RefineSeed) => string;
  /** Append a refined turn and make it the active tip. */
  addTurn: (turn: RefineTurn) => void;
  /** Switch which turn the composer appends to (branch navigation). */
  setActiveTurn: (threadId: string, turnId: string) => void;
  /** Drop a thread and all its turns (their result blobs get GC'd next load). */
  removeThread: (threadId: string) => void;
  clear: () => void;
};

export const useRefineStore = create<RefineState>()(
  persist(
    (set, get) => ({
      threads: [],
      turns: [],
      createThread: (seed) => {
        // One thread per seed tile — re-opening a tile resumes its conversation.
        const existing = get().threads.find((t) => t.seedTileId === seed.tileId);
        if (existing) return existing.id;

        const threadId = uid('thr');
        const rootId = uid('turn');
        const now = Date.now();
        const root: RefineTurn = {
          id: rootId,
          threadId,
          parentId: null,
          instruction: '',
          imageBlobId: seed.imageBlobId,
          widthCm: seed.widthCm,
          heightCm: seed.heightCm,
          swatch: seed.swatch,
          style: seed.style,
          provider: seed.provider,
          createdAt: now,
        };
        const thread: RefineThread = {
          id: threadId,
          title: seedTitle(seed.prompt),
          seedTileId: seed.tileId,
          rootTurnId: rootId,
          activeTurnId: rootId,
          createdAt: now,
          updatedAt: now,
        };
        set((s) => ({
          threads: [thread, ...s.threads],
          turns: [root, ...s.turns],
        }));
        return threadId;
      },
      addTurn: (turn) =>
        set((s) => ({
          turns: [turn, ...s.turns],
          threads: s.threads.map((t) =>
            t.id === turn.threadId
              ? { ...t, activeTurnId: turn.id, updatedAt: Date.now() }
              : t,
          ),
        })),
      setActiveTurn: (threadId, turnId) =>
        set((s) => ({
          threads: s.threads.map((t) =>
            t.id === threadId ? { ...t, activeTurnId: turnId } : t,
          ),
        })),
      removeThread: (threadId) =>
        set((s) => ({
          threads: s.threads.filter((t) => t.id !== threadId),
          turns: s.turns.filter((t) => t.threadId !== threadId),
        })),
      clear: () => set({ threads: [], turns: [] }),
    }),
    {
      name: 'ink.refine',
      storage: namespacedLocalStorage(),
      skipHydration: true,
    },
  ),
);

/**
 * Walk the active path: root → … → activeTurnId, in display order. Pure helper
 * (no store subscription) so callers can derive it from a snapshot.
 */
export function activePath(
  turns: RefineTurn[],
  thread: RefineThread,
): RefineTurn[] {
  const byId = new Map(turns.map((t) => [t.id, t]));
  const out: RefineTurn[] = [];
  let cur = byId.get(thread.activeTurnId) ?? byId.get(thread.rootTurnId);
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    out.push(cur);
    seen.add(cur.id);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return out.reverse();
}

/** Siblings of a turn (same parent within the same thread), oldest-first. */
export function siblingTurns(turns: RefineTurn[], turn: RefineTurn): RefineTurn[] {
  return turns
    .filter((t) => t.threadId === turn.threadId && t.parentId === turn.parentId)
    .sort((a, b) => a.createdAt - b.createdAt);
}
