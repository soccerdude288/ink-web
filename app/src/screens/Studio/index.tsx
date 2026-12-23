import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GitFork, X } from 'lucide-react';
import { LayersStrip } from './LayersStrip';
import { Inspector } from './Inspector';
import { ArmPreview3D } from './ArmPreview3D';
import { BackPreview3D } from './BackPreview3D';
import { StudioSheet, sheetGeometry, sheetVisiblePx } from './StudioSheet';
import { ChromeRiser } from './ChromeRiser';
import { StudioAddSheet } from './StudioAddSheet';
import { AddDesktopModal } from './AddDesktopModal';
import { toast } from '../../stores/toastStore';
import { SleevePlanPanel } from '../../components/SleevePlanPanel';
import { useDesignStore } from '../../stores/designStore';
import { useStudioViewStore } from '../../stores/studioViewStore';
import { useArmStore } from '../../stores/armStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useDraftsStore, type SharedDraftRef } from '../../stores/draftsStore';
import { useIsMobile, useIsCoarsePointer } from '../../hooks/useViewport';
import { isDefaultArm } from '../../lib/arm';
import { layerDisplayName } from '../../lib/layerName';
import { useLibraryStore } from '../../stores/libraryStore';
import { forkShared, dismissShare } from '../../lib/collabSync';
import { Arm3D } from '../../components/Arm3D';
import { Back3D } from '../../components/Back3D';
import { navigate } from '../../lib/router';
import { useGenJobsStore } from '../../stores/genJobsStore';
import { layerRegion, type BodyRegion } from '../../lib/types';

// Segmented control to switch the editing surface (arm | back). Reads/writes
// designStore.activeRegion; switching also clears selection (handled in the
// store) so a stale outline doesn't paint on the other surface.
const REGIONS: { id: BodyRegion; label: string }[] = [
  { id: 'arm', label: 'arm' },
  { id: 'back', label: 'back' },
];

// One component, two position classes: desktop keeps the top-3 center slot it
// has always had; mobile drops to a second row (top-12) below Arm3D's view
// pill + utility trio so the two rows never sandwich/overlap on a 320px canvas.
function SurfaceSwitch({ positionClass }: { positionClass: string }) {
  const activeRegion = useDesignStore((s) => s.activeRegion);
  const setActiveRegion = useDesignStore((s) => s.setActiveRegion);
  return (
    <div className={positionClass + ' text-[11px]'} data-testid="surface-switch">
      <div className="pill-group" aria-label="body surface">
        {REGIONS.map((r) => (
          <button
            key={r.id}
            // Explicit aria-label so the accessible name is "arm surface" /
            // "back surface" — distinct from Arm3D's "front/side/back" camera
            // VIEW chips, which also expose a button literally named "back".
            // Keeping the names disjoint avoids a strict-locator collision in
            // the existing studio spec (and reads clearer for screen readers).
            aria-label={`${r.label} surface`}
            aria-pressed={activeRegion === r.id}
            data-testid={`surface-${r.id}`}
            onClick={() => setActiveRegion(r.id)}
            title={`edit the ${r.label}`}
          >
            {r.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// Renders the active surface's store-bound 3D preview. Each surface only shows
// + edits the layers scoped to its region (filtering lives in the wrappers).
// `dockInsetPx`/`dockHidden` (mobile only) ride the surface's bottom control
// dock on the StudioSheet's visible edge.
function SurfacePreview({
  fill,
  interactive,
  dockInsetPx,
  dockHidden,
}: {
  fill?: boolean;
  interactive?: boolean;
  dockInsetPx?: number;
  dockHidden?: boolean;
}) {
  const activeRegion = useDesignStore((s) => s.activeRegion);
  return activeRegion === 'back' ? (
    <BackPreview3D
      fill={fill}
      interactive={interactive}
      dockInsetPx={dockInsetPx}
      dockHidden={dockHidden}
    />
  ) : (
    <ArmPreview3D
      fill={fill}
      interactive={interactive}
      dockInsetPx={dockInsetPx}
      dockHidden={dockHidden}
    />
  );
}

// View-role shared draft: the surface stays fully navigable (orbit / zoom /
// select — the inspector still shows a piece's numbers) but is genuinely
// inert: NO drag/resize/rotate callbacks are attached at all, and
// editable={false} strips the resize pips + edit hints inside the canvas.
// Deliberately a separate tiny wrapper instead of a flag on ArmPreview3D /
// BackPreview3D so the own-draft gesture path stays byte-identical.
function ReadOnlySurfacePreview({
  dockInsetPx,
  dockHidden,
}: {
  dockInsetPx?: number;
  dockHidden?: boolean;
} = {}) {
  const activeRegion = useDesignStore((s) => s.activeRegion);
  const arm = useArmStore((s) => s.arm);
  const layers = useDesignStore((s) => s.layers);
  const selectedId = useDesignStore((s) => s.selectedId);
  const select = useDesignStore((s) => s.select);
  const visibleLayers = useMemo(
    () => layers.filter((l) => layerRegion(l) === activeRegion && !l.hidden),
    [layers, activeRegion],
  );
  const onSelect = useCallback((id: string | null) => select(id), [select]);
  return activeRegion === 'back' ? (
    <Back3D
      layers={visibleLayers}
      fill
      selectedId={selectedId}
      onSelect={onSelect}
      editable={false}
      dockInsetPx={dockInsetPx}
      dockHidden={dockHidden}
    />
  ) : (
    <Arm3D
      arm={arm}
      layers={visibleLayers}
      fill
      selectedId={selectedId}
      onSelect={onSelect}
      editable={false}
      dockInsetPx={dockInsetPx}
      dockHidden={dockHidden}
    />
  );
}

// "shared by @owner · view only|can edit" chip pinned to the canvas's top-left
// area (below the 3D view row), plus the fork entry for edit-role grantees.
function SharedByChip({ share }: { share: SharedDraftRef }) {
  return (
    <div className="absolute left-2 top-12 z-20 flex max-w-[70%] flex-wrap items-center gap-1.5 sm:left-3">
      <span className="chip max-w-full" data-testid="shared-by-chip">
        <span className="truncate">
          shared by @{share.ownerHandle} · {share.role === 'edit' ? 'can edit' : 'view only'}
        </span>
      </span>
      {share.role === 'edit' && (
        <button
          className="chip chip-action hover:border-[var(--border-strong)]"
          data-testid="fork-shared"
          onClick={() => void forkShared(share)}
          title="copy this draft into your own drafts"
        >
          <GitFork size={11} strokeWidth={1.6} />
          fork to my drafts
        </button>
      )}
    </div>
  );
}

// Shown INSTEAD of the studio when the open shared draft was deleted by its
// owner (the collab poll got a tombstone 404).
function SharedTombstonePanel({ share }: { share: SharedDraftRef }) {
  return (
    <div
      className="flex h-full flex-col items-center justify-center gap-3 bg-[var(--bg-1)] p-6 text-center"
      data-testid="shared-tombstone"
    >
      <div className="eyebrow">shared draft</div>
      <div className="max-w-[300px] text-sm text-[var(--text-0)]">
        this shared draft was removed by @{share.ownerHandle}
      </div>
      <div className="max-w-[300px] text-xs text-[var(--text-2)]">
        {share.draftName ? `"${share.draftName}" is gone from their account.` : ''}
      </div>
      <button
        className="btn"
        data-testid="shared-tombstone-dismiss"
        onClick={() => void dismissShare(share)}
      >
        dismiss
      </button>
    </div>
  );
}

// Read-only twin of the empty-state card — no CTA, no measure link.
function ReadOnlyEmptyState({ owner }: { owner: string }) {
  const activeRegion = useDesignStore((s) => s.activeRegion);
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-20 z-10 flex justify-center px-4">
      <div className="pointer-events-auto max-w-[340px] rounded-lg border border-[var(--border)] bg-[var(--bg-1)]/90 px-4 py-4 text-center shadow-lg backdrop-blur">
        <div className="eyebrow">shared draft</div>
        <div className="mt-1 text-sm text-[var(--text-0)]">
          nothing on the {activeRegion === 'back' ? 'back' : 'arm'} yet.
        </div>
        <div className="mt-1 text-xs leading-relaxed text-[var(--text-2)]">
          @{owner} hasn't placed pieces on this surface.
        </div>
      </div>
    </div>
  );
}

// First-run card shown when the active surface has no pieces yet. Rendered as
// a DOM sibling of the canvas (Arm3D stays presentational). Floats near the
// bottom so the mannequin stays visible behind it; pointer-events pass through
// the wrapper so orbiting around the card still works.
function StudioEmptyState() {
  const activeRegion = useDesignStore((s) => s.activeRegion);
  const arm = useArmStore((s) => s.arm);
  const dismissed = useSettingsStore((s) => s.studioEmptyDismissed);
  const dismissStudioEmpty = useSettingsStore((s) => s.dismissStudioEmpty);
  const isBack = activeRegion === 'back';
  // Dismissal is permanent per device: multi-draft makes empty surfaces
  // routine, and the card blocks the mannequin. The add affordances remain
  // (layers-strip / sheet '+', header 'new piece', pieces tab).
  if (dismissed) return null;
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-20 z-10 flex justify-center px-4">
      <div
        className="pointer-events-auto relative max-w-[340px] rounded-lg border border-[var(--border)] bg-[var(--bg-1)]/90 px-4 py-4 text-center shadow-lg backdrop-blur"
        data-testid="studio-empty-state"
      >
        <button
          className="absolute right-1.5 top-1.5 flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-2)] transition-colors hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]"
          aria-label="dismiss"
          data-testid="studio-empty-dismiss"
          onClick={dismissStudioEmpty}
        >
          <X size={14} strokeWidth={1.6} />
        </button>
        <div className="eyebrow">studio</div>
        <div className="mt-1 text-sm text-[var(--text-0)]">
          {isBack ? 'a blank back.' : 'a blank canvas.'}
        </div>
        <div className="mt-1 text-xs leading-relaxed text-[var(--text-2)]">
          generate flash or upload your art, then drag it anywhere on your{' '}
          {isBack ? 'back' : 'arm'}.
        </div>
        <button
          className="btn btn-primary mt-3 w-full justify-center"
          data-testid="add-first-piece"
          // Stage 3: the in-Studio add flow (create tab) — no navigation.
          onClick={() => useStudioViewStore.getState().requestAdd({ tab: 'create' })}
        >
          + add your first piece
        </button>
        {isDefaultArm(arm) && (
          <div className="mt-2 text-[11px] text-[var(--text-3)]">
            sized to a default arm —{' '}
            <button
              className="text-[var(--text-2)] underline hover:text-[var(--text-0)]"
              onClick={() => navigate('measurements')}
            >
              measure yours
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// One-time gesture coach: the 3D surface's manipulation
// gestures were completely unadvertised on touch (every hint surface was
// !isMobile). On the FIRST layer selection ever, a transient pill near the
// selection teaches the three core gestures; it dismisses on tap or after
// ~4s and NEVER shows again (persisted per device in settingsStore, like the
// other one-time nudges). Copy is pointer-aware: touch gets the pinch
// vocabulary, desktop gets the keyboard/scroll one.
function GestureCoachMark() {
  const selectedId = useDesignStore((s) => s.selectedId);
  const shown = useSettingsStore((s) => s.gestureCoachShown);
  const setShown = useSettingsStore((s) => s.setGestureCoachShown);
  const coarse = useIsCoarsePointer();
  const [visible, setVisible] = useState(false);

  // Arm once: the first selection while the flag is unset raises the pill.
  useEffect(() => {
    if (selectedId && !shown) setVisible(true);
  }, [selectedId, shown]);

  const dismiss = useCallback(() => {
    setVisible(false);
    setShown();
  }, [setShown]);

  // Timeout counts as "seen" — the coach shows once, not
  // show-until-interacted.
  useEffect(() => {
    if (!visible) return;
    const t = setTimeout(dismiss, 4000);
    return () => clearTimeout(t);
  }, [visible, dismiss]);

  if (!visible || shown) return null;
  return (
    <button
      type="button"
      data-testid="gesture-coach"
      onClick={dismiss}
      // pointer-events-auto: on mobile this renders inside the ChromeRiser
      // (a pointer-events-none full-workspace layer riding the sheet edge).
      className="pointer-events-auto absolute bottom-24 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-full border border-[var(--border)] bg-[var(--bg-1)]/90 px-4 py-2 text-[11px] text-[var(--text-1)] shadow-lg backdrop-blur"
    >
      {coarse
        ? 'drag to move · corner to resize · twist to rotate'
        : 'drag to move · corner or scroll to resize · shift+drag to rotate'}
    </button>
  );
}

/**
 * Mobile Studio: the 3D arm canvas is the one
 * constant surface — mounted once, absolutely filling the workspace, never
 * resized. Everything else floats over it as transform-animated layers:
 *
 *   - StudioSheet: the ONE bottom surface (layers · inspector · plan),
 *     fixed-height, moved only by translateY. Replaces the two stacked
 *     accordions (StudioMobileSheet + SleevePlanPanel's mobile branch) whose
 *     height transitions resized the WebGL canvas on every toggle.
 *   - The Arm3D/Back3D control dock and Studio's own bottom-anchored overlays
 *     (empty state, gesture coach) ride the sheet's visible edge via
 *     dockInsetPx / ChromeRiser.
 *
 * All geometry is measured px from a ResizeObserver here (no dvh — iOS
 * toolbar drift can't desync the detents).
 */
function MobileStudioWorkspace({
  readOnly,
  foreignActive,
  regionHasLayers,
  onDelete,
}: {
  readOnly: boolean;
  foreignActive: SharedDraftRef | null;
  regionHasLayers: boolean;
  onDelete: (id: string, name?: string) => void;
}) {
  const wsRef = useRef<HTMLDivElement | null>(null);
  const [workspaceH, setWorkspaceH] = useState(0);
  useLayoutEffect(() => {
    const el = wsRef.current;
    if (!el) return;
    const measure = () => setWorkspaceH(el.clientHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Snap-level (not per-drag-frame) chrome positioning: the dock and riser
  // move once per snap with the sheet's own 260ms curve. Mid-drag the sheet
  // tracks the finger via direct DOM writes; chrome catches up on release.
  const snap = useStudioViewStore((s) => s.sheetSnap);
  const visiblePx = workspaceH > 0 ? sheetVisiblePx(snap, sheetGeometry(workspaceH)) : 0;
  const chromeHidden = snap === 'full';

  return (
    <div ref={wsRef} className="relative h-full overflow-hidden">
      {/* CANVAS LAYER — fills the workspace, never resized by sheet motion. */}
      <div className="absolute inset-0">
        {readOnly ? (
          <ReadOnlySurfacePreview dockInsetPx={visiblePx} dockHidden={chromeHidden} />
        ) : (
          <SurfacePreview fill interactive dockInsetPx={visiblePx} dockHidden={chromeHidden} />
        )}
        {/* On mobile the shared chip takes the top-12 left slot, so the
            surface switch yields to a lower row while a share is open. */}
        <SurfaceSwitch
          positionClass={
            'absolute left-1/2 z-10 -translate-x-1/2 ' +
            (foreignActive ? 'top-[5.25rem]' : 'top-12')
          }
        />
        {foreignActive && <SharedByChip share={foreignActive} />}
      </div>
      {/* Studio-owned bottom-anchored overlays ride the sheet edge. */}
      <ChromeRiser insetPx={visiblePx} hidden={chromeHidden}>
        {!readOnly && <GestureCoachMark />}
        {!regionHasLayers &&
          (readOnly ? (
            <ReadOnlyEmptyState owner={foreignActive?.ownerHandle ?? ''} />
          ) : (
            <StudioEmptyState />
          ))}
      </ChromeRiser>
      <StudioSheet workspaceH={workspaceH} readOnly={readOnly} onDelete={onDelete} />
      {/* The in-Studio ADD sheet (stage 3) — BottomSheet portal over the live
          canvas. No add affordances on read-only shares. */}
      {!readOnly && <StudioAddSheet />}
    </div>
  );
}

export function Studio() {
  const isMobile = useIsMobile();
  const select = useDesignStore((s) => s.select);
  const selectedId = useDesignStore((s) => s.selectedId);
  const removeLayer = useDesignStore((s) => s.removeLayer);
  const duplicateLayer = useDesignStore((s) => s.duplicateLayer);
  const undo = useDesignStore((s) => s.undo);
  const redo = useDesignStore((s) => s.redo);
  const activeRegion = useDesignStore((s) => s.activeRegion);
  // The open shared draft's ref (null while an own draft is active). View role
  // turns the whole studio read-only; a tombstone replaces it entirely.
  const foreignActive = useDraftsStore((s) => s.foreignActive);
  const readOnly = foreignActive?.role === 'view';
  // Empty-state trigger counts ALL layers on the surface (hidden ones too —
  // "you have pieces, they're just hidden" is not a blank canvas).
  const regionHasLayers = useDesignStore((s) =>
    s.layers.some((l) => layerRegion(l) === activeRegion),
  );

  // Wrap removeLayer so Studio can capture the layer's display name before
  // the store mutates, then route recovery through the app's ONE undo surface
  // (the 8s undo bar above the nav — stores/toastStore). The in-canvas
  // UndoToast this used to feed is gone (two competing undo
  // systems with different lifetimes).
  const deleteWithToast = useCallback(
    (id: string, name?: string) => {
      // Resolve the display name now, before the store update wipes it. The
      // keyboard-Delete path passes no name, so run the same tile-derived
      // display naming the lists use — the undo bar should never say
      // "piece · 9cm" when the strip showed the real piece name.
      const layer = useDesignStore.getState().layers.find((l) => l.id === id);
      const layerName =
        name ??
        (layer ? layerDisplayName(layer, useLibraryStore.getState().tiles) : 'layer');
      removeLayer(id);
      toast.undo(`deleted "${layerName}"`, () => useDesignStore.getState().undo());
    },
    [removeLayer],
  );

  // Keyboard shortcuts (desktop only — phones don't have keyboards meaningfully here).
  // View-role shared drafts keep only Escape (deselect) — every mutating
  // shortcut (undo/redo/duplicate/delete/tool/grid) is gated off.
  useEffect(() => {
    if (isMobile) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      // Topmost-first (cross-cutting gesture table): while the add modal is
      // open it owns Escape (AddDesktopModal closes itself) and every other
      // studio shortcut stands down.
      if (useStudioViewStore.getState().addOpen) return;
      if (e.metaKey || e.ctrlKey) {
        if (readOnly) return;
        const k = e.key.toLowerCase();
        if (k === 'z') {
          e.preventDefault();
          if (e.shiftKey) redo();
          else undo();
          return;
        }
        if (k === 'd' && selectedId) {
          e.preventDefault();
          duplicateLayer(selectedId);
        }
        return;
      }
      switch (e.key.toLowerCase()) {
        case 'escape':
          if (selectedId) {
            e.preventDefault();
            select(null);
          }
          break;
        // 'V' (setTool) and 'G' (toggleGrid) used to live here. Both wrote
        // store state that NO component reads — there is no grid overlay and
        // no second tool — so the keys did nothing while the '?' cheatsheet
        // advertised them. The store fields stay (they're persisted and synced)
        // until a real grid exists to read them.
        case 'backspace':
        case 'delete':
          if (selectedId && !readOnly) {
            e.preventDefault();
            deleteWithToast(selectedId);
          }
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isMobile, readOnly, selectedId, select, deleteWithToast, duplicateLayer, undo, redo]);

  // Flash payoff (stage 3): a run started from the in-Studio create tab
  // finishes while the user is looking at the arm — offer the grid back with
  // the fresh tiles on top instead of leaving them to guess where the images
  // went. (The Pieces host keeps its own skeleton/banner story.)
  useEffect(() => {
    if (readOnly) return;
    return useGenJobsStore.subscribe((state, prev) => {
      const done = state.jobs.find((j) => j.kind === 'flash' && j.status === 'done');
      if (!done) return;
      const was = prev.jobs.find((j) => j.id === done.id);
      if (!was || was.status !== 'running') return;
      const n = done.done;
      if (n <= 0) return;
      toast.action('success', `${n} piece${n === 1 ? '' : 's'} ready`, 'add to arm', () =>
        useStudioViewStore.getState().requestAdd({ tab: 'pieces' }),
      );
    });
  }, [readOnly]);

  // The owner deleted this shared draft out from under us — swap the whole
  // studio for the tombstone panel (dismiss leaves the share + falls back to
  // an own draft).
  if (foreignActive?.tombstone) {
    return <SharedTombstonePanel share={foreignActive} />;
  }

  if (isMobile) {
    return (
      <MobileStudioWorkspace
        readOnly={readOnly}
        foreignActive={foreignActive}
        regionHasLayers={regionHasLayers}
        onDelete={deleteWithToast}
      />
    );
  }

  return (
    <div className="flex h-full">
      {/* Left of the canvas so it never collides with the LayersStrip/
          Inspector on the right. Renders null without a plan. */}
      <SleevePlanPanel />
      {/* Interactive 3D surface is the primary workspace. Drag the cylinder
          background to orbit; tap a tattoo to select; drag a selection to
          move. Layer order, AI-place, undo, etc. live in the strip below
          and the inspector sidebar. */}
      <section className="flex min-w-0 flex-1 flex-col">
        <div className="relative min-h-0 flex-1">
          {readOnly ? <ReadOnlySurfacePreview /> : <SurfacePreview fill interactive />}
          <SurfaceSwitch positionClass="absolute left-1/2 top-3 z-20 -translate-x-1/2" />
          {foreignActive && <SharedByChip share={foreignActive} />}
          {!readOnly && <GestureCoachMark />}
          {!regionHasLayers &&
            (readOnly ? (
              <ReadOnlyEmptyState owner={foreignActive?.ownerHandle ?? ''} />
            ) : (
              <StudioEmptyState />
            ))}
          {/* Desktop-only add entry once the surface has pieces (before that,
              the empty-state card owns the call to action). Mobile's add entry
              is the '+' on the bottom sheet's handle row — its bottom band is
              already full (elbow chip left, control row right). Hidden on
              view-role shares — no add affordances on a read-only draft. */}
          {regionHasLayers && !readOnly && (
            <button
              className="btn absolute bottom-8 left-1/2 z-10 -translate-x-1/2 rounded-full shadow-lg"
              data-testid="studio-add-piece"
              // Stage 3: the centered add modal — desktop keeps its WebGL
              // context too.
              onClick={() => useStudioViewStore.getState().requestAdd()}
            >
              add piece
            </button>
          )}
        </div>
        <LayersStrip onDelete={deleteWithToast} />
      </section>
      <aside className="flex w-[360px] shrink-0 flex-col overflow-y-auto border-l border-[var(--border)] bg-[var(--bg-1)]">
        <Inspector onDelete={deleteWithToast} />
      </aside>
      {/* Desktop host of the in-Studio ADD flow (stage 3): a centered modal
          over the live canvas — no navigation, WebGL context retained. */}
      {!readOnly && <AddDesktopModal />}
    </div>
  );
}
