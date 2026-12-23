// Cross-device state sync. After sign-in:
//   1. Pull the authoritative state + version from the server.
//   2. If server has data: setState on every store so two devices converge.
//   3. If server is empty AND local stores have data, push local up to seed it.
//   4. Subscribe to each store; on change, debounce + PUT to /api/state.
//
// Optimistic concurrency (replaces the old blind last-write-wins): every PUT
// carries the version we last saw in If-Match. If another device wrote in
// between, the server returns 409 and we re-apply the server's newer state
// (server wins — no silent clobber) and flag a conflict in the sync indicator,
// rather than overwriting a change we never saw. Single-user-two-devices is the
// common case; true field-level merge of arbitrary design docs is out of scope,
// so "server wins + visible notice" is the safe, honest behavior.

import { useArmStore } from '../stores/armStore';
import {
  useDesignStore,
  stripSampleLayers,
  notifySamplesCleared,
} from '../stores/designStore';
import { useCaptureStore } from '../stores/captureStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useLibraryStore, type LibraryTile } from '../stores/libraryStore';
import { useSessionsStore } from '../stores/sessionsStore';
import { useRefineStore } from '../stores/refineStore';
import { useAssistantStore } from '../stores/assistantStore';
import { useSleevePlanStore } from '../stores/sleevePlanStore';
import { useSyncStatus } from '../stores/syncStatus';
import {
  useDraftsStore,
  writeActiveDraftRaw,
  MAIN_DRAFT_ID,
  type Draft,
  type DraftDesign,
  type DraftSessions,
} from '../stores/draftsStore';
import { applyDraftToViews } from './draftBinding';
import { toast } from '../stores/toastStore';
import { fetchState, fetchStateIfNewer, pushState, type ServerState } from './serverAccount';
import { gcBlobs } from './blobs';
import { coerceArm } from './arm';
import { omitTilePlaced } from './placed';
import { coerceSleevePlan } from './sleeve/types';
import type { Layer } from './types';

// Server data may predate the angle-canvas rewrite (layer.x in cm instead of
// layer.angleDeg), and intermediate caches sometimes serialized angleDeg /
// other coords as null (NaN → JSON null round trip). Rather than carry a
// cm→angle migration that requires the arm dimensions at write time, we drop
// any non-conforming blob and let the locally rehydrated (persist-migrated)
// layers stand.
function sanitizeLayers(raw: unknown): Layer[] | null {
  if (!Array.isArray(raw)) return null;
  const out: Layer[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const l = item as Record<string, unknown>;
    if (!Number.isFinite(l.angleDeg as number)) return null;
    if (!Number.isFinite(l.y as number)) return null;
    if (!Number.isFinite(l.widthCm as number)) return null;
    if (!Number.isFinite(l.heightCm as number)) return null;
    out.push(item as Layer);
  }
  return out;
}

const PUSH_DEBOUNCE_MS = 400;
// Realtime poll cadence. Every tick the foreground tab asks the server (cheap
// conditional GET → mostly 304s) whether another device advanced the state.
const POLL_INTERVAL_MS = 2000;

let pushTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
// True while a PUT is in flight, so the realtime poll won't adopt server state
// mid-push (which could stomp the very edit we're saving).
let pushInFlight = false;
let unsubscribers: Array<() => void> = [];
let activeHash: string | null = null;
// Version we last saw from the server for `activeHash`. Sent as If-Match on
// every write; advanced on each successful push and on conflict re-pull.
let currentVersion = 0;
// Block pushes until the initial pull resolves, so a store-rehydrate echo can't
// race a PUT ahead of knowing the server's version.
let initialPullReady = false;
// Guards against the apply→subscriber→push echo loop when we setState from a
// server pull (initial or conflict re-pull).
let applying = false;

// Unload-time flush handlers (registered in startSync, removed in stopSync).
let onVisibility: (() => void) | null = null;
let onPageHide: (() => void) | null = null;

function snapshot(): ServerState {
  const ds = useDraftsStore.getState();
  // The wire mirror = last active OWN draft. Serialized FROM the drafts map,
  // NEVER from the view stores — a foreign (shared) draft may be loaded on
  // screen and its content must not leak into this account's doc.
  const mirrorId =
    ds.mirrorDraftId && ds.drafts[ds.mirrorDraftId] ? ds.mirrorDraftId : ds.draftOrder[0];
  const mirror = mirrorId ? ds.drafts[mirrorId] : undefined;
  return {
    schema: 2,
    drafts: ds.drafts,
    draftOrder: ds.draftOrder,
    mirrorDraftId: mirrorId,
    // Legacy flat sections: a live mirror of drafts[mirrorId] so old bundles
    // (and a rolled-back client) keep reading a doc they understand. The
    // layer regions/sessions ride along inside the draft objects unchanged.
    arm: mirror?.arm,
    design: mirror?.design,
    sessions: mirror?.sessions,
    capture: {
      pxPerCm: useCaptureStore.getState().pxPerCm,
      calibratedAt: useCaptureStore.getState().calibratedAt,
      calibratedWithCm: useCaptureStore.getState().calibratedWithCm,
      capturedBlobs: useCaptureStore.getState().capturedBlobs,
    },
    settings: {
      providerId: useSettingsStore.getState().providerId,
    },
    library: {
      // `placed` is dead — strip it from the wire so old docs' stale flags
      // stop round-tripping (placement is derived; see lib/placed.ts).
      tiles: useLibraryStore.getState().tiles.map(omitTilePlaced),
      collections: useLibraryStore.getState().collections,
    },
    refine: {
      threads: useRefineStore.getState().threads,
      turns: useRefineStore.getState().turns,
    },
    assistant: {
      threads: useAssistantStore.getState().threads,
      messages: useAssistantStore.getState().messages,
    },
    plans: useSleevePlanStore.getState().plans,
  };
}

/** Is this stored doc wire v2 (multi-draft)? Anything else — today's flat
 *  docs, partials, null — is treated as v1 and wrapped into 'draft_main'. */
function isV2State(state: ServerState): boolean {
  return (
    typeof state.schema === 'number' &&
    state.schema >= 2 &&
    !!state.drafts &&
    typeof state.drafts === 'object'
  );
}

/** Run the sanitize → strip-samples → selection-repair pipeline on one draft's
 *  design section (the exact per-section guards the flat doc always got —
 *  server blobs, v1 OR v2, can still carry legacy shapes / sample layers).
 *  Returns null when the layers are structurally legacy (caller keeps its
 *  locally rehydrated copy, as before). */
function sanitizeDesign(raw: unknown): DraftDesign | null {
  const d = (raw ?? {}) as Partial<DraftDesign>;
  const sanitized = sanitizeLayers(d.layers);
  if (sanitized === null) return null;
  const layers = stripSampleLayers(sanitized);
  const strippedSome = layers.length !== sanitized.length;
  // Null the selection only when the strip removed the layer it pointed
  // at — an otherwise-dangling selectedId keeps its pre-existing behavior.
  const selectedId =
    strippedSome && d.selectedId && !layers.some((l) => l.id === d.selectedId)
      ? null
      : (d.selectedId ?? null);
  if (strippedSome) notifySamplesCleared();
  return {
    layers,
    selectedId,
    // Default to 'arm' for blobs written before the back surface existed.
    activeRegion: d.activeRegion ?? 'arm',
    tool: d.tool ?? 'select',
    showGrid: d.showGrid ?? true,
    snapToGrid: d.snapToGrid ?? true,
    zoom: d.zoom ?? 1,
  };
}

/** The active view-store content as a DraftDesign — the "locally rehydrated"
 *  fallback when a server section is legacy/absent. */
function currentViewDesign(): DraftDesign {
  const d = useDesignStore.getState();
  return {
    layers: d.layers,
    selectedId: d.selectedId,
    activeRegion: d.activeRegion,
    tool: d.tool,
    showGrid: d.showGrid,
    snapToGrid: d.snapToGrid,
    zoom: d.zoom,
  };
}

/**
 * v1 doc → wrap into the deterministic 'draft_main'. Determinism makes the
 * two-device migration race safe: both devices wrap identically, the second
 * pusher 409s, adopts, and converges — no duplicate drafts. The same
 * coerceArm/sanitize/strip guards the flat path always ran apply inside the
 * draft; missing/legacy sections keep the locally rehydrated content.
 */
function applyDraftsV1(state: ServerState): void {
  const ds = useDraftsStore.getState();
  const local = ds.drafts[MAIN_DRAFT_ID] ?? (ds.mirrorDraftId ? ds.drafts[ds.mirrorDraftId] : undefined);
  // Coerce the arm into a valid shape. A legacy/partial blob (e.g. an old
  // `{ lengthCm: 28 }`) would otherwise hydrate undefined measurements and
  // crash unwrap.ts → white-screen the whole app (the surface is a 3D canvas).
  const arm = state.arm ? coerceArm(state.arm) : coerceArm(local?.arm ?? useArmStore.getState().arm);
  const design = state.design
    ? // null = legacy schema on the server — keep the locally rehydrated
      // layers instead of blowing the draft away with undefined-angleDeg ones.
      (sanitizeDesign(state.design) ?? local?.design ?? currentViewDesign())
    : (local?.design ?? currentViewDesign());
  // Only clobber when the doc actually carried a sessions array, so a blob
  // written before sessions sync existed keeps the locally-rehydrated plan.
  const s = state.sessions as Partial<DraftSessions> | undefined;
  const sessions: DraftSessions =
    s && Array.isArray(s.sessions)
      ? { sessions: s.sessions, rate: typeof s.rate === 'number' ? s.rate : 180 }
      : (local?.sessions ?? {
          sessions: useSessionsStore.getState().sessions,
          rate: useSessionsStore.getState().rate,
        });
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
  applyDraftToViews(draft);
}

/** v2 doc → per-draft coerce/sanitize/strip, then replace the drafts map
 *  wholesale (server wins — same semantics the flat sections always had). */
function applyDraftsV2(state: ServerState): void {
  const prior = useDraftsStore.getState();
  const drafts: Record<string, Draft> = {};
  for (const [id, val] of Object.entries(state.drafts as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue;
    const d = val as Partial<Draft>;
    const sanitized = sanitizeDesign(d.design);
    const sess = (d.sessions ?? {}) as Partial<DraftSessions>;
    drafts[id] = {
      id,
      name: typeof d.name === 'string' && d.name ? d.name : 'untitled',
      createdAt: typeof d.createdAt === 'number' ? d.createdAt : Date.now(),
      updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : Date.now(),
      rev: typeof d.rev === 'number' ? d.rev : 0,
      lastEditedBy: typeof d.lastEditedBy === 'string' ? d.lastEditedBy : undefined,
      forkedFrom: typeof d.forkedFrom === 'string' ? d.forkedFrom : undefined,
      arm: coerceArm(d.arm),
      // Legacy layer shapes inside a draft: keep OUR copy of that draft if we
      // have one (mirrors the flat path's "keep locally rehydrated layers").
      design: sanitized ?? prior.drafts[id]?.design ?? currentViewDesign(),
      sessions: Array.isArray(sess.sessions)
        ? { sessions: sess.sessions, rate: typeof sess.rate === 'number' ? sess.rate : 180 }
        : (prior.drafts[id]?.sessions ?? { sessions: [], rate: 180 }),
    };
  }
  const order = Array.isArray(state.draftOrder)
    ? (state.draftOrder as unknown[]).filter((x): x is string => typeof x === 'string' && !!drafts[x])
    : [];
  for (const id of Object.keys(drafts)) if (!order.includes(id)) order.push(id);
  const mirrorDraftId =
    typeof state.mirrorDraftId === 'string' && drafts[state.mirrorDraftId]
      ? state.mirrorDraftId
      : (order[0] ?? null);

  // Active id is per-device: keep it unless the OWN draft it pointed at
  // vanished remotely. A foreign active (not in prior.drafts) is the collab
  // channel's to manage — leave it alone.
  const prevActive = prior.activeDraftId;
  let activeDraftId = prevActive;
  if (prevActive && prior.drafts[prevActive] && !drafts[prevActive]) {
    activeDraftId = order[0] ?? null;
    toast.info('that draft was deleted on another device');
  } else if (!prevActive) {
    activeDraftId = order[0] ?? null;
  }
  useDraftsStore.setState({ drafts, draftOrder: order, mirrorDraftId, activeDraftId });
  if (activeDraftId !== prevActive) writeActiveDraftRaw(activeDraftId);
  const active = activeDraftId ? drafts[activeDraftId] : undefined;
  if (active) applyDraftToViews(active);
}

/** Apply a server state blob to every store. Wrapped in the `applying` guard by
 *  callers so the resulting subscriber fires don't echo back as a push. */
function applyState(state: ServerState): void {
  // Draft content first (v2 native, or v1 wrapped into 'draft_main'), then the
  // account-level sections, whose presence-guards are unchanged from the flat
  // era — a doc written before a given feature keeps the local data.
  if (isV2State(state)) applyDraftsV2(state);
  else applyDraftsV1(state);
  if (state.capture) {
    const c = state.capture as Partial<ReturnType<typeof useCaptureStore.getState>>;
    useCaptureStore.setState({
      pxPerCm: c.pxPerCm ?? null,
      calibratedAt: c.calibratedAt ?? null,
      calibratedWithCm: c.calibratedWithCm ?? null,
      capturedBlobs: c.capturedBlobs ?? [],
    });
  }
  if (state.settings) {
    const s = state.settings as Partial<ReturnType<typeof useSettingsStore.getState>>;
    if (s.providerId) useSettingsStore.setState({ providerId: s.providerId });
  }
  if (state.library) {
    const l = state.library as Partial<ReturnType<typeof useLibraryStore.getState>>;
    useLibraryStore.setState({
      // Strip the dead `placed` flag on adopt too, so a stale doc written by
      // an old client can't re-introduce it (placement is derived now).
      tiles: (l.tiles ?? []).map((t) => omitTilePlaced(t as LibraryTile)),
      collections: l.collections ?? [],
    });
  }
  // NOTE: top-level `sessions` (like `arm`/`design`) is the v1/mirror section —
  // consumed by applyDraftsV1 above; on v2 docs the per-draft copies win.
  if (state.refine) {
    const r = state.refine as Partial<ReturnType<typeof useRefineStore.getState>>;
    // Only clobber when the blob actually carried refine threads, so a doc
    // written before refine sync existed keeps the locally-rehydrated threads.
    if (Array.isArray(r.threads) && Array.isArray(r.turns)) {
      useRefineStore.setState({ threads: r.threads, turns: r.turns });
    }
  }
  if (state.assistant) {
    const a = state.assistant as Partial<ReturnType<typeof useAssistantStore.getState>>;
    // Only clobber when the blob actually carried assistant threads, so a doc
    // written before the assistant existed keeps the locally-rehydrated chat.
    if (Array.isArray(a.threads) && Array.isArray(a.messages)) {
      useAssistantStore.setState({ threads: a.threads, messages: a.messages });
    }
  }
  if (state.plans && typeof state.plans === 'object') {
    // Every plan is run back through coerceSleevePlan — same defense as
    // sanitizeDesign gives layers — because this blob may have been written
    // by a different client version than the one reading it here.
    //
    // compose:false because this is a READ of an already-composed plan, not a
    // fresh proposal. This poll runs about every 2 seconds; with the
    // composition passes on, every hand edit (or model revision) that a pass
    // disagrees with was silently reverted within one poll — enlarge a filler
    // in the review panel and finalizeSizeVariety shrank it back before you
    // let go of the button. Field coercion and sitting bookkeeping still run.
    const plans: Record<string, ReturnType<typeof coerceSleevePlan>> = {};
    for (const [draftId, raw] of Object.entries(state.plans as Record<string, unknown>)) {
      plans[draftId] = coerceSleevePlan(raw, draftId, { compose: false });
    }
    useSleevePlanStore.setState({ plans });
  }
  // Whether or not this blob carried a `plans` section, drop any plan whose
  // draft didn't survive the apply above — the local-delete path already
  // calls deletePlan directly, but a REMOTE delete only ever shows up here as
  // "the drafts map that came back no longer has this id", so this is the
  // only place that catches it.
  useSleevePlanStore.getState().pruneOrphans(Object.keys(useDraftsStore.getState().drafts));
}

function schedulePush(hash: string): void {
  if (applying) return; // ignore subscriber fires caused by our own applyState
  useSyncStatus.getState().setPhase('saving');
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void doPush(hash);
  }, PUSH_DEBOUNCE_MS);
}

async function doPush(hash: string): Promise<void> {
  // The window may have torn down or the user may have locked since the
  // schedule fired — re-check before sending. Also block until the initial
  // pull set our baseline version.
  if (activeHash !== hash || !initialPullReady) return;
  pushInFlight = true;
  try {
    const result = await pushState(hash, snapshot(), currentVersion);
    if (activeHash !== hash) return;
    if (result.ok) {
      currentVersion = result.version;
      useSyncStatus.getState().markSaved(result.updatedAt || Date.now());
    } else {
      // Another device wrote newer state. Adopt it (server wins, no clobber)
      // and tell the user instead of silently overwriting their change.
      currentVersion = result.version;
      if (result.state) {
        applying = true;
        try {
          applyState(result.state);
        } finally {
          applying = false;
        }
      }
      useSyncStatus
        .getState()
        .setPhase('conflict', 'loaded newer changes from another device');
    }
  } catch (err) {
    console.warn('[stateSync] push failed:', err);
    useSyncStatus
      .getState()
      .setPhase('error', err instanceof Error ? err.message : 'save failed');
  } finally {
    pushInFlight = false;
  }
}

/**
 * Realtime poll: ask the server whether another device advanced the state and,
 * if so, adopt it. Only pulls when this tab has NO un-pushed local edits
 * (no pending debounce, no in-flight PUT) so a remote adopt can never stomp a
 * change we haven't saved yet — active editors push (and resolve 409s); idle
 * tabs pull. Guarded by `applying` so the setState fan-out doesn't echo a push.
 */
async function pollPull(hash: string): Promise<void> {
  if (activeHash !== hash || !initialPullReady) return;
  if (pushTimer || pushInFlight) return;
  try {
    const res = await fetchStateIfNewer(currentVersion);
    if (activeHash !== hash || !res.changed) return;
    // A local edit may have landed during the request — if so, let it push
    // rather than clobbering it with the remote snapshot.
    if (pushTimer || pushInFlight) return;
    currentVersion = res.version;
    if (res.state) {
      applying = true;
      try {
        applyState(res.state);
      } finally {
        applying = false;
      }
    }
    useSyncStatus.getState().markSaved(res.updatedAt || Date.now());
  } catch (err) {
    // Transient (offline blip, function cold start) — the next tick retries;
    // don't flip the sync indicator to error for a poll miss.
    console.warn('[stateSync] poll failed:', err);
  }
}

function startPolling(hash: string): void {
  stopPolling();
  // No point polling a backgrounded tab — onVisibility resumes + pulls once on
  // return to foreground.
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  pollTimer = setInterval(() => void pollPull(hash), POLL_INTERVAL_MS);
}

function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/**
 * Pull state from server and apply to each store. Returns true if the server
 * had data (we hydrated), false if server was empty. Always records the
 * server's version as our concurrency baseline.
 */
export async function pullAndApply(hash: string): Promise<boolean> {
  let pull;
  try {
    pull = await fetchState(hash);
  } catch (err) {
    console.warn('[stateSync] pull failed:', err);
    // Don't block pushes forever on a transient pull failure — but keep
    // version 0 so the first write is treated as a (conditional) seed.
    initialPullReady = true;
    return false;
  }
  currentVersion = pull.version;
  if (!pull.state) {
    initialPullReady = true;
    return false;
  }
  applying = true;
  try {
    applyState(pull.state);
  } finally {
    applying = false;
  }
  initialPullReady = true;
  return true;
}

/**
 * Fire-and-forget blob garbage collection after a SUCCESSFUL hydrate. We wait
 * ~2.5s so this never races the initial render, then ask the server to drop any
 * stored blob not referenced by the freshly-loaded state. Call this only when
 * pullAndApply resolved true (i.e. we actually loaded the account's state).
 *
 * GUARD: we only issue the GC when the keep set is non-empty. An empty keep set
 * would mean either a brand-new/empty account or a failed load — in both cases
 * "delete everything not referenced" is wrong, so we skip the request entirely.
 * (gcBlobs on the server also no-ops on empty keep, but guarding here means we
 * never even make the call.)
 */
export function scheduleBlobGc(hash: string): void {
  setTimeout(() => {
    // Bail if the account changed (locked / switched) during the delay.
    if (activeHash !== hash) return;
    const keep = new Set<string>();
    // shared:-prefixed ids are proxies into ANOTHER account's storage — they
    // are never ours to keep (or collect).
    const add = (id?: string) => {
      if (id && !id.startsWith('shared:')) keep.add(id);
    };
    for (const tile of useLibraryStore.getState().tiles) {
      // Keep ALL blob variants, not just the active pointer — sweeping the
      // inactive background-removal variant used to break the orig/stripped
      // toggle (latent variant-sweep bug, now fixed).
      add(tile.imageBlobId);
      add(tile.origBlobId);
      add(tile.strippedBlobId);
    }
    // Every draft's layers count, not just the one on screen — a blob is live
    // if ANY draft references it.
    for (const draft of Object.values(useDraftsStore.getState().drafts)) {
      for (const layer of draft.design.layers) add(layer.imageBlobId);
    }
    // Plus the live view-store layers (mirror of the active draft; belt-and-
    // suspenders for an edit mid-write-through).
    for (const layer of useDesignStore.getState().layers) add(layer.imageBlobId);
    for (const cap of useCaptureStore.getState().capturedBlobs) {
      add(cap.blobKey);
    }
    // Refine threads reference their own result blobs (and the seed tile's blob
    // for the root turn). Keep every turn's blob so a thread the user is still
    // iterating on doesn't get its intermediate images swept out from under it.
    for (const turn of useRefineStore.getState().turns) {
      if (turn.imageBlobId && !turn.imageBlobId.startsWith('shared:')) {
        keep.add(turn.imageBlobId);
      }
    }
    // Assistant threads reference attached reference images and every
    // generated/refined image (refine results aren't saved to the library, so
    // they'd otherwise be swept out from under an in-progress conversation).
    for (const m of useAssistantStore.getState().messages) {
      if (m.kind === 'image' && m.imageBlobId && !m.imageBlobId.startsWith('shared:')) {
        keep.add(m.imageBlobId);
      } else if (m.kind === 'variants') {
        for (const v of m.variants) {
          if (v.imageBlobId && !v.imageBlobId.startsWith('shared:')) keep.add(v.imageBlobId);
        }
      }
    }
    // Sleeve plans reference blobs a piece's own tileId/layerId don't already
    // cover: the reference photo attached to a needsPhoto piece before it's
    // generated (no tile/layer exists yet), and the plan's optional style
    // anchor image.
    for (const plan of Object.values(useSleevePlanStore.getState().plans)) {
      add(plan.artDirection.styleAnchorBlobId);
      for (const piece of plan.pieces) add(piece.photoBlobId);
    }
    if (keep.size === 0) return; // never GC against empty/failed state
    void gcBlobs([...keep]);
  }, 2500);
}

/**
 * Subscribe each persisted store to push debounced state changes up to
 * /api/state. Returns a teardown function the gate calls on lock.
 */
export function startSync(hash: string): () => void {
  // Detach any prior subscribers/listeners WITHOUT resetting the version
  // baseline — hydrate sets currentVersion/initialPullReady immediately before
  // calling startSync, and the old `stopSync()` here used to wipe both right
  // back to 0/false, which left the first edit pushing a stale version (409) or
  // stuck on "saving…". Only the public stopSync (lock/unmount) clears baseline.
  detachSubscribers();
  activeHash = hash;
  const trigger = () => schedulePush(hash);

  unsubscribers = [
    // Drafts replace the arm/design/sessions view stores here: the binding
    // writes every view edit through into drafts[active] synchronously, so
    // subscribing to the drafts store sees them all — while an edit to a
    // FOREIGN (shared) draft never touches drafts{} and correctly does NOT
    // schedule an account push (it goes out via the collab channel instead).
    useDraftsStore.subscribe(trigger),
    useCaptureStore.subscribe(trigger),
    useSettingsStore.subscribe(trigger),
    useLibraryStore.subscribe(trigger),
    useRefineStore.subscribe(trigger),
    useAssistantStore.subscribe(trigger),
    useSleevePlanStore.subscribe(trigger),
  ];

  // Flush on tab-hide / page-unload so an edit in the debounce window isn't
  // lost when the user backgrounds or closes the tab. On return to foreground,
  // pull immediately (pull-on-focus) and resume the realtime poll — a tab that
  // sat in the background gets caught up the instant you look at it.
  // visibilitychange fires while the page is still alive (normal fetch);
  // pagehide is the last resort (keepalive so the request survives unload).
  onVisibility = () => {
    if (typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      stopPolling();
      void flushSync(hash, false);
    } else {
      void pollPull(hash);
      startPolling(hash);
    }
  };
  onPageHide = () => {
    stopPolling();
    void flushSync(hash, true);
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
  }

  // Kick off the realtime poll for the (already-visible) tab.
  startPolling(hash);

  return stopSync;
}

/** Remove subscribers, the debounce timer, and unload listeners — but keep the
 *  version baseline (currentVersion/initialPullReady) intact. Used by startSync
 *  to re-attach without losing the baseline hydrate just established. */
function detachSubscribers(): void {
  if (pushTimer) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  stopPolling();
  for (const u of unsubscribers) u();
  unsubscribers = [];
  if (typeof document !== 'undefined') {
    if (onVisibility) document.removeEventListener('visibilitychange', onVisibility);
    if (onPageHide) window.removeEventListener('pagehide', onPageHide);
  }
  onVisibility = null;
  onPageHide = null;
}

/** Full teardown on lock/unmount: detach everything AND reset the version
 *  baseline so the next account starts clean. */
export function stopSync(): void {
  detachSubscribers();
  activeHash = null;
  initialPullReady = false;
  currentVersion = 0;
}

/** Push immediately, bypassing debounce — useful before lock/reload/seed.
 *  keepalive is only for the page-unload (pagehide) path; normal flushes use a
 *  regular fetch (keepalive fetches are size-capped and flaky mid-session). */
export async function flushSync(hash: string, keepalive = false): Promise<void> {
  if (pushTimer) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
  pushInFlight = true;
  try {
    const result = await pushState(hash, snapshot(), currentVersion, keepalive);
    if (result.ok) {
      currentVersion = result.version;
      useSyncStatus.getState().markSaved(result.updatedAt || Date.now());
    } else {
      // Conflict on flush: don't clobber the newer server state. The next
      // unlock re-pulls it. (Rare: only on a seed race between two devices.)
      currentVersion = result.version;
      useSyncStatus
        .getState()
        .setPhase('conflict', 'newer changes exist on another device');
    }
  } catch (err) {
    console.warn('[stateSync] flush failed:', err);
    useSyncStatus
      .getState()
      .setPhase('error', err instanceof Error ? err.message : 'save failed');
  } finally {
    pushInFlight = false;
  }
}
