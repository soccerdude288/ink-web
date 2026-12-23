// The SECOND sync channel: drafts other people shared with this account.
//
// The own-account channel (stateSync.ts) is untouched — this module mirrors
// its semantics against the per-draft collab facade instead of /api/state:
//
//   pull  — 2s conditional GET (If-None-Match: rev → 304) + pull-on-focus,
//           adopted into the view stores via draftBinding.applyDraftToViews
//           under the echo guard, and ONLY when no un-pushed local edit is
//           pending (per-channel guard identical to pollPull, incl. the
//           post-await re-check).
//   push  — (edit role only) draftBinding routes view-store write-through
//           here while the active draft is foreign; 400ms debounce → PUT with
//           If-Match: rev. 200 advances rev; 409 adopts the server draft and
//           flags a conflict; flush-on-hide (keepalive on pagehide).
//
// HARD RULES (security invariants): this channel is pull-first and can NEVER
// seed; foreign content is never persisted to localStorage and never touches
// draftsStore.drafts — it lives only in the in-memory view stores while open.
// View role attaches no push path at all (pure spectate).

import {
  useDraftsStore,
  getSharesEpoch,
  BLANK_DESIGN,
  type Draft,
  type DraftDesign,
  type DraftSessions,
  type SharedDraftRef,
} from '../stores/draftsStore';
import { useAccountStore } from '../stores/accountStore';
import { useSyncStatus } from '../stores/syncStatus';
import { toast } from '../stores/toastStore';
import {
  applyForeignDraftToViews,
  setForeignDraftSink,
  takeDisplacedForeignActiveId,
  type DraftContent,
} from './draftBinding';
import { listSharesIn, leaveShare, type IncomingShare } from './shareClient';
import { loadImageBlob, putCollabBlob } from './storage/flashStore';
import { useDesignStore } from '../stores/designStore';
import { coerceArm } from './arm';
import type { Layer } from './types';

const PUSH_DEBOUNCE_MS = 400;
const POLL_INTERVAL_MS = 2000;
// The incoming-shares list refresh cadence while the tab is visible. New
// shares / owner deletes surface within this window even with the menu shut
// (an OPEN share learns about its own tombstone via the 2s draft poll).
const SHARES_POLL_MS = 30_000;

// ---------------------------------------------------------------------------
// Channel state — one foreign draft open at a time.
// ---------------------------------------------------------------------------

type Channel = {
  ref: SharedDraftRef;
  /** Rev we last saw (CAS token for PUT If-Match). -1 until the first pull. */
  rev: number;
  /** First pull adopted — pushes are dropped before this (never-seed rule). */
  ready: boolean;
  /** Last-pulled draft name; the PUT body carries it verbatim. */
  name: string;
  /** Invalidation token for in-flight async work after a stop/switch. */
  epoch: number;
  pollTimer: ReturnType<typeof setInterval> | null;
  pushTimer: ReturnType<typeof setTimeout> | null;
  pushInFlight: boolean;
  /** The most recent un-pushed view-store content, or null. */
  pending: DraftContent | null;
  /** Blob ids known to exist in the owner's ns (seeded from pulled layers);
   *  anything new is uploaded via the collab blob route before the draft PUT. */
  knownBlobIds: Set<string>;
};

let chan: Channel | null = null;
let epochCounter = 0;
let lastForeign: SharedDraftRef | null = null;

let unsubDrafts: (() => void) | null = null;
let onVisibility: (() => void) | null = null;
let onPageHide: (() => void) | null = null;
let sharesTimer: ReturnType<typeof setInterval> | null = null;

const collabUrl = (ref: SharedDraftRef) =>
  `/api/collab/${encodeURIComponent(ref.ownerHandle)}/${encodeURIComponent(ref.draftId)}`;

const status = () => useSyncStatus.getState();

function ownHandle(): string | null {
  return useAccountStore.getState().handle;
}

// ---------------------------------------------------------------------------
// Remote draft coercion — defensive twin of stateSync's per-draft sanitize.
// Layers with legacy/NaN geometry are dropped individually (they'd crash the
// 3D painter); everything else gets safe defaults.
// ---------------------------------------------------------------------------

function sanitizeRemoteDesign(raw: unknown): DraftDesign {
  const d = (raw ?? {}) as Partial<DraftDesign>;
  const layers: Layer[] = [];
  if (Array.isArray(d.layers)) {
    for (const item of d.layers) {
      if (!item || typeof item !== 'object') continue;
      const l = item as Record<string, unknown>;
      if (
        !Number.isFinite(l.angleDeg as number) ||
        !Number.isFinite(l.y as number) ||
        !Number.isFinite(l.widthCm as number) ||
        !Number.isFinite(l.heightCm as number)
      ) {
        continue;
      }
      layers.push(item as Layer);
    }
  }
  return {
    layers,
    selectedId:
      d.selectedId && layers.some((l) => l.id === d.selectedId) ? d.selectedId : null,
    activeRegion: d.activeRegion ?? 'arm',
    tool: d.tool ?? 'select',
    showGrid: d.showGrid ?? true,
    snapToGrid: d.snapToGrid ?? true,
    zoom: d.zoom ?? 1,
  };
}

function coerceRemoteDraft(id: string, raw: unknown, fallbackName: string): Draft {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Partial<Draft>;
  const sess = (d.sessions ?? {}) as Partial<DraftSessions>;
  return {
    id,
    name: typeof d.name === 'string' && d.name ? d.name : fallbackName,
    createdAt: typeof d.createdAt === 'number' ? d.createdAt : Date.now(),
    updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : Date.now(),
    rev: typeof d.rev === 'number' ? d.rev : 0,
    lastEditedBy: typeof d.lastEditedBy === 'string' ? d.lastEditedBy : undefined,
    forkedFrom: typeof d.forkedFrom === 'string' ? d.forkedFrom : undefined,
    arm: coerceArm(d.arm),
    design: sanitizeRemoteDesign(d.design),
    sessions: Array.isArray(sess.sessions)
      ? { sessions: sess.sessions, rate: typeof sess.rate === 'number' ? sess.rate : 180 }
      : { sessions: [], rate: 180 },
  };
}

/** Blank stand-in applied the instant a share opens, so the PREVIOUS draft's
 *  content never masquerades as the shared one while the first pull runs. */
function placeholderDraft(ref: SharedDraftRef): Draft {
  const now = Date.now();
  return {
    id: ref.draftId,
    name: ref.draftName,
    createdAt: now,
    updatedAt: now,
    rev: 0,
    arm: coerceArm(undefined),
    design: structuredClone(BLANK_DESIGN),
    sessions: { sessions: [], rate: 180 },
  };
}

// ---------------------------------------------------------------------------
// Adoption
// ---------------------------------------------------------------------------

function adopt(
  c: Channel,
  rawDraft: unknown,
  rev: number,
  lastEditor: string | null,
  updatedAt: number | null,
): void {
  const draft = coerceRemoteDraft(c.ref.draftId, rawDraft, c.ref.draftName);
  // Keep the LOCAL selection across remote adopts (when the layer survived) —
  // in live co-editing the remote editor's selection changes constantly and
  // stomping ours on every poll made the inspector unusable.
  const localSel = useDesignStore.getState().selectedId;
  draft.design = {
    ...draft.design,
    selectedId:
      localSel && draft.design.layers.some((l) => l.id === localSel)
        ? localSel
        : draft.design.selectedId,
  };
  c.rev = rev;
  c.ready = true;
  c.name = draft.name;
  for (const l of draft.design.layers) {
    if (l.imageBlobId && !l.imageBlobId.startsWith('shared:')) c.knownBlobIds.add(l.imageBlobId);
  }
  applyForeignDraftToViews(draft);
  status().setCollabInfo({ lastEditor, remoteUpdatedAt: updatedAt });
  // Refresh the menu row's display name when the owner renamed the draft.
  if (draft.name !== c.ref.draftName) {
    const ds = useDraftsStore.getState();
    ds.setSharedWithMe(
      ds.sharedWithMe.map((r) =>
        r.ownerHandle === c.ref.ownerHandle && r.draftId === c.ref.draftId
          ? { ...r, draftName: draft.name }
          : r,
      ),
    );
    c.ref = { ...c.ref, draftName: draft.name };
  }
}

/** 404 from the collab routes: {tombstone:true} = owner deleted the draft;
 *  a bare 404 = the grant itself is gone (revoked). */
function handle404(c: Channel, body: unknown): void {
  const b = (body ?? {}) as { tombstone?: boolean; draftName?: string | null };
  if (b.tombstone) {
    // Studio swaps to the tombstone panel; the store change below also makes
    // handleForeignChange stop this channel's timers.
    useDraftsStore
      .getState()
      .markShareTombstone(c.ref.ownerHandle, c.ref.draftId, b.draftName ?? null);
    return;
  }
  toast.info('your access to this shared draft was removed');
  useDraftsStore.getState().removeShare(c.ref.ownerHandle, c.ref.draftId);
}

// ---------------------------------------------------------------------------
// Pull
// ---------------------------------------------------------------------------

async function pull(): Promise<void> {
  const c = chan;
  if (!c) return;
  // Never adopt over an un-pushed local edit — active editors push (and
  // resolve 409s); idle channels pull.
  if (c.pushTimer || c.pushInFlight || c.pending) return;
  const myEpoch = c.epoch;
  try {
    const headers: Record<string, string> = {};
    if (c.rev >= 0) headers['If-None-Match'] = String(c.rev);
    const r = await fetch(collabUrl(c.ref), { headers, cache: 'no-store' });
    if (!chan || chan.epoch !== myEpoch) return;
    if (r.status === 304) return;
    if (r.status === 404) {
      handle404(c, await r.json().catch(() => null));
      return;
    }
    if (!r.ok) throw new Error(`collab GET: ${r.status}`);
    const j = (await r.json()) as {
      draft: unknown;
      rev?: number;
      lastEditor?: string | null;
      updatedAt?: number | null;
    };
    if (!chan || chan.epoch !== myEpoch) return;
    // Post-await re-check: a local edit may have landed during the request —
    // let it push rather than clobbering it with the remote snapshot.
    if (c.pushTimer || c.pushInFlight || c.pending) return;
    adopt(c, j.draft, j.rev ?? 0, j.lastEditor ?? null, j.updatedAt ?? null);
    if (c.ref.role === 'edit') {
      status().markCollabSaved(j.updatedAt ?? Date.now());
    }
  } catch (err) {
    // Transient (offline blip / cold start) — the next tick retries.
    console.warn('[collabSync] pull failed:', err);
  }
}

function startPoll(c: Channel): void {
  stopPoll(c);
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  c.pollTimer = setInterval(() => void pull(), POLL_INTERVAL_MS);
}

function stopPoll(c: Channel): void {
  if (c.pollTimer) {
    clearInterval(c.pollTimer);
    c.pollTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Push (edit role only)
// ---------------------------------------------------------------------------

/** draftBinding's foreign write-through sink — every view-store edit while a
 *  foreign draft is active lands here. */
function onForeignEdit(draftId: string, content: DraftContent): void {
  const c = chan;
  if (!c || c.ref.draftId !== draftId) return;
  if (c.ref.role !== 'edit' || c.ref.tombstone) return;
  // Never-seed rule: before the first pull adopts, the view stores hold the
  // placeholder (or worse, a race remnant) — pushing that would overwrite the
  // shared draft with junk.
  if (!c.ready) return;
  c.pending = content;
  status().setCollabPhase('saving');
  if (c.pushTimer) clearTimeout(c.pushTimer);
  c.pushTimer = setTimeout(() => {
    if (!chan || chan !== c) return;
    c.pushTimer = null;
    void doPush(false);
  }, PUSH_DEBOUNCE_MS);
}

/** Upload any newly referenced own-library blobs into the OWNER's ns (same
 *  ids) so the layers we're about to PUT resolve for every member. */
async function ensureBlobsUploaded(c: Channel, layers: Layer[]): Promise<void> {
  for (const l of layers) {
    const id = l.imageBlobId;
    if (!id || id.startsWith('shared:') || c.knownBlobIds.has(id)) continue;
    try {
      const blob = await loadImageBlob(id);
      if (blob) await putCollabBlob(c.ref.ownerHandle, c.ref.draftId, id, blob);
      // Mark either way — missing bytes won't materialize by retrying every push.
      c.knownBlobIds.add(id);
    } catch (err) {
      console.warn('[collabSync] blob upload failed:', id, err);
    }
  }
}

async function doPush(keepalive: boolean): Promise<void> {
  const c = chan;
  if (!c || !c.pending) return;
  if (c.pushInFlight) {
    // A push is already on the wire; re-debounce shortly after it settles.
    if (!c.pushTimer) {
      c.pushTimer = setTimeout(() => {
        if (chan !== c) return;
        c.pushTimer = null;
        void doPush(false);
      }, 150);
    }
    return;
  }
  const myEpoch = c.epoch;
  c.pushInFlight = true;
  const content = c.pending;
  c.pending = null;
  try {
    // Blob bytes first, then the draft that references them (the server's GC
    // grace window covers the gap). Skipped on unload flushes — keepalive
    // budgets are tiny and the earlier debounced pushes already uploaded.
    if (!keepalive) await ensureBlobsUploaded(c, content.design.layers);
    if (!chan || chan.epoch !== myEpoch) return;
    const r = await fetch(collabUrl(c.ref), {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'If-Match': String(c.rev) },
      body: JSON.stringify({
        name: c.name,
        arm: content.arm,
        design: content.design,
        sessions: content.sessions,
      }),
      keepalive,
    });
    if (!chan || chan.epoch !== myEpoch) return;
    if (r.ok) {
      const j = (await r.json()) as { rev?: number; updatedAt?: number };
      c.rev = j.rev ?? c.rev + 1;
      status().markCollabSaved(j.updatedAt ?? Date.now());
      status().setCollabInfo({
        lastEditor: ownHandle(),
        remoteUpdatedAt: j.updatedAt ?? Date.now(),
      });
      return;
    }
    if (r.status === 409) {
      const j = (await r.json().catch(() => ({}))) as {
        rev?: number;
        draft?: unknown;
        lastEditor?: string | null;
        updatedAt?: number | null;
      };
      if (typeof j.rev === 'number') c.rev = j.rev;
      // Server wins, visibly — same philosophy as the account channel's 409.
      if (j.draft) adopt(c, j.draft, c.rev, j.lastEditor ?? null, j.updatedAt ?? null);
      status().setCollabPhase(
        'conflict',
        `loaded newer changes from @${j.lastEditor ?? 'someone'}`,
      );
      return;
    }
    if (r.status === 404) {
      handle404(c, await r.json().catch(() => null));
      return;
    }
    if (r.status === 403) {
      // Role downgraded to view mid-session. Reflect it; the UI goes inert.
      const ds = useDraftsStore.getState();
      const view: SharedDraftRef = { ...c.ref, role: 'view' };
      ds.setSharedWithMe(
        ds.sharedWithMe.map((x) =>
          x.ownerHandle === c.ref.ownerHandle && x.draftId === c.ref.draftId ? view : x,
        ),
      );
      if (ds.foreignActive && ds.foreignActive.draftId === c.ref.draftId) {
        useDraftsStore.setState({ foreignActive: view });
      }
      toast.info('this shared draft is view-only for you now');
      status().setCollabPhase('idle');
      return;
    }
    throw new Error(`collab PUT: ${r.status}`);
  } catch (err) {
    console.warn('[collabSync] push failed:', err);
    if (chan && chan.epoch === myEpoch) {
      status().setCollabPhase('error', err instanceof Error ? err.message : 'save failed');
    }
  } finally {
    c.pushInFlight = false;
  }
}

/** Push immediately, bypassing the debounce (tab hide / page unload). */
function flushPush(keepalive: boolean): void {
  const c = chan;
  if (!c) return;
  if (c.pushTimer) {
    clearTimeout(c.pushTimer);
    c.pushTimer = null;
  }
  if (c.pending) void doPush(keepalive);
}

// ---------------------------------------------------------------------------
// Channel lifecycle
// ---------------------------------------------------------------------------

function startChannel(ref: SharedDraftRef): void {
  stopChannel();
  const c: Channel = {
    ref,
    rev: -1,
    ready: false,
    name: ref.draftName,
    epoch: ++epochCounter,
    pollTimer: null,
    pushTimer: null,
    pushInFlight: false,
    pending: null,
    knownBlobIds: new Set(),
  };
  chan = c;
  status().resetCollab();
  // Blank the views immediately (see placeholderDraft). applyDraftToViews runs
  // under the echo guard, so this can't fire the sink — and even a stray edit
  // before the first pull is dropped by the !ready check.
  applyForeignDraftToViews(placeholderDraft(ref));
  void pull();
  startPoll(c);
}

function stopChannel(): void {
  const c = chan;
  if (!c) return;
  epochCounter++;
  stopPoll(c);
  if (c.pushTimer) {
    clearTimeout(c.pushTimer);
    c.pushTimer = null;
  }
  // Un-pushed foreign edits die with the channel — flushing them here would
  // race the switch-away adopt of the own draft; the 400ms debounce window is
  // the same accepted exposure the account channel has.
  chan = null;
  status().resetCollab();
}

/** draftsStore.foreignActive drives the channel: openShared() starts it,
 *  switching to an own draft (or removeShare) stops it, tombstone/role flips
 *  update it in place. */
function handleForeignChange(ref: SharedDraftRef | null): void {
  if (ref === lastForeign) return;
  const prev = lastForeign;
  lastForeign = ref;
  if (!ref) {
    stopChannel();
    return;
  }
  if (ref.tombstone) {
    // Keep foreignActive (Studio shows the tombstone panel) but stop traffic.
    stopChannel();
    return;
  }
  const samePrev = prev && prev.ownerHandle === ref.ownerHandle && prev.draftId === ref.draftId;
  if (chan && samePrev) {
    // Same share, new ref object (role change / rename) — update in place.
    chan.ref = ref;
    return;
  }
  startChannel(ref);
}

// ---------------------------------------------------------------------------
// Incoming shares list
// ---------------------------------------------------------------------------

function sameShares(a: SharedDraftRef[], b: SharedDraftRef[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.ownerHandle !== y.ownerHandle ||
      x.draftId !== y.draftId ||
      x.draftName !== y.draftName ||
      x.role !== y.role ||
      !!x.tombstone !== !!y.tombstone
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Refresh sharedWithMe from GET /api/shares/in. The epoch snapshot makes the
 * refresh lose to any concurrent LOCAL mutation (tombstone dismiss, leave) —
 * an in-flight response can never resurrect a share the user just dismissed.
 * No-ops the store write when nothing changed, so the account channel doesn't
 * see a spurious draftsStore fire every 30s.
 */
export async function refreshSharesIn(): Promise<void> {
  const epoch = getSharesEpoch();
  let rows: IncomingShare[];
  try {
    rows = await listSharesIn();
  } catch (err) {
    console.warn('[collabSync] shares refresh failed:', err);
    return;
  }
  if (getSharesEpoch() !== epoch) return; // lost to a local mutation — retry next tick
  const ds = useDraftsStore.getState();
  const next: SharedDraftRef[] = rows.map((r) => ({
    ownerHandle: r.ownerHandle,
    draftId: r.draftId,
    draftName: r.draftName,
    role: r.role,
    ...(r.tombstone ? { tombstone: true } : {}),
  }));
  if (sameShares(ds.sharedWithMe, next)) return;
  ds.setSharedWithMe(next);
  // The OPEN share may have been revoked / re-roled / tombstoned remotely.
  const open = ds.foreignActive;
  if (open) {
    const row = next.find(
      (r) => r.ownerHandle === open.ownerHandle && r.draftId === open.draftId,
    );
    if (!row) {
      toast.info('your access to this shared draft was removed');
      useDraftsStore.getState().removeShare(open.ownerHandle, open.draftId);
    } else if (row.role !== open.role || !!row.tombstone !== !!open.tombstone) {
      useDraftsStore.setState({ foreignActive: { ...open, ...row } });
    }
  }
}

// ---------------------------------------------------------------------------
// One-off actions (Studio chip / tombstone panel)
// ---------------------------------------------------------------------------

/** Fork the open shared draft into my own drafts (edit role): server copies
 *  the blobs, we insert the returned draft as our own and switch to it. */
export async function forkShared(ref: SharedDraftRef): Promise<void> {
  try {
    const r = await fetch(`${collabUrl(ref)}/fork`, { method: 'POST' });
    if (!r.ok) throw new Error(`fork: ${r.status}`);
    const j = (await r.json()) as { draft: unknown };
    const draft = coerceRemoteDraft(ref.draftId, j.draft, ref.draftName);
    const ds = useDraftsStore.getState();
    const id = ds.adoptForkedDraft(draft, `shared:${ref.ownerHandle}/${ref.draftId}`);
    if (!id) return; // cap hit — adoptForkedDraft already toasted
    ds.setActiveDraft(id); // clears foreignActive → stops the channel
    toast.success(`forked to "${draft.name} copy"`);
  } catch (err) {
    console.warn('[collabSync] fork failed:', err);
    toast.error('fork failed — try again');
  }
}

/** Dismiss a tombstoned share (or leave a live one): server-side grant delete
 *  (best-effort) + local removal; falls back to the first own draft. */
export async function dismissShare(ref: SharedDraftRef): Promise<void> {
  try {
    await leaveShare(ref.ownerHandle, ref.draftId);
  } catch {
    // Best-effort — a failed dismiss reappears on the next shares refresh.
  }
  useDraftsStore.getState().removeShare(ref.ownerHandle, ref.draftId);
}

// ---------------------------------------------------------------------------
// Bootstrap / teardown
// ---------------------------------------------------------------------------

/**
 * Wire the collab client: register the foreign write-through sink, watch
 * foreignActive, load the incoming shares (and re-open the share that was
 * active when the app last closed), and keep the list fresh. Idempotent;
 * returns the teardown. Called from AppShell's mount effect (which only
 * renders once AuthGate has hydrated + ensured an active draft).
 */
export function initCollab(): () => void {
  teardownCollab();
  setForeignDraftSink(onForeignEdit);

  lastForeign = useDraftsStore.getState().foreignActive;
  if (lastForeign && !lastForeign.tombstone) startChannel(lastForeign);
  unsubDrafts = useDraftsStore.subscribe(() => {
    handleForeignChange(useDraftsStore.getState().foreignActive);
  });

  onVisibility = () => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      if (chan) stopPoll(chan);
      flushPush(false);
    } else {
      void refreshSharesIn();
      if (chan) {
        void pull();
        startPoll(chan);
      }
    }
  };
  onPageHide = () => {
    if (chan) stopPoll(chan);
    flushPush(true);
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
  }

  sharesTimer = setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    void refreshSharesIn();
  }, SHARES_POLL_MS);

  void (async () => {
    await refreshSharesIn();
    // Restore the foreign draft that boot displaced to draftOrder[0] — only
    // if the share still exists and isn't a tombstone stub. The raw key's
    // 'shared:<owner>/<draftId>' form pins the exact share (the bare-id
    // fallback covers keys written before that form existed).
    const displaced = takeDisplacedForeignActiveId();
    if (!displaced) return;
    if (useDraftsStore.getState().foreignActive) return; // something else won
    const shares = useDraftsStore.getState().sharedWithMe;
    let ref: SharedDraftRef | undefined;
    if (displaced.startsWith('shared:')) {
      const rest = displaced.slice('shared:'.length);
      const slash = rest.indexOf('/');
      if (slash > 0) {
        const owner = rest.slice(0, slash);
        const draftId = rest.slice(slash + 1);
        ref = shares.find(
          (r) => r.ownerHandle === owner && r.draftId === draftId && !r.tombstone,
        );
      }
    } else {
      ref = shares.find((r) => r.draftId === displaced && !r.tombstone);
    }
    if (ref) useDraftsStore.getState().openShared(ref);
  })();

  return teardownCollab;
}

export function teardownCollab(): void {
  stopChannel();
  lastForeign = null;
  setForeignDraftSink(null);
  if (unsubDrafts) {
    unsubDrafts();
    unsubDrafts = null;
  }
  if (typeof document !== 'undefined') {
    if (onVisibility) document.removeEventListener('visibilitychange', onVisibility);
    if (onPageHide) window.removeEventListener('pagehide', onPageHide);
  }
  onVisibility = null;
  onPageHide = null;
  if (sharesTimer) {
    clearInterval(sharesTimer);
    sharesTimer = null;
  }
}
