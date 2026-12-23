import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { namespacedLocalStorage } from '../lib/storage/namespacedStorage';
import type { ArtDirection, PlannedPiece, Sitting, SleevePlan } from '../lib/sleeve/types';

/**
 * "Plan my sleeve" data layer — one SleevePlan per draft, keyed by draftId.
 *
 * DELIBERATELY NOT inside Draft (see draftsStore.ts): Draft.rev is the collab
 * If-Match CAS token, and a plan mutates constantly during a generation run —
 * each piece flipping planned → generating → generated as its image lands is
 * a separate write. Ten status writes during one run would bump `rev` ten
 * times mid-run, and collabSync's optimistic-concurrency PUT would spend that
 * whole run racing itself on a token that has nothing to do with collab
 * edits. Keeping plans a sibling section (like library/refine/assistant)
 * means plan churn never touches the CAS token a shared-draft collaborator is
 * watching.
 *
 * Persisted + namespaced exactly like assistantStore: local cache for instant
 * load, mirrored into the synced account doc by stateSync (see the `plans`
 * section there) so a plan started on one device shows up on another.
 */

type SleevePlanState = {
  plans: Record<string, SleevePlan>;

  /** Create or wholesale-replace a draft's plan. The entry point after an
   *  initial plan or a re-plan model call — callers run the model's raw
   *  output through `coerceSleevePlan` themselves before calling this, so the
   *  store never has to trust it. Re-planning REPLACES rather than
   *  versions: there is exactly one live plan per draft, same as there is
   *  exactly one live design per draft. */
  setPlan: (draftId: string, plan: SleevePlan) => void;

  /** Drop a draft's plan entirely ("start over"). */
  deletePlan: (draftId: string) => void;

  /** Patch one piece: status/tileId/layerId/widthCm/heightCm/zone/order/
   *  sittingIndex/manualDrop all flow through this single generic patch
   *  rather than a setter per field — same shape as draftsStore.touchDraft
   *  and assistantStore.updateMessage. No-ops if the draft has no plan or the
   *  piece id isn't in it (a status update landing after the user deleted the
   *  plan is a lost race, not a bug). */
  updatePiece: (draftId: string, pieceId: string, patch: Partial<PlannedPiece>) => void;

  /** Drop a single piece from the plan — distinct from status 'rejected',
   *  which keeps the piece around (re-plannable, still shown crossed-out);
   *  this is the harder "remove it outright" action. */
  removePiece: (draftId: string, pieceId: string) => void;

  /** Patch the plan-wide art direction (style/fill/tone/lineWeight/preamble/
   *  styleAnchorBlobId). */
  updateArtDirection: (draftId: string, patch: Partial<ArtDirection>) => void;

  /** Patch one sitting's label/estHours by its index into `sittings`. */
  updateSitting: (
    draftId: string,
    sittingIndex: number,
    patch: Partial<Pick<Sitting, 'label' | 'estHours'>>,
  ) => void;

  /** Drop any plan whose draftId isn't in `validDraftIds`. Called by
   *  stateSync after every apply (local delete already calls `deletePlan`
   *  directly, but a REMOTE delete — adopted via a sync pull that replaces
   *  the whole drafts map — never goes through that call, so this is the
   *  backstop that keeps an orphaned plan from lingering forever). */
  pruneOrphans: (validDraftIds: string[]) => void;
};

function touchPlan(plan: SleevePlan, patch: Partial<SleevePlan>): SleevePlan {
  return { ...plan, ...patch, updatedAt: Date.now() };
}

export const useSleevePlanStore = create<SleevePlanState>()(
  persist(
    (set, get) => ({
      plans: {},

      setPlan: (draftId, plan) =>
        set((s) => ({ plans: { ...s.plans, [draftId]: plan } })),

      deletePlan: (draftId) =>
        set((s) => {
          if (!s.plans[draftId]) return s;
          const plans = { ...s.plans };
          delete plans[draftId];
          return { plans };
        }),

      updatePiece: (draftId, pieceId, patch) => {
        const plan = get().plans[draftId];
        if (!plan) return;
        if (!plan.pieces.some((p) => p.id === pieceId)) return;
        const pieces = plan.pieces.map((p) => (p.id === pieceId ? { ...p, ...patch } : p));
        set((s) => ({ plans: { ...s.plans, [draftId]: touchPlan(plan, { pieces }) } }));
      },

      removePiece: (draftId, pieceId) => {
        const plan = get().plans[draftId];
        if (!plan) return;
        const pieces = plan.pieces.filter((p) => p.id !== pieceId);
        if (pieces.length === plan.pieces.length) return; // wasn't in this plan
        set((s) => ({ plans: { ...s.plans, [draftId]: touchPlan(plan, { pieces }) } }));
      },

      updateArtDirection: (draftId, patch) => {
        const plan = get().plans[draftId];
        if (!plan) return;
        const artDirection = { ...plan.artDirection, ...patch };
        set((s) => ({ plans: { ...s.plans, [draftId]: touchPlan(plan, { artDirection }) } }));
      },

      updateSitting: (draftId, sittingIndex, patch) => {
        const plan = get().plans[draftId];
        if (!plan) return;
        if (!plan.sittings[sittingIndex]) return;
        const sittings = plan.sittings.map((s, i) =>
          i === sittingIndex ? { ...s, ...patch } : s,
        );
        set((s) => ({ plans: { ...s.plans, [draftId]: touchPlan(plan, { sittings }) } }));
      },

      pruneOrphans: (validDraftIds) => {
        const valid = new Set(validDraftIds);
        set((s) => {
          const entries = Object.entries(s.plans).filter(([draftId]) => valid.has(draftId));
          if (entries.length === Object.keys(s.plans).length) return s; // nothing dropped
          return { plans: Object.fromEntries(entries) };
        });
      },
    }),
    {
      name: 'ink.sleevePlans',
      storage: namespacedLocalStorage(),
      // Deferred until the account is signed in — see AuthGate, same as every
      // other namespaced store.
      skipHydration: true,
    },
  ),
);
