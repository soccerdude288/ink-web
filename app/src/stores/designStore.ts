import { create } from 'zustand';
import type { BodyRegion, Layer, Tool } from '../lib/types';
import { totalLengthCm } from '../lib/unwrap';
import { useArmStore } from './armStore';
import { useAccountStore } from './accountStore';
import { toast } from './toastStore';

// In-memory VIEW of the active draft's design — the persist layer moved to
// stores/draftsStore.ts (lib/draftBinding.ts loads the active draft in and
// writes every edit through). Public API — every action, window.__designStore,
// the e2e seedLayer helper — is byte-identical to the persisted era. Undo
// history stays here (per-session, per-draft; cleared on draft switch).


const uid = () => Math.random().toString(36).slice(2, 10);

// Normalize an angle to (-180, +180] so wrapping/duplication math stays sane.
const normAngle = (deg: number): number => {
  let a = deg;
  while (a > 180) a -= 360;
  while (a <= -180) a += 360;
  return a;
};

// The app used to seed three demo layers (SAMPLE_LAYERS) so a first-run canvas
// wasn't empty. That's gone — a new account now starts with a genuinely blank
// arm — but those samples still live in v3 localStorage caches AND in server
// state blobs, so we keep their names to recognize and strip them on the way
// in. Matching is name-based on purpose: sample ids were random per device, but
// the names were constants, and a user layer can only collide if it's BOTH
// image-less and named exactly like a sample (vanishingly unlikely; an
// AI-generated piece always carries imageBlobId and is never touched).
const SAMPLE_NAMES = new Set(['peony · shoulder', 'koi · bicep', 'wave · forearm']);

/** Drop the legacy seeded demo layers from a persisted/synced layer list.
 *  Image-backed layers are never stripped, whatever their name. */
export function stripSampleLayers(layers: Layer[]): Layer[] {
  return layers.filter((l) => l.imageBlobId || !SAMPLE_NAMES.has(l.name));
}

/**
 * Tell the user their old sample pieces were cleared — once per account, ever.
 * Both cleanup paths call this (persist migrate for the local cache, stateSync
 * applyState for the server blob) and either may fire first or repeatedly
 * (every poll until the cleaned list is pushed back), so the "already told
 * them" flag lives in localStorage, namespaced per account.
 */
export function notifySamplesCleared(): void {
  const ns = useAccountStore.getState().currentNs;
  const key = `${ns ?? 'anon'}:ink.sampleClearNoticeShown`;
  try {
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, '1');
  } catch {
    // localStorage unavailable (private mode / quota) — still toast; worst
    // case the notice repeats next launch, which beats never telling them.
  }
  toast.info('cleared the sample pieces — this arm is all yours');
}

type Snapshot = { layers: Layer[]; selectedId: string | null };

const HISTORY_CAP = 50;

type DesignState = {
  layers: Layer[];
  selectedId: string | null;
  // Which body surface Studio is currently editing. New layers (and Flash
  // placements) are stamped with this region; each 3D surface only shows the
  // layers whose effective region matches.
  activeRegion: BodyRegion;
  tool: Tool;
  showGrid: boolean;
  snapToGrid: boolean;
  zoom: number;
  past: Snapshot[];
  future: Snapshot[];
  setActiveRegion: (r: BodyRegion) => void;
  setTool: (t: Tool) => void;
  toggleGrid: () => void;
  toggleSnap: () => void;
  setZoom: (z: number) => void;
  select: (id: string | null) => void;
  addLayer: (l?: Partial<Layer>) => string;
  updateLayer: (id: string, patch: Partial<Layer>) => void;
  // Snapshot current state to history without mutating. Call once at the
  // start of a direct-manipulation interaction (drag, resize, rotate) so
  // the live updates that follow collapse to a single undo entry.
  beginInteraction: () => void;
  // Patch a layer WITHOUT pushing history. Use during drag/resize/rotate
  // after beginInteraction(); commit-on-blur for keyboard inputs uses the
  // history-pushing updateLayer instead.
  updateLayerLive: (id: string, patch: Partial<Layer>) => void;
  removeLayer: (id: string) => void;
  duplicateLayer: (id: string) => void;
  sendBack: (id: string) => void;
  bringForward: (id: string) => void;
  reorder: (fromId: string, toId: string) => void;
  toggleLayerVisibility: (id: string) => void;
  /** Repoint every layer using `fromBlobId` at `toBlobId`. Used by the library's
   *  background remove/restore toggle so already-placed pieces update too. */
  retargetLayerBlobs: (fromBlobId: string, toBlobId: string) => void;
  toggleLayerLock: (id: string) => void;
  undo: () => void;
  redo: () => void;
};

const palette = ['#e7563a', '#6e8fd9', '#4ea672', '#d4a24a', '#b06ad9', '#3aa8c8'];

export const useDesignStore = create<DesignState>()(
  (set, get) => {
      // Snapshot current layers + selection into `past` (cap HISTORY_CAP)
      // and clear `future`. Called from every mutating action.
      const pushHistory = () => {
        const { layers, selectedId, past } = get();
        const snap: Snapshot = { layers, selectedId };
        const next = past.length >= HISTORY_CAP
          ? [...past.slice(past.length - HISTORY_CAP + 1), snap]
          : [...past, snap];
        set({ past: next, future: [] });
      };

      return {
        // Blank slate — no seeded demo layers. The first thing on a new
        // user's arm should be THEIR first piece.
        layers: [],
        selectedId: null,
        activeRegion: 'arm',
        tool: 'select',
        showGrid: true,
        snapToGrid: true,
        zoom: 1,
        past: [],
        future: [],
        // Switching surface also clears selection — the selected layer lives
        // on the OTHER surface now and would otherwise paint a stale outline.
        setActiveRegion: (activeRegion) => set({ activeRegion, selectedId: null }),
        setTool: (tool) => set({ tool }),
        toggleGrid: () => set((s) => ({ showGrid: !s.showGrid })),
        toggleSnap: () => set((s) => ({ snapToGrid: !s.snapToGrid })),
        setZoom: (zoom) => set({ zoom }),
        select: (selectedId) => set({ selectedId }),
        addLayer: (l) => {
          pushHistory();
          const id = uid();
          const layer: Layer = {
            id,
            // Stamp the surface this layer lands on. An explicit region wins
            // (callers rarely pass one); otherwise it inherits the surface
            // Studio is currently showing so Flash placements + the "add"
            // button drop onto the active body region.
            region: l?.region ?? get().activeRegion,
            name: l?.name ?? `piece · ${get().layers.length + 1}`,
            angleDeg: l?.angleDeg ?? 0,
            y: l?.y ?? 6,
            widthCm: l?.widthCm ?? 8,
            heightCm: l?.heightCm ?? 8,
            rotation: l?.rotation ?? 0,
            wrapCorrection: l?.wrapCorrection ?? 0.6,
            opacity: l?.opacity ?? 1,
            fillMode: l?.fillMode ?? 'blackwork',
            locked: false,
            hidden: false,
            swatch: l?.swatch ?? palette[get().layers.length % palette.length],
            imageBlobId: l?.imageBlobId,
          };
          set((s) => ({ layers: [layer, ...s.layers], selectedId: id }));
          return id;
        },
        updateLayer: (id, patch) => {
          pushHistory();
          set((s) => ({
            layers: s.layers.map((l) => (l.id === id ? { ...l, ...patch } : l)),
          }));
        },
        beginInteraction: () => {
          pushHistory();
        },
        updateLayerLive: (id, patch) => {
          set((s) => ({
            layers: s.layers.map((l) => (l.id === id ? { ...l, ...patch } : l)),
          }));
        },
        removeLayer: (id) => {
          pushHistory();
          set((s) => ({
            layers: s.layers.filter((l) => l.id !== id),
            selectedId: s.selectedId === id ? null : s.selectedId,
          }));
        },
        duplicateLayer: (id) => {
          const src = get().layers.find((l) => l.id === id);
          if (!src) return;
          pushHistory();
          // Offset the clone slightly so it's visible: ~5° around the arm and
          // ~1 cm down. Y is clamped so the clone's top fits inside the arm;
          // angleDeg wraps freely (-180, +180].
          const arm = useArmStore.getState().arm;
          const armLen = totalLengthCm(arm);
          const ny = Math.max(0, Math.min(src.y + 1, Math.max(0, armLen - src.heightCm)));
          const copy: Layer = {
            ...src,
            id: uid(),
            angleDeg: normAngle(src.angleDeg + 5),
            y: ny,
            name: `${src.name} copy`,
          };
          set((s) => ({ layers: [copy, ...s.layers], selectedId: copy.id }));
        },
        sendBack: (id) => {
          pushHistory();
          set((s) => {
            const layers = [...s.layers];
            const i = layers.findIndex((l) => l.id === id);
            if (i < 0 || i === layers.length - 1) return s;
            const [l] = layers.splice(i, 1);
            layers.push(l);
            return { layers };
          });
        },
        bringForward: (id) => {
          pushHistory();
          set((s) => {
            const layers = [...s.layers];
            const i = layers.findIndex((l) => l.id === id);
            if (i <= 0) return s;
            const [l] = layers.splice(i, 1);
            layers.unshift(l);
            return { layers };
          });
        },
        reorder: (fromId, toId) => {
          pushHistory();
          set((s) => {
            const layers = [...s.layers];
            const fi = layers.findIndex((l) => l.id === fromId);
            const ti = layers.findIndex((l) => l.id === toId);
            if (fi < 0 || ti < 0) return s;
            const [l] = layers.splice(fi, 1);
            layers.splice(ti, 0, l);
            return { layers };
          });
        },
        toggleLayerVisibility: (id) => {
          // Visibility toggles don't push history — treat like UI state.
          set((s) => ({
            layers: s.layers.map((l) =>
              l.id === id ? { ...l, hidden: !l.hidden } : l,
            ),
          }));
        },
        retargetLayerBlobs: (fromBlobId, toBlobId) => {
          // No history push: this rides along with the library's background
          // toggle, which has its own restore path — a studio undo that
          // half-reverted the swap would strand tile and layers on different
          // variants.
          set((s) => ({
            layers: s.layers.map((l) =>
              l.imageBlobId === fromBlobId ? { ...l, imageBlobId: toBlobId } : l,
            ),
          }));
        },
        toggleLayerLock: (id) => {
          // Lock toggles don't push history either.
          set((s) => ({
            layers: s.layers.map((l) =>
              l.id === id ? { ...l, locked: !l.locked } : l,
            ),
          }));
        },
        undo: () => {
          const { past, future, layers, selectedId } = get();
          if (past.length === 0) return;
          const prev = past[past.length - 1];
          set({
            past: past.slice(0, -1),
            future: [...future, { layers, selectedId }],
            layers: prev.layers,
            selectedId: prev.selectedId,
          });
        },
        redo: () => {
          const { past, future, layers, selectedId } = get();
          if (future.length === 0) return;
          const next = future[future.length - 1];
          set({
            future: future.slice(0, -1),
            past: [...past, { layers, selectedId }],
            layers: next.layers,
            selectedId: next.selectedId,
          });
        },
      };
    },
);
