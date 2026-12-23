// Two-way glue between the drafts store (persisted source of truth) and the
// three in-memory view stores (arm/design/sessions) that the whole UI and the
// e2e helpers keep talking to unmodified.
//
//   view stores ──(subscribe, write-through)──▶ drafts[activeDraftId]
//   drafts[active] ──(applyDraftToViews)──▶ view stores   (switch / adopt)
//
// The write-through is SYNCHRONOUS inside the view store's setState fan-out,
// so a snapshot() of the drafts map is never behind the screen — switching
// drafts needs no flush. `applyingDraft` guards the reverse direction from
// echoing back as a rev bump.

import { useArmStore } from '../stores/armStore';
import { useDesignStore, stripSampleLayers, notifySamplesCleared } from '../stores/designStore';
import { useSessionsStore, type SessionPlan } from '../stores/sessionsStore';
import { useAccountStore } from '../stores/accountStore';
import {
  useDraftsStore,
  readActiveDraftRaw,
  writeActiveDraftRaw,
  MAIN_DRAFT_ID,
  type Draft,
  type DraftDesign,
  type DraftSessions,
} from '../stores/draftsStore';
import { coerceArm, isValidArm } from './arm';
import type { Arm } from './types';

// True while applyDraftToViews is mid-setState, so the view-store subscribers
// don't write the incoming draft straight back (rev bump + push echo).
let applyingDraft = false;

/** The active draft's editable content, as read live from the view stores. */
export type DraftContent = { arm: Arm; design: DraftDesign; sessions: DraftSessions };

// When the ACTIVE draft is foreign (shared with us), edits must go to the
// collab channel — never into our own drafts{} / account doc. collabSync
// registers itself here; until then foreign edits are dropped on the
// floor (foreign drafts can't be opened before then anyway).
let foreignSink: ((draftId: string, content: DraftContent) => void) | null = null;
export function setForeignDraftSink(fn: ((draftId: string, content: DraftContent) => void) | null): void {
  foreignSink = fn;
}

/** Own handle for edit attribution. Undefined (→ lastEditedBy
 *  omitted) until the account claims a handle. */
function ownHandle(): string | undefined {
  const s = useAccountStore.getState() as { handle?: string | null };
  return typeof s.handle === 'string' && s.handle ? s.handle : undefined;
}

function readViewContent(): DraftContent {
  const d = useDesignStore.getState();
  const sess = useSessionsStore.getState();
  return {
    arm: useArmStore.getState().arm,
    // Same field set designStore used to persist — history stays in-memory.
    design: {
      layers: d.layers,
      selectedId: d.selectedId,
      activeRegion: d.activeRegion,
      tool: d.tool,
      showGrid: d.showGrid,
      snapToGrid: d.snapToGrid,
      zoom: d.zoom,
    },
    sessions: { sessions: sess.sessions, rate: sess.rate },
  };
}

/** Reference-equality check against the stored draft: the write-through stores
 *  the very same objects the views hold, so `===` is exact and lets us skip
 *  no-content fires (e.g. designStore history pushes from beginInteraction). */
function sameContent(d: Draft, c: DraftContent): boolean {
  return (
    d.arm === c.arm &&
    d.design.layers === c.design.layers &&
    d.design.selectedId === c.design.selectedId &&
    d.design.activeRegion === c.design.activeRegion &&
    d.design.tool === c.design.tool &&
    d.design.showGrid === c.design.showGrid &&
    d.design.snapToGrid === c.design.snapToGrid &&
    d.design.zoom === c.design.zoom &&
    d.sessions.sessions === c.sessions.sessions &&
    d.sessions.rate === c.sessions.rate
  );
}

/**
 * Mirror the active OWN draft back to the pre-drafts localStorage keys, in the
 * exact zustand-persist envelope shape each store used to write. An old-bundle
 * tab on the same device rehydrates CURRENT data instead of a stale cache.
 * Sunset with the wire mirror (release N+2).
 */
function mirrorLegacyKeys(c: DraftContent): void {
  const ns = useAccountStore.getState().currentNs;
  if (!ns) return;
  try {
    localStorage.setItem(`${ns}:ink.arm`, JSON.stringify({ state: { arm: c.arm }, version: 0 }));
    // version 4 = designStore's current persist version, so the old bundle's
    // migrate callback passes it through untouched.
    localStorage.setItem(`${ns}:ink.design`, JSON.stringify({ state: c.design, version: 4 }));
    localStorage.setItem(`${ns}:ink.sessions`, JSON.stringify({ state: c.sessions, version: 0 }));
  } catch {
    // Quota / private mode — the mirror is best-effort compat, never critical.
  }
}

/** View-store change → write through into the active draft (or the collab
 *  sink when the active draft is foreign). */
function writeThrough(): void {
  if (applyingDraft) return;
  const ds = useDraftsStore.getState();
  const activeId = ds.activeDraftId;
  if (!activeId) return;
  const content = readViewContent();
  // Foreign-first discriminator: foreignActive is authoritative, NOT map
  // membership — the owner's draftId can collide with one of our own ids
  // (every account has a deterministic 'draft_main'), and a collision must
  // not leak foreign content into our own draft.
  if (ds.foreignActive && ds.foreignActive.draftId === activeId) {
    // Route to collabSync; NEVER into drafts{}, which would persist someone
    // else's content into our account doc. View role writes nothing at all
    // (belt and braces — the read-only UI shouldn't produce edits at all).
    if (ds.foreignActive.role === 'view') return;
    foreignSink?.(activeId, content);
    return;
  }
  const own = ds.drafts[activeId];
  if (!own) return; // unresolved id (boot transient) — nowhere safe to write
  if (sameContent(own, content)) return;
  ds.touchDraft(activeId, {
    arm: content.arm,
    design: content.design,
    sessions: content.sessions,
    // undefined (no claimed handle) serializes away — "omit if null".
    lastEditedBy: ownHandle(),
  });
  mirrorLegacyKeys(content);
}

// True while collabSync is applying a FOREIGN draft — distinguishes its calls
// from own-draft applies when the ids collide (see writeThrough).
let applyingForeign = false;

/** collabSync's entry point: apply a foreign draft's content to the views.
 *  Never mirrors to legacy localStorage keys, even on an id collision. */
export function applyForeignDraftToViews(draft: Draft): void {
  applyingForeign = true;
  try {
    applyDraftToViews(draft);
  } finally {
    applyingForeign = false;
  }
}

/**
 * Load a draft into the three view stores (draft switch, server adopt, collab
 * pull). Undo history is per-draft-session and always starts empty.
 */
export function applyDraftToViews(draft: Draft): void {
  // While a foreign draft owns the views, ONLY the collab channel may write
  // them — an account-poll adopt of an own draft whose id collides with the
  // open share must not clobber (or worse, later push over) the shared
  // content. The drafts map itself was already updated by the caller; the
  // on-screen content simply stays the shared draft's.
  if (!applyingForeign && useDraftsStore.getState().foreignActive) return;
  applyingDraft = true;
  try {
    // Coerce defensively — drafts can arrive from the server/collab wire —
    // but keep the SAME object when it's already valid: sameContent() relies
    // on reference equality to skip no-op write-throughs, and coerceArm
    // always constructs a fresh object.
    useArmStore.setState({ arm: isValidArm(draft.arm) ? draft.arm : coerceArm(draft.arm) });
    useDesignStore.setState({
      layers: draft.design.layers,
      selectedId: draft.design.selectedId,
      activeRegion: draft.design.activeRegion ?? 'arm',
      tool: draft.design.tool ?? 'select',
      showGrid: draft.design.showGrid ?? true,
      snapToGrid: draft.design.snapToGrid ?? true,
      zoom: draft.design.zoom ?? 1,
      past: [],
      future: [],
    });
    useSessionsStore.setState({
      sessions: draft.sessions.sessions,
      rate: draft.sessions.rate,
    });
  } finally {
    applyingDraft = false;
  }
  // Keep the old-bundle mirror current on switch/adopt too (own drafts only) —
  // otherwise a same-device legacy tab would rehydrate the PREVIOUS draft.
  // Never for a foreign draft, even when its id collides with an own one:
  // foreign content must not reach localStorage.
  if (!applyingForeign && useDraftsStore.getState().drafts[draft.id]) {
    mirrorLegacyKeys({ arm: draft.arm, design: draft.design, sessions: draft.sessions });
  }
}

/**
 * One-time fold of the pre-drafts localStorage caches (`ink.arm` /
 * `ink.design` / `ink.sessions`) into the deterministic 'draft_main'. Runs
 * only when the drafts cache is empty AND at least one legacy key exists.
 * Legacy keys are deliberately NOT deleted — mirrorLegacyKeys keeps them
 * current until sunset.
 */
export function migrateLegacyLocal(ns: string): void {
  if (useDraftsStore.getState().draftOrder.length > 0) return;
  let rawArm: string | null;
  let rawDesign: string | null;
  let rawSessions: string | null;
  try {
    rawArm = localStorage.getItem(`${ns}:ink.arm`);
    rawDesign = localStorage.getItem(`${ns}:ink.design`);
    rawSessions = localStorage.getItem(`${ns}:ink.sessions`);
  } catch {
    return;
  }
  if (!rawArm && !rawDesign && !rawSessions) return;

  const parseEnvelope = (raw: string | null): { state?: unknown; version?: number } | null => {
    if (!raw) return null;
    try {
      const j = JSON.parse(raw) as unknown;
      return j && typeof j === 'object' ? (j as { state?: unknown; version?: number }) : null;
    } catch {
      return null;
    }
  };

  const armEnv = parseEnvelope(rawArm);
  const arm = coerceArm((armEnv?.state as { arm?: unknown } | undefined)?.arm);

  // Design: re-apply designStore's v4 migrate rules — version<=2 caches held
  // pre-angle shapes (layer.x / null angleDeg) and are dropped to blank;
  // v3/v4 caches are structurally fine, minus the seeded demo layers.
  let design: DraftDesign = {
    layers: [],
    selectedId: null,
    activeRegion: 'arm',
    tool: 'select',
    showGrid: true,
    snapToGrid: true,
    zoom: 1,
  };
  const designEnv = parseEnvelope(rawDesign);
  if (designEnv && (designEnv.version ?? 0) > 2 && designEnv.state && typeof designEnv.state === 'object') {
    const p = designEnv.state as Partial<DraftDesign>;
    const rawLayers = Array.isArray(p.layers) ? p.layers : [];
    const layers = stripSampleLayers(rawLayers);
    if (layers.length !== rawLayers.length) notifySamplesCleared();
    design = {
      layers,
      selectedId:
        p.selectedId && layers.some((l) => l.id === p.selectedId) ? p.selectedId : null,
      activeRegion: p.activeRegion ?? 'arm',
      tool: p.tool ?? 'select',
      showGrid: p.showGrid ?? true,
      snapToGrid: p.snapToGrid ?? true,
      zoom: p.zoom ?? 1,
    };
  }

  const sessionsEnv = parseEnvelope(rawSessions);
  const sEnv = (sessionsEnv?.state ?? {}) as Partial<DraftSessions>;
  const sessions: DraftSessions = Array.isArray(sEnv.sessions)
    ? {
        sessions: sEnv.sessions as SessionPlan[],
        rate: typeof sEnv.rate === 'number' ? sEnv.rate : 180,
      }
    : { sessions: useSessionsStore.getState().sessions, rate: useSessionsStore.getState().rate };

  const now = Date.now();
  const draft: Draft = {
    id: MAIN_DRAFT_ID,
    name: `${arm.side} sleeve`,
    createdAt: now,
    updatedAt: now,
    rev: 0,
    arm,
    design,
    sessions,
  };
  useDraftsStore.setState({
    drafts: { [MAIN_DRAFT_ID]: draft },
    draftOrder: [MAIN_DRAFT_ID],
    mirrorDraftId: MAIN_DRAFT_ID,
    activeDraftId: MAIN_DRAFT_ID,
  });
  writeActiveDraftRaw(MAIN_DRAFT_ID);
}

// A foreign (shared) draft that was active when the app last closed gets
// displaced to draftOrder[0] at boot (sharedWithMe is empty until the shares
// pull). Remember the displaced id so collabSync can re-open the share once
// the incoming-shares list has loaded.
let displacedForeignActiveId: string | null = null;
export function takeDisplacedForeignActiveId(): string | null {
  const id = displacedForeignActiveId;
  displacedForeignActiveId = null;
  return id;
}

/**
 * Guarantee the account has at least one OWN draft, a resolved active id, and
 * the active draft loaded into the view stores. Called by AuthGate after
 * rehydrate + legacy migration, before the server pull (which may replace all
 * of this — that's fine, it re-applies).
 */
export function ensureActiveDraft(): void {
  const ds = useDraftsStore.getState();
  {
    // Capture a not-own active id BEFORE anything below resets it (the raw
    // key gets overwritten by the fallback writes).
    const candidate = ds.activeDraftId ?? readActiveDraftRaw();
    if (candidate && !ds.drafts[candidate]) displacedForeignActiveId = candidate;
  }
  if (ds.draftOrder.length === 0) {
    // Brand-new account with no legacy data: seed the deterministic main
    // draft from the view-store defaults (blank canvas, mannequin arm,
    // starter sessions) so two fresh devices converge on one id.
    const content = readViewContent();
    const now = Date.now();
    const draft: Draft = {
      id: MAIN_DRAFT_ID,
      name: `${content.arm.side} sleeve`,
      createdAt: now,
      updatedAt: now,
      rev: 0,
      arm: content.arm,
      design: content.design,
      sessions: content.sessions,
    };
    useDraftsStore.setState({
      drafts: { [MAIN_DRAFT_ID]: draft },
      draftOrder: [MAIN_DRAFT_ID],
      mirrorDraftId: MAIN_DRAFT_ID,
      activeDraftId: MAIN_DRAFT_ID,
    });
    writeActiveDraftRaw(MAIN_DRAFT_ID);
  }
  const s = useDraftsStore.getState();
  let active = s.activeDraftId ?? readActiveDraftRaw();
  if (!active || !s.drafts[active]) {
    // Stale raw key (draft deleted elsewhere) or a foreign id from before this
    // boot — sharedWithMe is empty at hydrate time, so fall back to an own
    // draft; collabSync re-activates foreign drafts once shares load.
    active = s.draftOrder[0] ?? null;
    if (active) {
      useDraftsStore.getState().setActiveDraft(active);
      writeActiveDraftRaw(active);
    }
  } else if (s.activeDraftId !== active) {
    useDraftsStore.getState().setActiveDraft(active);
  }
  const draft = active ? useDraftsStore.getState().drafts[active] : undefined;
  if (draft) applyDraftToViews(draft);
}

let unsubs: Array<() => void> = [];

export function teardownDraftBinding(): void {
  for (const u of unsubs) u();
  unsubs = [];
}

/**
 * Attach the write-through subscribers (views → drafts) and the switch
 * subscriber (activeDraftId change → views). Idempotent — AuthGate may re-run
 * on re-auth; the previous subscriptions are detached first.
 */
export function initDraftBinding(): () => void {
  teardownDraftBinding();
  const foreignKeyOf = (s: ReturnType<typeof useDraftsStore.getState>) =>
    s.foreignActive ? `${s.foreignActive.ownerHandle}/${s.foreignActive.draftId}` : null;
  let prevActive = useDraftsStore.getState().activeDraftId;
  let prevForeign = foreignKeyOf(useDraftsStore.getState());
  unsubs = [
    useArmStore.subscribe(writeThrough),
    useDesignStore.subscribe(writeThrough),
    useSessionsStore.subscribe(writeThrough),
    useDraftsStore.subscribe(() => {
      const s = useDraftsStore.getState();
      const foreignKey = foreignKeyOf(s);
      // Track BOTH the active id and the open-share key: closing a share can
      // land on an own draft with the SAME id (draft_main collides across
      // accounts), and that transition must still re-apply the own content.
      if (s.activeDraftId === prevActive && foreignKey === prevForeign) return;
      prevActive = s.activeDraftId;
      prevForeign = foreignKey;
      // Foreign active drafts are loaded by the collab channel, not from
      // drafts{} — nothing to apply here.
      if (foreignKey) return;
      const d = s.activeDraftId ? s.drafts[s.activeDraftId] : undefined;
      if (d) applyDraftToViews(d);
    }),
  ];
  return teardownDraftBinding;
}
