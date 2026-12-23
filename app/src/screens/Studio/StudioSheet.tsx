// The ONE mobile bottom surface for the studio. Replaces the two stacked accordions (StudioMobileSheet +
// SleevePlanPanel's mobile branch) with a single transform-animated overlay
// sheet: tabs layers · inspector · plan, pinned generate footer, three snap
// detents (peek 48px / half ~48% / full workspace−56px).
//
// The design invariant this file exists to protect: the WebGL canvas below is
// NEVER resized by sheet motion. The sheet is a fixed-height absolutely
// positioned element moved ONLY by translateY; every snap/drag writes an
// un-transitioned `--sheet-visible` CSS var the inner layout (scroll-body
// heights, the plan tab's pinned footer) derives from — content reflows once
// per snap, the transform animates.
//
// All snap math is in MEASURED px from a ResizeObserver on the workspace
// (Studio passes workspaceH) — no dvh, so iOS toolbar drift can't desync the
// detents from the real viewport.
//
// Non-modal: no portal, no backdrop — the canvas above the sheet's visible
// edge stays live at every snap. NOT a BottomSheet (snap ≠ dismiss).

import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Plus, Sparkles } from 'lucide-react';
import { Inspector } from './Inspector';
import { MobileLayersList } from './MobileLayersList';
import { PlanPaneContent, useSettledUnplaced } from '../../components/SleevePlanPanel';
import { AssistantConversation } from '../../components/AssistantConversation';
import { SleeveChatControls, confirmAndStartNewThread } from '../../components/SleeveChatControls';
import { useDesignStore } from '../../stores/designStore';
import { useDraftsStore } from '../../stores/draftsStore';
import { useSleevePlanStore } from '../../stores/sleevePlanStore';
import { useLibraryStore } from '../../stores/libraryStore';
import {
  useAssistantUiStore,
  resolveSleeveThreadId,
} from '../../stores/assistantUiStore';
import {
  useStudioViewStore,
  type SheetSnap,
  type SheetTab,
} from '../../stores/studioViewStore';
import { useBackClose } from '../../hooks/useBackClose';
import { useKeyboardInset } from '../../hooks/useKeyboardInset';
import { useHealth } from '../../lib/ai';
import { frameStudioAt } from '../../lib/studioFraming';
import { layerDisplayName } from '../../lib/layerName';

// ── Geometry ────────────────────────────────────────────────────
// Shared with Studio's mobile branch (dock inset + chrome riser use the same
// numbers). Reference: 390×844 → workspace ≈ 695 → sheetH ≈ 639, half ≈ 334.

export const PEEK_PX = 48; // byte-compatible with the old collapsed handle row
const TAB_ROW_PX = 44;
/** Full always leaves the Arm3D view-pill row tappable. */
const FULL_TOP_GAP_PX = 56;

export type SheetGeometry = { peekPx: number; halfPx: number; sheetH: number };

export function sheetGeometry(workspaceH: number): SheetGeometry {
  const sheetH = Math.max(workspaceH - FULL_TOP_GAP_PX, PEEK_PX);
  // clamp(320px, 0.48 × workspaceH, sheetH − 44px): a selected piece mid-arm
  // stays on screen at half WITHOUT any camera compensation. If real-device
  // QA shows clipping, the lever is lowering halfPx — never the camera.
  const halfPx = Math.min(
    Math.max(320, Math.round(0.48 * workspaceH)),
    Math.max(sheetH - TAB_ROW_PX, PEEK_PX),
  );
  return { peekPx: PEEK_PX, halfPx, sheetH };
}

export function sheetVisiblePx(snap: SheetSnap, g: SheetGeometry): number {
  return snap === 'peek' ? g.peekPx : snap === 'half' ? g.halfPx : g.sheetH;
}

const SNAP_TRANSITION = 'transform 260ms cubic-bezier(0.32, 0.72, 0, 1)';

// ── Component ───────────────────────────────────────────────────────────────

export function StudioSheet({
  workspaceH,
  readOnly,
  onDelete,
}: {
  workspaceH: number;
  readOnly: boolean;
  onDelete?: (id: string, name?: string) => void;
}) {
  const snap = useStudioViewStore((s) => s.sheetSnap);
  const storedTab = useStudioViewStore((s) => s.sheetTab);
  const setSheet = useStudioViewStore((s) => s.setSheet);
  const planSubview = useStudioViewStore((s) => s.planSubview);
  const activeRegion = useDesignStore((s) => s.activeRegion);
  const layers = useDesignStore((s) => s.layers);
  const selectedId = useDesignStore((s) => s.selectedId);
  const tiles = useLibraryStore((s) => s.tiles);
  const draftId = useDraftsStore((s) => s.activeDraftId);
  const plan = useSleevePlanStore((s) => (draftId ? s.plans[draftId] : undefined));
  // Peek chips + plan-tab badge share the plan pane's drag-settled solver
  // snapshot (never a raw per-frame resolvePlan). `removed` = pieces whose
  // block the user took off the arm (undo / layer delete) — a different truth
  // from solver-unplaced, but every bit as much a "this plan isn't fully on
  // the arm" warning, so it lights the same amber dot.
  const { unplaced, removed } = useSettledUnplaced(draftId, plan);

  // Plan is arm-only and edit-only; a stored 'plan' tab CLAMPS at render when
  // illegal (region flip to back, view-role share) — the stored value
  // survives so flipping back restores it.
  const planTabAvailable = activeRegion === 'arm' && !readOnly;
  const tab: SheetTab = storedTab === 'plan' && !planTabAvailable ? 'layers' : storedTab;
  const raised = snap !== 'peek';

  const g = sheetGeometry(workspaceH);
  const visiblePx = sheetVisiblePx(snap, g);

  const selected = layers.find((l) => l.id === selectedId);
  const totalHours = plan ? plan.pieces.reduce((sum, p) => sum + p.estHours, 0) : 0;

  // ── Sleeve chat (stage 4) ─────────────────────────────────────────────────
  // The plan tab hosts the SAME sleeve conversation as the Pieces drawer's
  // chat lane: both resolve assistantUiStore.activeSleeveThreadId, so they are
  // two views of one thread (only one screen mounts at a time, and
  // busyByThread keeps run state host-independent). Resolved lazily — the
  // resolver CREATES a thread, so don't touch it until the chat subview is
  // actually in front of the user.
  const { health } = useHealth();
  const chatAvailable = !!health?.chat;
  const activeSleeveThreadId = useAssistantUiStore((s) => s.activeSleeveThreadId);
  const [sleeveThreadId, setSleeveThreadId] = useState<string | null>(null);
  useEffect(() => {
    if (raised && tab === 'plan' && planSubview === 'chat' && chatAvailable) {
      setSleeveThreadId(resolveSleeveThreadId());
    }
  }, [raised, tab, planSubview, chatAvailable, activeSleeveThreadId]);

  // Entering chat below full springs the sheet to FULL — a conversation needs
  // room; the user may drag back to half afterwards. Only the ENTRY
  // forces it: the list footer's "refine in chat" cross-link keeps the
  // current snap, since the footer is only reachable at half/full anyway.
  const enterChat = useCallback((forceFull: boolean) => {
    const sv = useStudioViewStore.getState();
    sv.setPlanSubview('chat');
    if (forceFull && sv.sheetSnap !== 'full') sv.setSheet({ snap: 'full' });
  }, []);

  // ── Selection choreography ─────────────────────────────────────────
  // Safe as a plain selectedId-transition subscription: Arm3D resolves
  // selection on pointer-UP (a still tap ≤5px), so this can never fire
  // mid-drag. Programmatic selects (plan rows, blockout reblocks — and stage
  // 3's placement) run inside a suppressSelectionSpring window; the flag is
  // read here, not consumed (the setters clear it in their own finally).
  useEffect(() => {
    return useDesignStore.subscribe((state, prev) => {
      if (state.selectedId === prev.selectedId) return;
      const sv = useStudioViewStore.getState();
      if (sv.suppressSelectionSpring) return;
      if (!state.selectedId) return; // deselect never moves the sheet
      if (sv.sheetSnap === 'peek') {
        // Selection at peek springs to half ON the inspector — the brief's
        // "tap a piece, get its numbers, keep the arm in view".
        sv.setSheet({ snap: 'half', tab: 'inspector' });
      } else {
        // Raised: switch to inspector on a selection CHANGE only (this
        // subscription only fires on change), snap stays put.
        sv.setSheet({ tab: 'inspector' });
      }
    });
  }, []);

  // ── Keyboard ───────────────────────────────────────────────────────
  // A focused input (inspector numerics today, the chat composer in stage 4)
  // forces FULL for the keyboard's lifetime; the previous snap is restored on
  // close. Grabber drags are disabled while kb > 0 (see onGrabDown).
  const kb = useKeyboardInset();
  const kbRef = useRef(kb);
  kbRef.current = kb;
  const kbPrevSnapRef = useRef<SheetSnap | null>(null);
  useEffect(() => {
    const sv = useStudioViewStore.getState();
    if (kb > 0) {
      const cur = sv.sheetSnap;
      if (cur !== 'peek' && cur !== 'full' && kbPrevSnapRef.current == null) {
        kbPrevSnapRef.current = cur;
        sv.setSheet({ snap: 'full' });
      }
    } else {
      const prev = kbPrevSnapRef.current;
      kbPrevSnapRef.current = null;
      if (prev && sv.sheetSnap === 'full') sv.setSheet({ snap: prev });
    }
  }, [kb]);

  // Programmatic collapse blurs the focused input FIRST (so the keyboard
  // restore effect can't fight the collapse), then animates.
  const collapseToPeek = useCallback(() => {
    kbPrevSnapRef.current = null;
    (document.activeElement as HTMLElement | null)?.blur?.();
    useStudioViewStore.getState().setSheet({ snap: 'peek' });
  }, []);

  // ── Plan-commit choreography — Studio host of the sleeve chat ──────
  // fresh: frame the live camera at the blockout, then (once the blockout
  // paint lands, ~250ms) drop to the list subview at HALF — the fresh plan
  // rows are the receipt, the arm fills the top half. revision: frame only,
  // stay in chat at the current snap — a mid-conversation edit must never
  // eject the user.
  const onPlanCommitted = useCallback((angle: number | null, kind: 'fresh' | 'revision') => {
    if (angle != null) frameStudioAt(angle);
    if (kind !== 'fresh') return;
    window.setTimeout(() => {
      kbPrevSnapRef.current = null;
      (document.activeElement as HTMLElement | null)?.blur?.();
      const sv = useStudioViewStore.getState();
      sv.setPlanSubview('list');
      sv.setSheet({ snap: 'half' });
    }, 250);
  }, []);

  // ── Back gesture: back collapses a raised sheet to peek; the next
  // back leaves Studio. Nested sheets (stage 3's add sheet, chat history)
  // stack their own sentinels above via BottomSheet's built-in useBackClose.
  useBackClose(raised, collapseToPeek);

  // ── Grabber drag (peek row + raised grabber strip) ────────────────────────
  // 1:1 translateY tracking clamped to [peek…full], direct DOM writes (no
  // React state per move); release snaps to the nearest detent, or the next
  // detent in the flick direction when |vy| > 0.5 px/ms. Never dismisses.
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const geoRef = useRef(g);
  geoRef.current = g;
  const dragRef = useRef<{
    startY: number;
    startVisible: number;
    dragging: boolean;
    lastY: number;
    lastT: number;
    vy: number; // +down / −up, px per ms
  } | null>(null);
  const suppressClickRef = useRef(false);
  // Content mount window: the tab row + panes render whenever the sheet is
  // raised, PLUS while a drag from peek is revealing them, PLUS ~320ms after
  // a collapse so the interior doesn't blank out mid-animation.
  const [dragActive, setDragActive] = useState(false);
  const dragActiveRef = useRef(false);
  const [linger, setLinger] = useState(false);
  useEffect(() => {
    if (raised) {
      setLinger(true);
      return;
    }
    if (!linger) return;
    const t = setTimeout(() => setLinger(false), 320);
    return () => clearTimeout(t);
  }, [raised, linger]);
  const contentMounted = raised || dragActive || linger;

  const applyVisible = useCallback((px: number) => {
    const el = sheetRef.current;
    if (!el) return;
    el.style.transform = `translateY(${geoRef.current.sheetH - px}px)`;
    el.style.setProperty('--sheet-visible', `${px}px`);
  }, []);

  const onGrabDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (kbRef.current > 0) return; // no drags under the keyboard
      // The peek row hosts a real button ('+') — leave its taps alone.
      if ((e.target as HTMLElement).closest('button')) return;
      const sv = useStudioViewStore.getState();
      dragRef.current = {
        startY: e.clientY,
        startVisible: sheetVisiblePx(sv.sheetSnap, geoRef.current),
        dragging: false,
        lastY: e.clientY,
        lastT: performance.now(),
        vy: 0,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [],
  );

  const onGrabMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d) return;
      const dy = d.startY - e.clientY; // + = finger moved up = more visible
      if (!d.dragging) {
        if (Math.abs(dy) < 6) return; // still a tap until real travel
        d.dragging = true;
        if (sheetRef.current) sheetRef.current.style.transition = 'none';
      }
      if (!dragActiveRef.current) {
        dragActiveRef.current = true;
        setDragActive(true); // mount the panes a drag-from-peek is revealing
      }
      const now = performance.now();
      const dt = now - d.lastT;
      if (dt > 0) d.vy = (e.clientY - d.lastY) / dt;
      d.lastY = e.clientY;
      d.lastT = now;
      const geo = geoRef.current;
      applyVisible(Math.min(geo.sheetH, Math.max(geo.peekPx, d.startVisible + dy)));
    },
    [applyVisible],
  );

  const onGrabEnd = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      dragRef.current = null;
      if (dragActiveRef.current) {
        dragActiveRef.current = false;
        setDragActive(false);
      }
      if (!d?.dragging) return;
      // A real drag's release also fires a click on the peek row — swallow
      // exactly that one. Cleared on a microtask-ish timer too, because a
      // pointerCANCEL ends the drag without ever firing a click.
      suppressClickRef.current = true;
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 150);
      const geo = geoRef.current;
      if (sheetRef.current) sheetRef.current.style.transition = SNAP_TRANSITION;
      const cur = Math.min(
        geo.sheetH,
        Math.max(geo.peekPx, d.startVisible + (d.startY - e.clientY)),
      );
      let next: SheetSnap;
      if (Math.abs(d.vy) > 0.5) {
        // Flick: next detent in the flick direction (vy < 0 = upward flick).
        next = d.vy < 0 ? (cur < geo.halfPx ? 'half' : 'full') : cur > geo.halfPx ? 'half' : 'peek';
      } else {
        const detents: Array<[SheetSnap, number]> = [
          ['peek', geo.peekPx],
          ['half', geo.halfPx],
          ['full', geo.sheetH],
        ];
        next = detents.reduce((best, cand) =>
          Math.abs(cand[1] - cur) < Math.abs(best[1] - cur) ? cand : best,
        )[0];
      }
      useStudioViewStore.getState().setSheet({ snap: next });
      applyVisible(sheetVisiblePx(next, geo));
    },
    [applyVisible],
  );

  const dragHandlers = {
    onPointerDown: onGrabDown,
    onPointerMove: onGrabMove,
    onPointerUp: onGrabEnd,
    onPointerCancel: onGrabEnd,
  };

  const expandToHalf = useCallback(() => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    // Remembered tab: setSheet without a tab patch keeps sheetTab.
    useStudioViewStore.getState().setSheet({ snap: 'half' });
  }, []);

  // Workspace not measured yet (first layout frame) — geometry would be
  // degenerate; the sheet appears next frame.
  if (workspaceH <= 0) return null;

  const tabBtn = (id: SheetTab, label: string, testid: string, badge?: boolean) => (
    <button
      key={id}
      aria-pressed={tab === id}
      data-testid={testid}
      onClick={() => setSheet({ tab: id })}
      className={
        'relative h-7 rounded-md px-2.5 text-xs transition-colors ' +
        (tab === id
          ? 'bg-[var(--bg-3)] text-[var(--text-0)]'
          : 'text-[var(--text-2)] hover:text-[var(--text-0)]')
      }
    >
      {label}
      {badge && (
        <span
          aria-hidden
          className="absolute right-0 top-0.5 h-1.5 w-1.5 rounded-full bg-[var(--warning)]"
        />
      )}
    </button>
  );

  return (
    <div
      ref={sheetRef}
      data-testid="studio-sheet"
      data-snap={snap}
      data-tab={tab}
      className="absolute inset-x-0 bottom-0 z-20 flex flex-col rounded-t-xl border-t border-[var(--border)] bg-[var(--bg-1)] shadow-[0_-20px_40px_rgba(0,0,0,0.6)] will-change-transform motion-reduce:!transition-none"
      style={
        {
          height: g.sheetH,
          transform: `translateY(${g.sheetH - visiblePx}px)`,
          transition: SNAP_TRANSITION,
          '--sheet-visible': `${visiblePx}px`,
        } as React.CSSProperties
      }
    >
      {!raised ? (
        /* Peek row — byte-compatible with the old collapsed handle row (48px,
           aria-label kept verbatim). div-with-role rather than <button> so the
           nested '+' button stays valid HTML. Doubles as the drag surface. */
        <div
          role="button"
          tabIndex={0}
          aria-label="expand studio panel"
          onClick={expandToHalf}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              expandToHalf();
            }
          }}
          {...dragHandlers}
          style={{ touchAction: 'none' }}
          className="flex h-12 shrink-0 cursor-pointer items-center gap-2 px-3"
        >
          <div className="h-1 w-9 shrink-0 rounded-full bg-[var(--border-strong)]" />
          <span className="eyebrow shrink-0">layers · {layers.length}</span>
          <span className="min-w-0 flex-1 truncate text-xs text-[var(--text-1)]">
            {selected ? layerDisplayName(selected, tiles) : ''}
          </span>
          {/* Plan at-a-glance chips — absorb the deleted plan bar's duties. */}
          {planTabAvailable && plan && (
            <span className="chip numeric shrink-0 text-[9px]" data-testid="peek-plan-chip">
              {plan.pieces.length}pc · {totalHours.toFixed(1)}h
            </span>
          )}
          {planTabAvailable && plan && unplaced.length > 0 && (
            <span
              className="chip shrink-0 border-[var(--warning)]/50 text-[9px] text-[var(--warning)]"
              data-testid="peek-unplaced-chip"
            >
              {unplaced.length} unplaced
            </span>
          )}
          {!readOnly && (
            <button
              type="button"
              aria-label="add a piece"
              data-testid="studio-sheet-add"
              onClick={(e) => {
                e.stopPropagation();
                // Stage 3: the in-Studio add sheet — the library grid over
                // the live arm, no navigation.
                useStudioViewStore.getState().requestAdd({ tab: 'pieces' });
              }}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--bg-2)] text-[var(--text-1)]"
            >
              <Plus size={16} strokeWidth={1.5} />
            </button>
          )}
          <span className="shrink-0 text-[var(--text-2)]">
            <ChevronUp size={16} />
          </span>
        </div>
      ) : (
        /* Grabber strip (48px) — the raised drag surface; keeps the header
           math identical to the peek row's height. */
        <div
          {...dragHandlers}
          style={{ touchAction: 'none' }}
          className="flex h-12 shrink-0 cursor-grab items-center justify-center"
        >
          <div className="h-1 w-9 rounded-full bg-[var(--border-strong)]" />
        </div>
      )}
      {/* Tab row + panes mount while raised, while a drag-from-peek reveals
          them, and for ~320ms after a collapse (so the interior doesn't blank
          mid-animation). Within that window, panes stay mounted across tab
          flips via display:none (the shipped StudioMobileSheet pattern —
          inspector drafts, list scroll, stage 4's composer survive). */}
      {contentMounted && (
        <>
          {/* Tab row: pills left, collapse chevron right (aria kept verbatim).
              On the plan tab a right-aligned list|chat segment picks the
              subview (stage 4) — chat gated on the same health.chat check
              CreatePanel uses. */}
          <div className="flex h-11 shrink-0 items-center gap-2 px-3">
            <div className="flex items-center gap-1">
              {tabBtn('layers', 'layers', 'studio-sheet-tab-layers')}
              {tabBtn('inspector', 'inspector', 'studio-sheet-tab-inspector')}
              {planTabAvailable &&
                tabBtn(
                  'plan',
                  'plan',
                  'studio-sheet-tab-plan',
                  unplaced.length > 0 || removed.length > 0,
                )}
            </div>
            <div className="ml-auto flex items-center gap-1.5">
              {tab === 'plan' && planTabAvailable && (
                <div className="pill-group pill-group-sm" role="tablist" aria-label="plan view">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={planSubview === 'list'}
                    data-testid="plan-subview-list"
                    onClick={() => useStudioViewStore.getState().setPlanSubview('list')}
                  >
                    list
                  </button>
                  {chatAvailable && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={planSubview === 'chat'}
                      data-testid="plan-subview-chat"
                      onClick={() => enterChat(true)}
                    >
                      chat
                    </button>
                  )}
                </div>
              )}
              <button
                aria-label="collapse panel"
                onClick={collapseToPeek}
                className="flex h-8 w-8 items-center justify-center text-[var(--text-2)]"
              >
                <ChevronDown size={16} />
              </button>
            </div>
          </div>

          {/* Panes: all kept mounted, toggled with display:none + aria-hidden
              (the shipped StudioMobileSheet pattern — inspector drafts, list
              scroll, and stage 4's chat composer survive tab flips). Scroll
              bodies derive height from --sheet-visible so they reflow once
              per snap, not per animation frame. */}
          <div
            style={{
              display: tab === 'layers' ? 'block' : 'none',
              height: `max(0px, calc(var(--sheet-visible) - ${PEEK_PX + TAB_ROW_PX}px))`,
            }}
            aria-hidden={tab !== 'layers'}
            className="overscroll-contain"
          >
            <MobileLayersList onDelete={onDelete} />
          </div>
          <div
            style={{
              display: tab === 'inspector' ? 'flex' : 'none',
              height: `max(0px, calc(var(--sheet-visible) - ${PEEK_PX + TAB_ROW_PX}px))`,
            }}
            aria-hidden={tab !== 'inspector'}
            className="flex-col overflow-y-auto overscroll-contain"
          >
            <Inspector onDelete={onDelete} />
          </div>
          {planTabAvailable && (
            <div
              style={{ display: tab === 'plan' ? 'block' : 'none' }}
              aria-hidden={tab !== 'plan'}
            >
              {/* Both subviews stay mounted (display:none) so the chat
                  composer's draft and the list's scroll survive list↔chat
                  flips — the same keepMounted judgement as the tabs above.
                  The list subview owns the pinned generate footer; in chat
                  the composer is the bottom element (no stacking). */}
              <div
                style={{ display: planSubview === 'list' ? 'block' : 'none' }}
                aria-hidden={planSubview !== 'list'}
              >
                {plan ? (
                  <PlanPaneContent
                    host="sheet"
                    onGenerateAllAccepted={collapseToPeek}
                    onOpenChat={chatAvailable ? () => enterChat(false) : undefined}
                  />
                ) : (
                  <PlanIntro onStart={() => enterChat(true)} />
                )}
              </div>
              <div
                style={{
                  display: planSubview === 'chat' ? 'flex' : 'none',
                  height: `max(0px, calc(var(--sheet-visible) - ${PEEK_PX + TAB_ROW_PX}px))`,
                }}
                aria-hidden={planSubview !== 'chat'}
                className="min-h-0 flex-col"
              >
                {/* 36px control row — eyebrow + history/new, shared with the
                    Pieces drawer so thread management exists exactly once. */}
                <SleeveChatControls
                  chatThreadId={sleeveThreadId}
                  onThreadChange={setSleeveThreadId}
                />
                {plan && (
                  /* Slim pinned banner: the plan this conversation is editing,
                     one tap back to its rows. */
                  <button
                    type="button"
                    data-testid="chat-view-plan"
                    onClick={() => useStudioViewStore.getState().setPlanSubview('list')}
                    className="mx-3 flex h-8 shrink-0 items-center justify-between rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-2.5 text-[11px] text-[var(--text-1)]"
                  >
                    <span className="numeric truncate">
                      {plan.pieces.length}pc · {totalHours.toFixed(1)}h on your arm
                    </span>
                    <span className="shrink-0 font-medium text-[var(--accent)]">view plan</span>
                  </button>
                )}
                {chatAvailable && sleeveThreadId ? (
                  <AssistantConversation
                    threadId={sleeveThreadId}
                    embedded
                    onPlanCommitted={onPlanCommitted}
                    onStartFresh={() =>
                      void confirmAndStartNewThread('sleeve', sleeveThreadId).then(
                        (id) => id && setSleeveThreadId(id),
                      )
                    }
                  />
                ) : (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
                    <Sparkles size={20} strokeWidth={1.4} className="text-[var(--text-3)]" />
                    <p className="text-xs leading-relaxed text-[var(--text-2)]">
                      the assistant needs an openai key on the server to plan a sleeve
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// No-plan planner intro — the sleeve planner's always-visible entry (D2's
// discoverability graft): the plan tab renders on the arm whether or not a
// plan exists yet.
function PlanIntro({ onStart }: { onStart: () => void }) {
  return (
    <div
      className="flex flex-col items-start gap-2 overflow-y-auto p-4"
      style={{ height: `max(0px, calc(var(--sheet-visible) - ${PEEK_PX + TAB_ROW_PX}px))` }}
    >
      <div className="eyebrow">sleeve plan</div>
      <p className="text-xs leading-relaxed text-[var(--text-2)]">
        describe a theme — you&apos;ll get a 10-piece plan blocked out on this arm.
      </p>
      <button
        type="button"
        className="btn btn-primary mt-1"
        data-testid="plan-start"
        // Stage 4: the plan tab hosts the sleeve conversation itself — the
        // CTA flips straight to the chat subview. No
        // navigation, the arm stays in view the whole time.
        onClick={onStart}
      >
        plan my sleeve
      </button>
    </div>
  );
}
