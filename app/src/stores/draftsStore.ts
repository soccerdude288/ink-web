import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { Arm, BodyRegion, Layer, Side, Tool } from '../lib/types';
import { namespacedLocalStorage } from '../lib/storage/namespacedStorage';
import { DEFAULT_ARM } from '../lib/arm';
import { DEFAULT_SESSIONS, type SessionPlan } from './sessionsStore';
import { useAccountStore } from './accountStore';
import { toast } from './toastStore';
import { useSleevePlanStore } from './sleevePlanStore';

/**
 * Multi-draft source of truth. Every "draft" is a complete, self-contained
 * sleeve plan — its own arm measurements, design layers, and session plan.
 * The legacy armStore/designStore/sessionsStore are now in-memory VIEWS of the
 * active draft (lib/draftBinding.ts wires the two directions); this store is
 * what persists locally (`${ns}:ink.drafts`) and what stateSync serializes to
 * the server as wire v2.
 */

/** The designStore fields that belong to a draft (persist-partialize shape —
 *  history stays in-memory in the view store and is never stored here). */
export type DraftDesign = {
  layers: Layer[];
  selectedId: string | null;
  activeRegion: BodyRegion;
  tool: Tool;
  showGrid: boolean;
  snapToGrid: boolean;
  zoom: number;
};

export type DraftSessions = {
  sessions: SessionPlan[];
  rate: number;
};

export type Draft = {
  /** `draft_<base36>`; the deterministic 'draft_main' for migrated v1 docs. */
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  /** Per-draft monotonic edit counter — the CAS token collab PUTs If-Match on. */
  rev: number;
  /** Handle of whoever wrote the last edit (collab attribution). Absent when
   *  the editor has no claimed handle. */
  lastEditedBy?: string;
  /** Draft id (or 'shared:<owner>/<id>' for collab forks) this was copied from. */
  forkedFrom?: string;
  arm: Arm;
  design: DraftDesign;
  sessions: DraftSessions;
};

/** A draft someone else shared with this account (from GET /api/shares/in).
 *  Memory-only — foreign draft metadata is re-fetched per session, never
 *  persisted to this device (see security invariants). */
export type SharedDraftRef = {
  ownerHandle: string;
  draftId: string;
  draftName: string;
  role: 'view' | 'edit';
  /** Owner deleted the draft; the grant lingers until the grantee dismisses. */
  tombstone?: boolean;
};

/** Soft cap — client-enforced; the account doc is one blob, so unbounded
 *  drafts would balloon every sync round-trip. */
export const MAX_DRAFTS = 12;
/** Deterministic id v1 docs migrate into — both devices of a two-device race
 *  wrap identically and converge instead of duplicating drafts. */
export const MAIN_DRAFT_ID = 'draft_main';

const draftUid = () => `draft_${Math.random().toString(36).slice(2, 10)}`;

export const BLANK_DESIGN: DraftDesign = {
  layers: [],
  selectedId: null,
  activeRegion: 'arm',
  tool: 'select',
  showGrid: true,
  snapToGrid: true,
  zoom: 1,
};

/** DEFAULT_SESSIONS clone with fresh ids, so two drafts' session plans never
 *  share ids (all id references are intra-draft, but distinct ids keep
 *  debugging and future cross-draft moves sane). */
export function freshDefaultSessions(): SessionPlan[] {
  return DEFAULT_SESSIONS.map((s) => ({
    ...s,
    id: `sess_${Math.random().toString(36).slice(2, 9)}`,
    layerIds: [],
  }));
}

// ---------------------------------------------------------------------------
// Active-draft id: PER-DEVICE, stored at a raw localStorage key (the pattern
// ink.sampleClearNoticeShown uses) — deliberately NOT inside the persisted
// zustand envelope and NOT synced, so each device keeps its own open draft.
// ---------------------------------------------------------------------------

export function readActiveDraftRaw(): string | null {
  const ns = useAccountStore.getState().currentNs;
  if (!ns) return null;
  try {
    return localStorage.getItem(`${ns}:ink.activeDraft`);
  } catch {
    return null;
  }
}

export function writeActiveDraftRaw(id: string | null): void {
  const ns = useAccountStore.getState().currentNs;
  if (!ns) return;
  try {
    if (id) localStorage.setItem(`${ns}:ink.activeDraft`, id);
    else localStorage.removeItem(`${ns}:ink.activeDraft`);
  } catch {
    // localStorage unavailable (private mode / quota) — the fallback
    // (draftOrder[0]) still gives the next launch a sensible draft.
  }
}

type DraftsState = {
  drafts: Record<string, Draft>;
  /** Display order (creation order); ids always exist in `drafts`. */
  draftOrder: string[];
  /** Last active OWN draft — serialized as the wire-v2 legacy mirror so old
   *  bundles keep reading/writing something sensible. Synced (unlike active). */
  mirrorDraftId: string | null;
  /** Foreign drafts shared with me — memory-only (partialized out). */
  sharedWithMe: SharedDraftRef[];
  /** The OPEN foreign draft's share ref while a shared draft is active, else
   *  null. Memory-only; collabSync watches it to start/stop its channel, and
   *  the studio reads it for the read-only gate + shared-by chip. */
  foreignActive: SharedDraftRef | null;
  /** Per-device active draft id (own or foreign). Persisted via the raw key
   *  above, not the zustand envelope. */
  activeDraftId: string | null;
  /** Replace the shared-with-me list (collab pull). */
  setSharedWithMe: (refs: SharedDraftRef[]) => void;
  /** Activate a draft someone shared with me. Content arrives via the collab
   *  channel (collabSync) — never from `drafts` and never persisted locally. */
  openShared: (ref: SharedDraftRef) => void;
  /** Flag the OPEN share (and its list row) as tombstoned — the owner deleted
   *  the draft. `draftName` refreshes the display name when the 404 carried
   *  one. */
  markShareTombstone: (ownerHandle: string, draftId: string, draftName?: string | null) => void;
  /** Drop a share row locally (leave / dismiss tombstone / revoked). When it
   *  was the active draft, falls back to the first own draft. */
  removeShare: (ownerHandle: string, draftId: string) => void;
  /** Insert a server-forked shared draft as an OWN draft (fresh id,
   *  "{name} copy", rev 0). Returns the new id, or null when the cap is hit. */
  adoptForkedDraft: (draft: Draft, forkedFrom: string) => string | null;
  /** Create a blank draft. Returns its id, or null when the cap is hit. */
  createDraft: (opts: { name: string; side: Side; copyFromId?: string }) => string | null;
  renameDraft: (id: string, name: string) => void;
  /** Deep-copy a draft (layers/sessions keep their ids — all references are
   *  intra-draft). Returns the new id, or null when the cap is hit. */
  duplicateDraft: (id: string) => string | null;
  /** Delete a draft. Refuses (false) when it's the last own draft. */
  deleteDraft: (id: string) => boolean;
  setActiveDraft: (id: string) => void;
  /** Merge `patch` into a draft, bumping rev + updatedAt. The write-through
   *  binding calls this on every view-store edit. */
  touchDraft: (id: string, patch: Partial<Draft>) => void;
};

/** Most-recently-updated draft on the given side — the measurement source for
 *  a new draft (your right arm doesn't change size between sleeve ideas). */
function mostRecentBySide(drafts: Record<string, Draft>, side: Side): Draft | undefined {
  let best: Draft | undefined;
  for (const d of Object.values(drafts)) {
    if (d.arm.side !== side) continue;
    if (!best || d.updatedAt > best.updatedAt) best = d;
  }
  return best;
}

// Bumped on EVERY local sharedWithMe mutation. collabSync's shares refresh
// snapshots it before its fetch and discards the response when it moved —
// otherwise an in-flight refresh could resurrect a tombstone the user
// dismissed while the request was on the wire.
let sharesEpoch = 0;
export function getSharesEpoch(): number {
  return sharesEpoch;
}

const shareKey = (r: Pick<SharedDraftRef, 'ownerHandle' | 'draftId'>) =>
  `${r.ownerHandle}/${r.draftId}`;

export const useDraftsStore = create<DraftsState>()(
  persist(
    (set, get) => ({
      drafts: {},
      draftOrder: [],
      mirrorDraftId: null,
      sharedWithMe: [],
      foreignActive: null,
      activeDraftId: null,

      setSharedWithMe: (sharedWithMe) => {
        sharesEpoch++;
        set({ sharedWithMe });
      },

      openShared: (ref) => {
        if (ref.tombstone) return; // nothing to open — the row is a stub
        // The raw per-device key gets the collision-proof 'shared:' form so
        // the next boot can tell "the open draft was @owner's" apart from an
        // own draft with the same id (every account has a 'draft_main').
        writeActiveDraftRaw(`shared:${ref.ownerHandle}/${ref.draftId}`);
        // The mirror stays on the last OWN draft — a foreign draft is never
        // ours to serialize.
        set({ activeDraftId: ref.draftId, foreignActive: ref });
      },

      markShareTombstone: (ownerHandle, draftId, draftName) => {
        sharesEpoch++;
        set((s) => {
          const patch = (r: SharedDraftRef): SharedDraftRef => ({
            ...r,
            tombstone: true,
            draftName: draftName ?? r.draftName,
          });
          const key = shareKey({ ownerHandle, draftId });
          return {
            sharedWithMe: s.sharedWithMe.map((r) => (shareKey(r) === key ? patch(r) : r)),
            foreignActive:
              s.foreignActive && shareKey(s.foreignActive) === key
                ? patch(s.foreignActive)
                : s.foreignActive,
          };
        });
      },

      removeShare: (ownerHandle, draftId) => {
        sharesEpoch++;
        const key = shareKey({ ownerHandle, draftId });
        const s = get();
        const wasActive = !!s.foreignActive && shareKey(s.foreignActive) === key;
        set({ sharedWithMe: s.sharedWithMe.filter((r) => shareKey(r) !== key) });
        if (wasActive) {
          const own = s.mirrorDraftId && s.drafts[s.mirrorDraftId] ? s.mirrorDraftId : s.draftOrder[0];
          if (own) get().setActiveDraft(own);
          else set({ foreignActive: null, activeDraftId: null });
        }
      },

      adoptForkedDraft: (draft, forkedFrom) => {
        const { draftOrder } = get();
        if (draftOrder.length >= MAX_DRAFTS) {
          toast.error('draft limit reached');
          return null;
        }
        const now = Date.now();
        const id = draftUid();
        const copy: Draft = {
          ...structuredClone(draft),
          id,
          name: `${draft.name} copy`,
          createdAt: now,
          updatedAt: now,
          rev: 0,
          forkedFrom,
          lastEditedBy: undefined,
        };
        set((s) => ({
          drafts: { ...s.drafts, [id]: copy },
          draftOrder: [...s.draftOrder, id],
        }));
        return id;
      },

      createDraft: ({ name, side, copyFromId }) => {
        const { drafts, draftOrder } = get();
        if (draftOrder.length >= MAX_DRAFTS) {
          toast.error('draft limit reached');
          return null;
        }
        // Arm prefill: an explicit source wins; otherwise the most recent
        // same-side draft (measurements carry over); otherwise the mannequin.
        const src = copyFromId ? drafts[copyFromId] : mostRecentBySide(drafts, side);
        const now = Date.now();
        const id = draftUid();
        const draft: Draft = {
          id,
          name: name.trim() || 'untitled',
          createdAt: now,
          updatedAt: now,
          rev: 0,
          arm: { ...structuredClone(src ? src.arm : DEFAULT_ARM), side },
          design: structuredClone(BLANK_DESIGN),
          sessions: {
            sessions: freshDefaultSessions(),
            rate: src ? src.sessions.rate : 180,
          },
        };
        set((s) => ({
          drafts: { ...s.drafts, [id]: draft },
          draftOrder: [...s.draftOrder, id],
        }));
        return id;
      },

      renameDraft: (id, name) => {
        const trimmed = name.trim();
        if (!trimmed) return;
        get().touchDraft(id, { name: trimmed });
      },

      duplicateDraft: (id) => {
        const { drafts, draftOrder } = get();
        const src = drafts[id];
        if (!src) return null;
        if (draftOrder.length >= MAX_DRAFTS) {
          toast.error('draft limit reached');
          return null;
        }
        const now = Date.now();
        const copyId = draftUid();
        // Layer/session ids are kept verbatim on purpose: the only id
        // references (sessions.layerIds → design.layers) are intra-draft, so a
        // clone stays internally consistent without an id-rewrite pass.
        const copy: Draft = {
          ...structuredClone(src),
          id: copyId,
          name: `${src.name} copy`,
          createdAt: now,
          updatedAt: now,
          rev: 0,
          forkedFrom: src.id,
          lastEditedBy: undefined,
        };
        set((s) => ({
          drafts: { ...s.drafts, [copyId]: copy },
          draftOrder: [...s.draftOrder, copyId],
        }));
        return copyId;
      },

      deleteDraft: (id) => {
        const { drafts, draftOrder, activeDraftId, mirrorDraftId } = get();
        if (!drafts[id]) return false;
        if (draftOrder.length <= 1) {
          // Never let the account reach zero drafts — snapshot() always needs
          // a mirror draft to serialize for old clients.
          toast.error('you need at least one draft');
          return false;
        }
        const nextOrder = draftOrder.filter((d) => d !== id);
        const nextDrafts = { ...drafts };
        delete nextDrafts[id];
        let nextActive = activeDraftId;
        if (activeDraftId === id) {
          // Land on the most-recently-updated survivor, not just order[0].
          nextActive =
            [...nextOrder].sort(
              (a, b) => (nextDrafts[b]?.updatedAt ?? 0) - (nextDrafts[a]?.updatedAt ?? 0),
            )[0] ?? null;
          writeActiveDraftRaw(nextActive);
        }
        const nextMirror =
          mirrorDraftId === id ? (nextActive && nextDrafts[nextActive] ? nextActive : nextOrder[0] ?? null) : mirrorDraftId;
        set({
          drafts: nextDrafts,
          draftOrder: nextOrder,
          activeDraftId: nextActive,
          mirrorDraftId: nextMirror,
        });
        // Cascade: a sleeve plan is meaningless without the draft it plans.
        // A REMOTE delete (adopted via sync, which replaces the drafts map
        // wholesale rather than calling this method) is caught separately by
        // stateSync's pruneOrphans call after every apply.
        useSleevePlanStore.getState().deletePlan(id);
        return true;
      },

      setActiveDraft: (id) => {
        const { drafts, activeDraftId, foreignActive } = get();
        // Same id is NOT a no-op while a share is open: the owner's draftId
        // can equal one of ours (draft_main), and "switch to own" must still
        // close the share.
        if (activeDraftId === id && !foreignActive) return;
        writeActiveDraftRaw(id);
        // Own drafts also become the wire mirror (the legacy top-level
        // arm/design/sessions follow the last OWN draft you opened) and close
        // any open share. A foreign (shared) active draft goes through
        // openShared instead — it never moves the mirror (it isn't ours).
        if (drafts[id]) set({ activeDraftId: id, mirrorDraftId: id, foreignActive: null });
        else set({ activeDraftId: id });
      },

      touchDraft: (id, patch) =>
        set((s) => {
          const d = s.drafts[id];
          if (!d) return s;
          return {
            drafts: {
              ...s.drafts,
              [id]: { ...d, ...patch, rev: d.rev + 1, updatedAt: Date.now() },
            },
          };
        }),
    }),
    {
      name: 'ink.drafts',
      storage: namespacedLocalStorage(),
      // Deferred until the account is signed in — see AuthGate.
      skipHydration: true,
      version: 1,
      // sharedWithMe is memory-only (foreign metadata is never persisted);
      // activeDraftId lives at the raw per-device key instead.
      partialize: (s) => ({
        drafts: s.drafts,
        draftOrder: s.draftOrder,
        mirrorDraftId: s.mirrorDraftId,
      }),
      // Repair an untrusted cache: keep only object-shaped drafts, rebuild the
      // order from what actually exists, and resolve the per-device active id
      // from its raw key (fallback: first draft).
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as {
          drafts?: unknown;
          draftOrder?: unknown;
          mirrorDraftId?: unknown;
        };
        const drafts: Record<string, Draft> = {};
        if (p.drafts && typeof p.drafts === 'object') {
          for (const [id, d] of Object.entries(p.drafts as Record<string, unknown>)) {
            if (d && typeof d === 'object') drafts[id] = d as Draft;
          }
        }
        const order = Array.isArray(p.draftOrder)
          ? (p.draftOrder as unknown[]).filter((x): x is string => typeof x === 'string' && !!drafts[x])
          : [];
        for (const id of Object.keys(drafts)) if (!order.includes(id)) order.push(id);
        const mirrorDraftId =
          typeof p.mirrorDraftId === 'string' && drafts[p.mirrorDraftId]
            ? p.mirrorDraftId
            : order[0] ?? null;
        const raw = readActiveDraftRaw();
        // A raw id not in `drafts` is kept as-is — it may be a foreign
        // (shared) draft the collab channel will load.
        const activeDraftId = raw ?? order[0] ?? null;
        return { ...current, drafts, draftOrder: order, mirrorDraftId, activeDraftId };
      },
    },
  ),
);
