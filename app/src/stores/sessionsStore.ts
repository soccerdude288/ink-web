import { create } from 'zustand';

// In-memory VIEW of the active draft's session plan — the persist layer moved
// to stores/draftsStore.ts (lib/draftBinding.ts loads the active draft in and
// writes every edit through). Public API unchanged.

// A planned tattoo sitting. layerIds reference designStore layers; a layer can
// belong to at most one session (assigning it elsewhere moves it).
export type SessionPlan = {
  id: string;
  phase: string;
  hours: number;
  layerIds: string[];
  color: string;
};

const PALETTE = ['#e7563a', '#6e8fd9', '#4ea672', '#d4a24a', '#b06ad9', '#3aa8c8'];

const uid = () => `sess_${Math.random().toString(36).slice(2, 9)}`;

// Sensible starter plan so a brand-new account sees a structured example
// instead of a blank screen. Layers are assigned by the user (or left empty).
// Exported: draftsStore seeds every NEW draft with a fresh-id clone of this.
export const DEFAULT_SESSIONS: SessionPlan[] = [
  { id: 's1', phase: 'outlining', hours: 5, layerIds: [], color: PALETTE[0] },
  { id: 's2', phase: 'main fills', hours: 6, layerIds: [], color: PALETTE[1] },
  { id: 's3', phase: 'background + smoke', hours: 4, layerIds: [], color: PALETTE[2] },
  { id: 's4', phase: 'touch-ups', hours: 2, layerIds: [], color: PALETTE[3] },
];

type SessionsState = {
  sessions: SessionPlan[];
  rate: number;
  setRate: (n: number) => void;
  addSession: () => void;
  removeSession: (id: string) => void;
  updateSession: (id: string, patch: Partial<Pick<SessionPlan, 'phase' | 'hours'>>) => void;
  // Assign a layer to a session, removing it from any other session first so a
  // layer is only ever planned once.
  assignLayer: (sessionId: string, layerId: string) => void;
  unassignLayer: (sessionId: string, layerId: string) => void;
};

export const useSessionsStore = create<SessionsState>()((set) => ({
  sessions: DEFAULT_SESSIONS,
  rate: 180,
  setRate: (rate) => set({ rate: Math.max(0, rate) }),
  addSession: () =>
    set((s) => ({
      sessions: [
        ...s.sessions,
        {
          id: uid(),
          phase: 'new session',
          hours: 2,
          layerIds: [],
          color: PALETTE[s.sessions.length % PALETTE.length],
        },
      ],
    })),
  removeSession: (id) =>
    set((s) => ({ sessions: s.sessions.filter((x) => x.id !== id) })),
  updateSession: (id, patch) =>
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, ...patch } : x)),
    })),
  assignLayer: (sessionId, layerId) =>
    set((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === sessionId
          ? { ...x, layerIds: [...new Set([...x.layerIds, layerId])] }
          : { ...x, layerIds: x.layerIds.filter((l) => l !== layerId) },
      ),
    })),
  unassignLayer: (sessionId, layerId) =>
    set((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === sessionId
          ? { ...x, layerIds: x.layerIds.filter((l) => l !== layerId) }
          : x,
      ),
    })),
}));
