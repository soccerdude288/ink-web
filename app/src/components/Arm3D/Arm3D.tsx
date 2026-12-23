import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree, type ThreeEvent } from '@react-three/fiber';
import { Html, OrbitControls } from '@react-three/drei';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import * as THREE from 'three';
import { HelpCircle, Locate, RotateCw, Tag } from 'lucide-react';
import { useAccountStore } from '../../stores/accountStore';
import { navigate } from '../../lib/router';
import { useIsMobile } from '../../hooks/useViewport';
import { landmarks, trapezoidBounds, widthAtY } from '../../lib/unwrap';
import { fromCm, unitLabel } from '../../lib/units';
import { getFlashBlob } from '../../lib/storage/flashStore';
import { Studio3DControls } from '../Studio3DControls';
import {
  createPaintScheduler,
  quantizeSpriteDim,
  SpriteCache,
  type PaintScheduler,
  type Sprite,
} from './paintPerf';
import { useCornerResize, type CornerGrip } from '../../hooks/useCornerResize';
import { useLayerPinch } from '../../hooks/useLayerPinch';
import type { Arm, ImageCrop, Layer } from '../../lib/types';

// Inverse of paintTexture's UV mapping. paintTexture lays a layer down at
// u_tex = (angleDeg + 180) / 360, v_tex = (y + h/2) / heightCm. The texture
// is applied with repeat.x = -1, offset.x = 0.5 and repeat.y = -1,
// offset.y = 1, so a raycast at geometry UV (uGeom, vGeom) corresponds to
// painted texture coords:
//   u_tex = 0.5 - uGeom  (mod 1; wrapDU handles the wrap)
//   v_tex = 1   - vGeom
// The hit-test + drag math applies this inline; this comment is the
// canonical reference for both sides.

// Normalize an angle to (-180, +180] so wrapping/duplication math is stable.
const normAngle = (deg: number): number => {
  let a = deg;
  while (a > 180) a -= 360;
  while (a <= -180) a += 360;
  return a;
};

// Shortest signed distance between two normalized U coords on a cylinder
// (du wraps at ±0.5 because the texture seam is the same point).
const wrapDU = (a: number, b: number): number => {
  let d = a - b;
  while (d > 0.5) d -= 1;
  while (d < -0.5) d += 1;
  return d;
};

// ===========================================================================
// Pure presentational 3D arm preview. No Zustand reads, no API knowledge —
// you pass in the arm dimensions, the layers, and optionally a preloaded
// blob → HTMLImageElement map. Image loading is convenient default: if no
// `images` prop is provided AND an account namespace is active, the
// component will fetch blobs from the server itself.
//
// This is the standalone surface — see screens/Sandbox for an iteration
// playground with sliders for arm + elbow + view, and
// screens/Studio/ArmPreview3D.tsx for the store-bound wrapper used by the
// real app.
// ===========================================================================

export type Arm3DProps = {
  arm: Arm;
  layers: Layer[];
  /**
   * Map of blob id → loaded image. Optional: when omitted the component
   * loads blobs internally via useLayerImages. Provide this when you want
   * deterministic rendering (e.g. in tests, or in the sandbox where there
   * is no real blob backing).
   */
  images?: Map<string, HTMLImageElement>;
  /** When true, fill the parent's height. Otherwise use heightPx (default 360). */
  fill?: boolean;
  heightPx?: number;
  /** Hide the on-canvas UI overlays (chips, readouts). Sandbox uses its own. */
  hideUi?: boolean;
  /** Initial / forced elbow angle in degrees. Defaults to 0 (controlled via chip). */
  elbowDegOverride?: number;
  /**
   * Independent wrist flex/extension in degrees. Positive bends the palm
   * toward the inner forearm (flexion); negative bends the back of the hand
   * up (extension). Defaults to 0. Range roughly ±60°.
   */
  wristFlexDeg?: number;
  /**
   * Forearm pronation in degrees: rotation of the hand+wrist around the
   * forearm's long axis. 0 = palm-down (anatomically supine when the arm
   * is bent up; palm-back when straight at the side). 180 = palm-up.
   * Defaults to 0.
   */
  forearmRotDeg?: number;
  /** Show landmark rings + cm labels on the 3D model. Defaults to true. */
  showLandmarks?: boolean;
  /**
   * Escape hatch for the reference-sheet capture (lib/captureViews): when
   * provided, a CaptureBridge is mounted inside the Canvas and this ref is
   * populated with a synchronous pose-render-read API. Purely additive — the
   * interactive Studio surface never passes it.
   */
  captureApiRef?: React.MutableRefObject<CaptureApi | null>;
  /**
   * Device-pixel-ratio override. Defaults to the interactive [1, 2] range;
   * the capture path pins 1 to keep WebGL memory low (iOS Safari OOM-kills
   * tabs that spike GPU memory — a real prior incident).
   */
  dpr?: number;
  /**
   * Direct manipulation on the 3D arm. When `selectedId` + handlers are
   * provided, pointerdown on the cylinder hit-tests against painted layers:
   * a hit selects + begins a drag; an empty tap deselects. OrbitControls
   * is disabled mid-drag so the camera doesn't fight the layer manipulation.
   *
   * Live patches (during drag) bypass undo history; the caller is expected
   * to push a single history entry at drag start via onLayerDragStart.
   * Sandbox / read-only previews can omit these and Arm3D stays inert.
   */
  selectedId?: string | null;
  /**
   * False = read-only surface (a shared draft opened with the 'view' role):
   * orbit/zoom/select stay, but every layer-manipulation callback is ignored,
   * the selection outline drops its corner pips (a resize affordance), and the
   * hint copy says view-only. Defaults to true.
   */
  editable?: boolean;
  onSelect?: (id: string | null) => void;
  onLayerDragStart?: (id: string) => void;
  // Patch unions both modes: a plain drag sends {angleDeg, y}; a shift-drag
  // (rotation gesture) sends {rotation}. Same callback so the wrapper feeds
  // updateLayerLive through one path either way.
  onLayerDragLive?: (
    id: string,
    patch: { angleDeg?: number; y?: number; rotation?: number },
  ) => void;
  onLayerDragEnd?: (id: string) => void;
  /**
   * Wheel/pinch resize while a layer is selected. Start/end bracket a gesture
   * the way drag does — the wrapper pushes a single history entry on Start
   * and emits live updates with no history per Live tick. End fires after a
   * short idle gap (default ~400ms with no further wheel events).
   */
  onLayerResizeStart?: (id: string) => void;
  // Transform-gesture live patch. All fields optional so the same callback
  // serves three gestures: wheel-resize emits widthCm+heightCm; shift+wheel
  // emits rotation only; touch 2-finger pinch+twist emits all three.
  onLayerResizeLive?: (
    id: string,
    patch: { widthCm?: number; heightCm?: number; rotation?: number },
  ) => void;
  onLayerResizeEnd?: (id: string) => void;
  /**
   * Start the camera facing this Layer.angleDeg instead of the default front
   * pose (CAM_HOME faces angleDeg=0, the inner arm — lib/arm.ts). Mount-time
   * only: payoff flows (place / sleeve commit) use it via lib/studioFraming
   * so arriving in Studio shows the piece that was just placed, not a bare
   * side of the arm. Distance/height/pivot are untouched — this is purely an
   * azimuth spin of the home pose.
   */
  initialAngleDeg?: number;
  /**
   * Full initial camera pose (position + orbit target) — replaces the internal
   * CAM_HOME initializer when provided, so a remounting Studio restores the
   * exact camera the user left (studioViewStore). Mount-time only, like
   * initialAngleDeg — and initialAngleDeg WINS when both are passed (payoff
   * framing beats a stored pose).
   */
  initialPose?: CameraPose;
  /**
   * Fired with the current camera pose when an orbit interaction settles
   * (OrbitControls `end`), when a view-chip lerp arrives, and once from
   * unmount cleanup. Never per-frame. The Studio wrapper persists it to
   * studioViewStore so the pose survives navigation.
   */
  onPoseSettle?: (pose: CameraPose) => void;
  /**
   * Controlled elbow bend. When provided, the elbow chips still render and
   * report taps through onElbowChange, but the value lives outside.
   * `elbowDegOverride` (Sandbox: hide the chips entirely) keeps its meaning as
   * a third mode and wins over this.
   */
  elbowDeg?: ElbowPreset;
  onElbowChange?: (deg: ElbowPreset) => void;
  /** Initial view-chip highlight (the 100ms camera sampler takes over after
   *  mount; this only prevents a first-paint 'front' flash on a restored
   *  side/back pose). */
  initialViewId?: StudioViewId;
  /** Restore the POV chip highlight without re-running the POV camera move. */
  initialPovActive?: boolean;
  /** Fired whenever the view-chip highlight or POV mode changes. */
  onViewStateChange?: (s: { viewId: StudioViewId; povActive: boolean }) => void;
  /**
   * Controlled landmark visibility. When provided, the toggle chip reports
   * through onLandmarksChange instead of flipping internal state.
   * `showLandmarks` remains the uncontrolled initial value.
   */
  landmarksVisible?: boolean;
  onLandmarksChange?: (visible: boolean) => void;
  /**
   * Live camera framing while mounted: bumping `seq` starts an azimuth tween
   * toward `angleDeg` (same easing as the view-chip lerp), cancelled by any
   * user orbit input or view-chip/POV click. Replaces the remount-only payoff
   * framing now that Studio keeps the arm mounted.
   */
  frameAt?: { angleDeg: number; seq: number } | null;
  /**
   * translate the bottom-anchored dock chrome
   * (the mobile Studio3DControls row + the elbow-cycle chip) up by this many
   * px so it rides the StudioSheet's visible edge (260ms curve, same easing
   * as the sheet). The dock stays inside Arm3D — orbitRef never leaves —
   * Studio only positions it. Omit (desktop, Sandbox, capture) for the
   * unchanged default positions.
   */
  dockInsetPx?: number;
  /** Fade + disable the dock (the sheet's FULL snap — the 56px canvas sliver
   *  is context, not a workbench). */
  dockHidden?: boolean;
  /**
   * Long-press (500ms still, ≤8px travel) on BARE skin = "place here". Fired with the pressed surface point
   * (angleDeg around the cylinder, y in cm down the arm — the piece CENTER).
   * A growing ring cue appears at 250ms; movement, a second touch, pointerup
   * or pointercancel all cancel cleanly back into orbit/pinch — never an
   * OrbitControls event (its `start` fires on pointerdown). Only wired by the
   * editable mobile Studio wrapper; layer hits never arm it.
   */
  onSkinLongPress?: (spot: { angleDeg: number; y: number }) => void;
  /**
   * One-shot placement emphasis (stage 3): while set, a ring pulse (opacity
   * 0→1, scale 1→1.06→1, ~300ms) plays at this layer's center on the arm
   * surface — a billboarded overlay mesh, no texture repaint. Arm3D reports
   * completion via onPlacedPulseDone; the caller clears the id.
   */
  justPlacedLayerId?: string | null;
  onPlacedPulseDone?: () => void;
};

/** Camera pose = position + orbit target, both world-space. */
export type CameraPose = {
  pos: [number, number, number];
  target: [number, number, number];
};

export type StudioViewId = 'front' | 'side' | 'back';

// ===========================================================================
// Image loading hook (used as default when caller doesn't supply images).
// ===========================================================================

const layerImageCache = new Map<string, HTMLImageElement>();
let cacheNs: string | null = null;
function ensureCacheForNs(ns: string | null) {
  if (cacheNs !== ns) {
    layerImageCache.clear();
    cacheNs = ns;
  }
}

export function useLayerImages(layers: Layer[]): Map<string, HTMLImageElement> {
  const ns = useAccountStore((s) => s.currentNs);
  const [, force] = useState(0);

  useEffect(() => {
    ensureCacheForNs(ns);
    if (!ns) return;
    let cancelled = false;
    for (const l of layers) {
      if (!l.imageBlobId) continue;
      if (layerImageCache.has(l.imageBlobId)) continue;
      void (async () => {
        try {
          let blob: Blob | undefined;
          if (l.imageBlobId!.startsWith('shared:')) {
            const rest = l.imageBlobId!.slice('shared:'.length);
            const slash = rest.indexOf('/');
            if (slash < 0) return;
            const authorHash = rest.slice(0, slash);
            const id = rest.slice(slash + 1);
            const r = await fetch(
              `/api/shared/${encodeURIComponent(authorHash)}/${encodeURIComponent(id)}`,
            );
            if (!r.ok) return;
            blob = await r.blob();
          } else {
            blob = await getFlashBlob(l.imageBlobId!);
          }
          if (!blob || cancelled) return;
          const url = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            if (cancelled) {
              URL.revokeObjectURL(url);
              return;
            }
            layerImageCache.set(l.imageBlobId!, img);
            force((n) => n + 1);
          };
          img.src = url;
        } catch {
          /* leave uncached; will retry next paint */
        }
      })();
    }
    return () => {
      cancelled = true;
    };
  }, [layers, ns]);

  return layerImageCache;
}

// ===========================================================================
// Constants
// ===========================================================================

const VIEWS = [
  { id: 'front', label: 'front', azimuth: 0 },
  { id: 'side', label: 'side', azimuth: Math.PI / 2 },
  { id: 'back', label: 'back', azimuth: Math.PI },
] as const;
type ViewId = (typeof VIEWS)[number]['id'];

const ELBOW_PRESETS = [0, 30, 60, 90] as const;
export type ElbowPreset = (typeof ELBOW_PRESETS)[number];

// Keyboard cheatsheet behind the desktop-only '?' button in the top-right
// utility cluster. This lived in the old Studio ToolRail; when the rail was
// deleted the canvas became the only chrome left to hang it from.
const SHORTCUTS: { keys: string; label: string }[] = [
  { keys: 'Esc', label: 'deselect' },
  { keys: '⌘Z / ⌘⇧Z', label: 'undo / redo' },
  { keys: '⌘D', label: 'duplicate selected' },
  { keys: 'Delete / Backspace', label: 'delete selected' },
  { keys: 'scroll', label: 'resize selected' },
  { keys: '⇧ scroll', label: 'rotate selected' },
];

const TEX_W = 1024;
const TEX_H = 2048;
const HEIGHT = 0.9;
const WORLD_MAX_R = 0.14;
// Lathe path layout: [bottom cap point, wall profile (LATHE_SEGMENTS+1 pts),
// top cap point]. LatheGeometry assigns uv.y = pointIndex/(pointCount-1), so
// the tapered WALL only spans a sub-band of v — the two cap fans (the nearly
// edge-on discs that close the shoulder/wrist ends) own the outer slivers.
// A grazing ray across a cap disc slides wildly with a 1px pointer move and
// its v is outside the painted arm range, which was the "selection box
// detaches + art jumps" drag glitch near the shoulder. All drag/hit-test
// math therefore REJECTS cap hits and works in wall-normalized v.
const LATHE_SEGMENTS = 128;
const LATHE_POINT_COUNT = LATHE_SEGMENTS + 3; // wall profile + 2 cap points
const LATHE_V_MIN = 1 / (LATHE_POINT_COUNT - 1);
const LATHE_V_MAX = (LATHE_POINT_COUNT - 2) / (LATHE_POINT_COUNT - 1);
/**
 * Raw lathe uv.y → wall-normalized v in [0, 1] (0 = wrist end, 1 = shoulder
 * end of the wall), or null when the hit landed on a cap fan. Callers treat
 * null as "not on the arm": pointerdown falls through to orbit, mid-drag
 * raycasts freeze at the last valid position instead of jumping.
 */
const wallV = (vGeo: number): number | null => {
  if (vGeo < LATHE_V_MIN - 1e-6 || vGeo > LATHE_V_MAX + 1e-6) return null;
  const t = (vGeo - LATHE_V_MIN) / (LATHE_V_MAX - LATHE_V_MIN);
  return t < 0 ? 0 : t > 1 ? 1 : t;
};
// Bend zone half-width as fraction of HEIGHT. Vertices within ±this of
// elbowY get a fractional rotation so the cylinder curves smoothly instead
// of creasing at a single line.
const BEND_HALF_FRAC = 0.08;
// Orbit pivot lives near the shoulder rather than the model center. With
// the previous (0,0,0) target the auto-rotate orbited around the model's
// centroid and the wrist swung through a wide arc; biasing the pivot
// toward the shoulder cap makes the arm rotate the way a real arm does —
// the shoulder stays roughly in place and the hand traces a tight circle
// below it. The full cylinder top is at y=0.45 in local space; we pull
// the pivot back toward the upper-arm region so the camera tilts up only
// modestly (the hand still needs to be in frame).
const SHOULDER_TARGET_Y = 0.2;
const ORBIT_TARGET: [number, number, number] = [0, SHOULDER_TARGET_Y, 0];
// Default front-view camera pose — used by the recenter button and as the
// initial Canvas camera position. Camera Y is lifted to roughly match the
// orbit pivot so the lookAt is near-horizontal (avoids the foreshortening
// you get from a steep upward look) and the whole arm fits vertically.
// Z is pushed back so the arm sits well within frame across views.
const CAM_HOME: [number, number, number] = [0, 0.2, 2.7];

// Wearer's-eye ("POV") pose. Unlike front/side/back (which orbit the vertical
// arm at a near-horizontal azimuth), this looks DOWN the arm from above the
// shoulder toward the wrist/hand, on the inner-forearm (+Z) side — the way you
// see your own forearm when you raise it. Crucially, text a wearer puts on their
// inner wrist is oriented for THEM (so it reads upside-down to an outside,
// horizontal viewer); looking down the arm from the shoulder end flips it
// upright. Handled as a one-off camera+target pose, separate from the azimuth
// path, so the existing views are untouched. Both are tunable — adjust here if
// the framing needs nudging.
const CAM_POV: [number, number, number] = [0, 1.2, 1.25];
const POV_TARGET: [number, number, number] = [0, -0.3, 0.25];

// Canonical camera poses for the reference-sheet capture (lib/captureViews).
// front/side/back mirror the interactive view chips at the home distance and
// pivot height; pov reuses the wearer's-eye pose above. Kept here (not in the
// capture lib) so a future re-framing of the interactive views can keep the
// printed sheet in sync by editing one file.
export type CapturePose = {
  pos: [number, number, number];
  target: [number, number, number];
};
export const ARM_CAPTURE_POSES: Record<'front' | 'side' | 'back' | 'pov', CapturePose> = {
  front: { pos: [0, 0.2, 2.7], target: [0, 0.2, 0] },
  side: { pos: [2.7, 0.2, 0], target: [0, 0.2, 0] },
  back: { pos: [0, 0.2, -2.7], target: [0, 0.2, 0] },
  pov: { pos: CAM_POV, target: POV_TARGET },
};

// ===========================================================================
// CaptureBridge — an invisible <Canvas> child that exposes a synchronous
// "pose the camera → render → read pixels" API to the outside world via a
// ref. Used by lib/captureViews to grab still frames for the printable
// reference sheet. The set-pose + gl.render + toDataURL sequence runs in ONE
// synchronous task, which is valid WITHOUT preserveDrawingBuffer (the buffer
// is only cleared between tasks) — do not enable preserveDrawingBuffer for
// this; it would double GPU memory for every interactive canvas.
// ===========================================================================

export type CaptureApi = {
  /** Pose the camera, render one frame, return a JPEG data URL. Synchronous. */
  capture: (pos: [number, number, number], target: [number, number, number]) => string;
};

export function CaptureBridge({
  apiRef,
}: {
  apiRef: React.MutableRefObject<CaptureApi | null>;
}) {
  const { gl, scene, camera } = useThree();
  useEffect(() => {
    apiRef.current = {
      capture: (pos, target) => {
        camera.position.set(pos[0], pos[1], pos[2]);
        camera.lookAt(target[0], target[1], target[2]);
        camera.updateMatrixWorld(true);
        gl.render(scene, camera);
        return gl.domElement.toDataURL('image/jpeg', 0.85);
      },
    };
    return () => {
      apiRef.current = null;
    };
  }, [gl, scene, camera, apiRef]);
  return null;
}

// ===========================================================================
// Math helpers
// ===========================================================================

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const smoothstep = (x: number) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};

/** Standard uniform Catmull-Rom on 4 control values. */
function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

/**
 * Anatomical radius (cm) at a given y (cm from shoulder), interpolated through
 * the arm landmarks with Catmull-Rom for a smooth taper. At each landmark the
 * radius equals widthCm/(2π) so 2D coordinates (which use linear widthAtY)
 * stay consistent with the 3D silhouette at landmark heights. Clamped to ±8%
 * of the bracketing landmarks to suppress overshoot when landmarks vary a lot.
 */
function smoothRadiusCm(arm: Arm, yCm: number): number {
  const rows = landmarks(arm);
  const radii = rows.map((r) => r.widthCm / (2 * Math.PI));
  if (yCm <= rows[0].yCm) return radii[0];
  if (yCm >= rows[rows.length - 1].yCm) return radii[rows.length - 1];
  let i = 0;
  while (i < rows.length - 1 && rows[i + 1].yCm < yCm) i++;
  const t = (yCm - rows[i].yCm) / (rows[i + 1].yCm - rows[i].yCm);
  const p0 = i > 0 ? radii[i - 1] : 2 * radii[0] - radii[1];
  const p1 = radii[i];
  const p2 = radii[i + 1];
  const p3 = i + 2 < radii.length ? radii[i + 2] : 2 * radii[i + 1] - radii[i];
  const v = catmullRom(p0, p1, p2, p3, t);
  const lo = Math.min(p1, p2) * 0.92;
  const hi = Math.max(p1, p2) * 1.08;
  return Math.min(hi, Math.max(lo, v));
}

// ===========================================================================
// Main component
// ===========================================================================

/**
 * Interactive 3D arm: cylinder mesh built from real measurements with tattoo
 * layers painted onto its texture. Supports layer select / drag / resize,
 * orbit camera, view-angle chips, and an optional capture bridge.
 * @category 3d
 */
export function Arm3D({
  arm,
  layers,
  images,
  fill = false,
  heightPx,
  hideUi = false,
  elbowDegOverride,
  wristFlexDeg = 0,
  forearmRotDeg = 0,
  showLandmarks = true,
  captureApiRef,
  dpr,
  selectedId = null,
  editable = true,
  onSelect,
  onLayerDragStart,
  onLayerDragLive,
  onLayerDragEnd,
  onLayerResizeStart,
  onLayerResizeLive,
  onLayerResizeEnd,
  initialAngleDeg,
  initialPose,
  onPoseSettle,
  elbowDeg: elbowDegControlled,
  onElbowChange,
  initialViewId,
  initialPovActive,
  onViewStateChange,
  landmarksVisible,
  onLandmarksChange,
  frameAt,
  dockInsetPx,
  dockHidden,
  onSkinLongPress,
  justPlacedLayerId,
  onPlacedPulseDone,
}: Arm3DProps) {
  // Read-only gate: keep select (the inspector still shows the piece) but
  // strip every manipulation callback so drags/resizes are inert no-ops even
  // if a caller passed them.
  const dragStart = editable ? onLayerDragStart : undefined;
  const dragLive = editable ? onLayerDragLive : undefined;
  const dragEnd = editable ? onLayerDragEnd : undefined;
  const resizeStart = editable ? onLayerResizeStart : undefined;
  const resizeLive = editable ? onLayerResizeLive : undefined;
  const resizeEnd = editable ? onLayerResizeEnd : undefined;
  const orbitRef = useRef<OrbitControlsImpl | null>(null);
  // Where the most recent pointer-down landed, so onPointerMissed can tell a
  // click on empty background (=> deselect) from the release of an orbit drag
  // that happened to start on background (=> keep the selection).
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  // Initial camera pose: CAM_HOME spun about the arm's axis to face
  // `initialAngleDeg` when one was given. Captured ONCE (state initializer) —
  // after mount the camera belongs to OrbitControls, so a changing prop must
  // never re-apply through the Canvas camera prop.
  const [initialCamPos] = useState<[number, number, number]>(() => {
    if (initialAngleDeg != null) {
      // Layer angleDeg d sits at world azimuth -d (phi convention — see
      // lib/arm.ts INNER_ARM_DEG); the camera faces it from that same azimuth.
      const r = Math.hypot(CAM_HOME[0], CAM_HOME[2]);
      const az = (-initialAngleDeg * Math.PI) / 180;
      return [r * Math.sin(az), CAM_HOME[1], r * Math.cos(az)];
    }
    // Restored pose (studioViewStore). initialAngleDeg wins when both exist —
    // payoff framing beats a remembered camera.
    if (initialPose) return [initialPose.pos[0], initialPose.pos[1], initialPose.pos[2]];
    return CAM_HOME;
  });
  // Initial orbit pivot: home unless a full pose is being restored. Captured
  // once — drei re-applies the `target` prop on identity change, so this must
  // stay referentially stable after mount.
  const [initialOrbitTarget] = useState<[number, number, number]>(() =>
    initialAngleDeg == null && initialPose
      ? [initialPose.target[0], initialPose.target[1], initialPose.target[2]]
      : ORBIT_TARGET,
  );
  const [autoRotate, setAutoRotate] = useState(false);
  const [activeView, setActiveView] = useState<ViewId>(initialViewId ?? 'front');
  const [targetView, setTargetView] = useState<ViewId | null>(null);
  // Wearer's-eye view. Tracked separately from the azimuth views so the
  // front/side/back path stays exactly as it was. `povActive` drives the chip
  // highlight; bumping `povAt` re-triggers the camera move (re-clicking snaps
  // back even after a manual orbit).
  const [povActive, setPovActive] = useState(initialPovActive ?? false);
  const [povAt, setPovAt] = useState(0);
  const goToPov = useCallback(() => {
    setAutoRotate(false);
    setTargetView(null);
    setPovActive(true);
    setPovAt((n) => n + 1);
  }, []);
  // Any azimuth chip / recenter exits POV mode.
  const exitPov = useCallback(() => setPovActive(false), []);
  // Default to a slight 30° elbow flex — a naturally-bent arm reads more
  // realistically than a ramrod-straight one, and it's the common resting pose.
  const [elbowDegInternal, setElbowDegInternal] = useState<ElbowPreset>(30);
  const [showLandmarksLocal, setShowLandmarksLocal] = useState(showLandmarks);
  const [recenterAt, setRecenterAt] = useState(0);
  // Elbow value precedence: Sandbox override (chips hidden) > controlled prop
  // (studioViewStore) > internal state. The chips only render when override is
  // absent, so their current value is always `elbowDegPreset`.
  const elbowDegPreset: ElbowPreset = elbowDegControlled ?? elbowDegInternal;
  const elbowDeg = elbowDegOverride ?? elbowDegPreset;
  const setElbowPreset = useCallback(
    (d: ElbowPreset) => {
      onElbowChange?.(d);
      if (elbowDegControlled == null) setElbowDegInternal(d);
    },
    [onElbowChange, elbowDegControlled],
  );
  // Landmark visibility: controlled when `landmarksVisible` is provided.
  const landmarksShown = landmarksVisible ?? showLandmarksLocal;
  const toggleLandmarks = useCallback(() => {
    const next = !(landmarksVisible ?? showLandmarksLocal);
    onLandmarksChange?.(next);
    if (landmarksVisible == null) setShowLandmarksLocal(next);
  }, [landmarksVisible, showLandmarksLocal, onLandmarksChange]);

  // Report view-chip / POV highlight changes upward (studioViewStore keeps
  // them across navigations). Ref-stashed callback so a re-created inline
  // handler doesn't retrigger the effect; the mount-time fire writes back the
  // same values it was initialized with, which is a no-op.
  const viewStateCbRef = useRef(onViewStateChange);
  viewStateCbRef.current = onViewStateChange;
  useEffect(() => {
    viewStateCbRef.current?.({ viewId: activeView, povActive });
  }, [activeView, povActive]);

  // Pose settle: read the live camera + orbit target. Fired on OrbitControls
  // `end`, on view-chip lerp arrival, and once from unmount cleanup — never
  // per-frame. `lastPoseRef` is a fallback for the (unexpected) case where the
  // orbit ref is already detached during unmount cleanup.
  const poseSettleCbRef = useRef(onPoseSettle);
  poseSettleCbRef.current = onPoseSettle;
  const lastPoseRef = useRef<CameraPose | null>(null);
  const settlePose = useCallback(() => {
    if (!poseSettleCbRef.current) return;
    const orbit = orbitRef.current;
    let pose = lastPoseRef.current;
    if (orbit) {
      const cam = orbit.object;
      pose = {
        pos: [cam.position.x, cam.position.y, cam.position.z],
        target: [orbit.target.x, orbit.target.y, orbit.target.z],
      };
      lastPoseRef.current = pose;
    }
    if (pose) poseSettleCbRef.current(pose);
  }, []);
  useEffect(() => {
    return () => settlePose();
  }, [settlePose]);
  // On mobile the <Html> landmark labels otherwise overlap the elbow-preset
  // chip group (recon capture 42: `WRIST 17.5cm` sat on the `0°` button).
  // The rings still render (the value-add at small sizes is mostly the
  // pivot indicator at the elbow); the text labels are suppressed.
  const isMobile = useIsMobile();
  const showCallouts = !isMobile;

  // Keyboard-shortcuts popover (desktop only). Closed on outside click or
  // Escape — same behavior the old ToolRail popover had.
  const [helpOpen, setHelpOpen] = useState(false);
  const helpBtnRef = useRef<HTMLButtonElement | null>(null);
  const helpPopRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!helpOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (helpPopRef.current?.contains(t)) return;
      if (helpBtnRef.current?.contains(t)) return;
      setHelpOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHelpOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [helpOpen]);

  const totalLengthCm = arm.length.shoulderToElbow + arm.length.elbowToWrist;

  // Dock positioning: one shared style so the
  // mobile elbow chip and the Studio3DControls row ride the StudioSheet's
  // visible edge in lockstep. visibility (not just opacity/pointer-events)
  // when hidden — pointer-events is inherited-but-overridable, visibility
  // guarantees no stray taps on a faded dock.
  const hasDock = dockInsetPx != null || dockHidden != null;
  const dockStyle: React.CSSProperties | undefined = hasDock
    ? {
        transform: `translateY(${-(dockInsetPx ?? 0)}px)`,
        opacity: dockHidden ? 0 : 1,
        visibility: dockHidden ? 'hidden' : undefined,
        transition:
          'transform 260ms cubic-bezier(0.32, 0.72, 0, 1), opacity 120ms ease, visibility 0s ' +
          (dockHidden ? '120ms' : '0s'),
      }
    : undefined;

  return (
    <div
      className={
        'relative w-full bg-[var(--bg-0)] ' + (fill ? 'h-full' : 'border-b border-[var(--border)]')
      }
      style={fill ? undefined : { height: heightPx ?? 360 }}
      onPointerDownCapture={(e) => {
        pointerDownRef.current = { x: e.clientX, y: e.clientY };
      }}
    >
      {!hideUi && (
        <>
          {/* Top row 1. Desktop: eyebrow left, view pill + utility trio right
              (unchanged layout). Mobile: no eyebrow — the compact view pill
              (~165px) sits left and the utility trio (~96px) right, tight to
              the edges so the whole row fits a 320px canvas. `contents` lets
              the two clusters become direct flex items of the justify-between
              row on mobile without duplicating the markup. */}
          <div
            className={
              'absolute z-10 flex items-center justify-between text-[11px] ' +
              (isMobile ? 'left-2 right-2 top-2' : 'left-3 right-3 top-3')
            }
          >
            {!isMobile && <span className="eyebrow">3D preview</span>}
            <div className={isMobile ? 'contents' : 'flex items-center gap-2'}>
              <div className={isMobile ? 'pill-group pill-group-sm' : 'pill-group'}>
                {VIEWS.map((v) => (
                  <button
                    key={v.id}
                    aria-pressed={!povActive && activeView === v.id}
                    onClick={() => {
                      // Leaving the high POV pose: also restore home height +
                      // distance so the azimuth view lands level, not looking
                      // down from above. Normal (non-POV) chip clicks preserve
                      // the user's current zoom, so only recenter when in POV.
                      if (povActive) setRecenterAt((n) => n + 1);
                      exitPov();
                      setAutoRotate(false);
                      setTargetView(v.id);
                    }}
                  >
                    {v.label}
                  </button>
                ))}
                {/* Wearer's-eye view: looks down the arm so text on the inner
                    wrist (oriented for the wearer) reads upright. */}
                <button
                  aria-pressed={povActive}
                  onClick={goToPov}
                  title="your view — look down your own arm so wrist text reads upright"
                >
                  pov
                </button>
              </div>
              <div className={'flex items-center ' + (isMobile ? 'gap-1.5' : 'gap-2')}>
                <button
                  className={
                    'flex items-center justify-center rounded-full border ' +
                    (isMobile ? 'h-7 w-7 ' : 'h-6 w-6 ') +
                    (landmarksShown
                      ? 'border-[rgba(231,86,58,0.4)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--border)] text-[var(--text-2)]')
                  }
                  onClick={toggleLandmarks}
                  aria-label="toggle landmarks"
                  aria-pressed={landmarksShown}
                  title={landmarksShown ? 'hide landmarks' : 'show landmarks'}
                >
                  <Tag size={11} strokeWidth={1.6} />
                </button>
                <button
                  className={
                    'flex items-center justify-center rounded-full border ' +
                    (isMobile ? 'h-7 w-7 ' : 'h-6 w-6 ') +
                    (autoRotate
                      ? 'border-[rgba(231,86,58,0.4)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--border)] text-[var(--text-2)]')
                  }
                  onClick={() => setAutoRotate((v) => !v)}
                  aria-label="auto rotate"
                  aria-pressed={autoRotate}
                  title="auto-rotate"
                >
                  <RotateCw size={12} strokeWidth={1.5} />
                </button>
                <button
                  className={
                    'flex items-center justify-center rounded-full border border-[var(--border)] text-[var(--text-2)] ' +
                    (isMobile ? 'h-7 w-7' : 'h-6 w-6')
                  }
                  onClick={() => {
                    exitPov();
                    setAutoRotate(false);
                    setTargetView('front');
                    setRecenterAt((n) => n + 1);
                  }}
                  aria-label="recenter view"
                  title="recenter"
                >
                  <Locate size={11} strokeWidth={1.6} />
                </button>
                {/* Desktop-only keyboard-shortcuts popover trigger (mobile has
                    no keyboard; the popover would be dead weight). */}
                {!isMobile && (
                  <button
                    ref={helpBtnRef}
                    className={
                      'flex h-6 w-6 items-center justify-center rounded-full border ' +
                      (helpOpen
                        ? 'border-[var(--border-strong)] bg-[var(--bg-2)] text-[var(--text-0)]'
                        : 'border-[var(--border)] text-[var(--text-2)]')
                    }
                    onClick={() => setHelpOpen((v) => !v)}
                    aria-label="keyboard shortcuts"
                    aria-expanded={helpOpen}
                    title="keyboard shortcuts"
                  >
                    <HelpCircle size={12} strokeWidth={1.5} />
                  </button>
                )}
              </div>
            </div>
          </div>

          {helpOpen && !isMobile && (
            <div
              ref={helpPopRef}
              role="dialog"
              aria-label="keyboard shortcuts"
              className="absolute right-3 top-12 z-50 w-64 rounded-lg border border-[var(--border)] bg-[var(--bg-1)] p-3 shadow-lg"
            >
              <div className="mb-2 text-xs uppercase tracking-wide text-[var(--text-2)]">
                Keyboard shortcuts
              </div>
              <ul className="flex flex-col gap-1.5 text-sm">
                {SHORTCUTS.map((s) => (
                  <li key={s.keys} className="flex items-center justify-between gap-3">
                    <span className="text-[var(--text-0)]">{s.label}</span>
                    <kbd className="rounded border border-[var(--border)] bg-[var(--bg-2)] px-1.5 py-0.5 font-mono text-xs text-[var(--text-1)]">
                      {s.keys}
                    </kbd>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {elbowDegOverride == null &&
            (isMobile ? (
              // Mobile: the 4-chip preset row doesn't fit next to the control
              // cluster on a 320px canvas — collapse to a single chip that
              // cycles 0→30→60→90→0 per tap.
              <button
                data-testid="elbow-cycle"
                aria-label="cycle elbow bend"
                title="cycle elbow bend"
                className="chip numeric pointer-events-auto absolute bottom-2 left-2 z-10 h-7 px-2.5"
                style={dockStyle}
                onClick={() =>
                  setElbowPreset(
                    ELBOW_PRESETS[
                      (ELBOW_PRESETS.indexOf(elbowDegPreset) + 1) % ELBOW_PRESETS.length
                    ],
                  )
                }
              >
                elbow {elbowDeg}°
              </button>
            ) : (
              <div className="absolute left-3 bottom-9 z-10 flex items-center gap-2 text-[11px]">
                <span className="eyebrow">elbow</span>
                <div className="pill-group">
                  {ELBOW_PRESETS.map((d) => (
                    <button
                      key={d}
                      aria-pressed={elbowDeg === d}
                      onClick={() => setElbowPreset(d)}
                      title={`bend forearm to ${d}°`}
                    >
                      {d}°
                    </button>
                  ))}
                </div>
              </div>
            ))}
        </>
      )}

      <Canvas
        camera={{ position: initialCamPos, fov: 30 }}
        dpr={dpr ?? [1, 2]}
        gl={{ antialias: true, alpha: true }}
        onPointerMissed={(e) => {
          // Click that hit no mesh at all (the dark background). Treat a still
          // click as "deselect"; ignore the tail of an orbit drag.
          if (!selectedId || !onSelect) return;
          const d = pointerDownRef.current;
          if (d && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6) return;
          onSelect(null);
        }}
      >
        <color attach="background" args={['#2a2e34']} />
        <fog attach="fog" args={['#22252a', 2.2, 4.5]} />
        <ambientLight intensity={0.9} />
        <hemisphereLight args={['#fff5e8', '#22252a', 0.7]} />
        <directionalLight position={[2.5, 2, 3]} intensity={1.1} color="#ffeede" />
        <directionalLight position={[-3, -1, 1]} intensity={0.45} color="#9bb4e0" />
        <directionalLight position={[0, 0.5, -2.5]} intensity={0.55} color="#ffffff" />
        <ArmCylinder
          arm={arm}
          layers={layers}
          images={images}
          elbowDeg={elbowDeg}
          wristFlexDeg={wristFlexDeg}
          forearmRotDeg={forearmRotDeg}
          showLandmarks={landmarksShown}
          showCallouts={showCallouts}
          selectedId={selectedId}
          editable={editable}
          onSelect={onSelect}
          onLayerDragStart={dragStart}
          onLayerDragLive={dragLive}
          onLayerDragEnd={dragEnd}
          onLayerResizeStart={resizeStart}
          onLayerResizeLive={resizeLive}
          onLayerResizeEnd={resizeEnd}
          orbitRef={orbitRef}
          onSkinLongPress={editable ? onSkinLongPress : undefined}
          justPlacedLayerId={justPlacedLayerId}
          onPlacedPulseDone={onPlacedPulseDone}
        />
        <ViewController
          target={targetView}
          autoRotate={autoRotate}
          recenterAt={recenterAt}
          povAt={povAt}
          frameAt={frameAt}
          initialView={initialViewId}
          orbitRef={orbitRef}
          onActiveChange={setActiveView}
          onArrived={() => {
            setTargetView(null);
            // A chip-driven lerp ends without an OrbitControls `end` event —
            // settle here so the restored pose reflects where the lerp landed.
            settlePose();
          }}
        />
        <OrbitControls
          ref={orbitRef}
          enablePan
          screenSpacePanning
          panSpeed={1.0}
          // Always-true: the old !selectedId gate meant any
          // selection hijacked pinch/wheel zoom. Gesture claims are scoped at
          // the source now — the wheel-resize handler stops claimed ticks
          // from reaching this control, and useLayerPinch only claims a pinch
          // whose first finger lands on the selected piece.
          enableZoom
          autoRotate={autoRotate}
          autoRotateSpeed={1.0}
          minDistance={0.6}
          maxDistance={6.0}
          target={initialOrbitTarget}
          enableRotate
          rotateSpeed={0.8}
          enableDamping
          dampingFactor={0.12}
          onEnd={settlePose}
        />
        {captureApiRef && <CaptureBridge apiRef={captureApiRef} />}
      </Canvas>

      {!hideUi &&
        (hasDock ? (
          // Positioned wrapper so the controls' absolute anchors resolve to
          // the same box as before; pointer-events-none so the full-canvas
          // wrapper never blocks orbit gestures (the control rows re-enable
          // with pointer-events-auto).
          <div className="pointer-events-none absolute inset-0 z-10" style={dockStyle}>
            <Studio3DControls orbitRef={orbitRef} selectedId={selectedId} onSelect={onSelect} />
          </div>
        ) : (
          <Studio3DControls orbitRef={orbitRef} selectedId={selectedId} onSelect={onSelect} />
        ))}

      {/* Hint + dims readout: desktop only. The mobile bottom band is fully
          occupied (elbow chip left, control row right), and mobile reaches
          Measurements via the shell's overflow menu instead. */}
      {!hideUi && !isMobile && (
        <div className="pointer-events-none absolute bottom-2 left-3 right-3 flex justify-between text-[10px] text-[var(--text-3)] numeric">
          <span className="truncate pr-2">
            {selectedId
              ? editable
                ? 'drag · corner or scroll to resize · shift+scroll rotate · esc or ✕ to deselect'
                : 'view only · esc or ✕ to deselect'
              : 'drag · zoom · 2-finger pan'}
          </span>
          {/* The dims text doubles as the entry point to arm measurements. */}
          <button
            className="numeric pointer-events-auto shrink-0 text-[var(--text-3)] hover:text-[var(--text-1)] hover:underline"
            title="arm measurements"
            onClick={() => navigate('measurements')}
          >
            {Math.round(fromCm(arm.circumference.shoulder, arm.units))}↦
            {Math.round(fromCm(arm.circumference.wrist, arm.units))} {unitLabel(arm.units)} ·{' '}
            {fromCm(totalLengthCm, arm.units).toFixed(0)} {unitLabel(arm.units)} long
          </button>
        </div>
      )}
    </div>
  );
}

// ===========================================================================
// ViewController — split out for clarity. Two jobs:
//   1. Lerp camera to target azimuth when chip clicked.
//   2. Derive activeView from camera angle every ~100ms so the chip pill
//      auto-updates as the user orbits manually.
// ===========================================================================

function ViewController({
  target,
  autoRotate,
  recenterAt,
  povAt,
  frameAt,
  initialView,
  orbitRef,
  onActiveChange,
  onArrived,
}: {
  target: ViewId | null;
  autoRotate: boolean;
  recenterAt: number;
  povAt: number;
  frameAt?: { angleDeg: number; seq: number } | null;
  initialView?: ViewId;
  orbitRef?: React.MutableRefObject<OrbitControlsImpl | null>;
  onActiveChange: (v: ViewId) => void;
  onArrived: () => void;
}) {
  // Live payoff framing (studioViewStore channel): a fresh `frameAt.seq` arms
  // an azimuth tween toward the requested Layer.angleDeg (world azimuth -deg,
  // same convention as initialAngleDeg). Cancelled by any user orbit input and
  // by view-chip / POV clicks — the user always wins over a payoff swing.
  const frameAz = useRef<number | null>(null);
  const lastFrameSeq = useRef(0);
  useEffect(() => {
    if (frameAt && frameAt.seq !== lastFrameSeq.current) {
      lastFrameSeq.current = frameAt.seq;
      frameAz.current = (-frameAt.angleDeg * Math.PI) / 180;
    }
  }, [frameAt]);
  useEffect(() => {
    const orbit = orbitRef?.current;
    if (!orbit) return;
    // OrbitControls `start` fires on user pointer/wheel interaction only —
    // programmatic camera writes never dispatch it.
    const cancel = () => {
      frameAz.current = null;
    };
    orbit.addEventListener('start', cancel);
    return () => orbit.removeEventListener('start', cancel);
  }, [orbitRef]);
  const targetAz = useRef(0);
  useEffect(() => {
    if (target) {
      targetAz.current = VIEWS.find((v) => v.id === target)!.azimuth;
      frameAz.current = null; // explicit view chip beats a pending payoff swing
    }
  }, [target]);
  // POV is a one-off camera+target pose (not an azimuth). When `povAt` bumps we
  // arm a pose lerp; useFrame drives camera.position → CAM_POV and the orbit
  // pivot → POV_TARGET, then hands control back to OrbitControls.
  const povTarget = useRef<{ pos: THREE.Vector3; target: THREE.Vector3 } | null>(null);
  useEffect(() => {
    if (povAt > 0) {
      povTarget.current = {
        pos: new THREE.Vector3(CAM_POV[0], CAM_POV[1], CAM_POV[2]),
        target: new THREE.Vector3(POV_TARGET[0], POV_TARGET[1], POV_TARGET[2]),
      };
      frameAz.current = null;
    }
  }, [povAt]);
  const { camera } = useThree();
  const lastReportedView = useRef<ViewId>(initialView ?? 'front');
  const lastSampleAt = useRef(0);
  // When recentering, also lerp camera height + distance back to home so
  // the user can always get back to a clean starting pose. The orbit target
  // is lerped in tandem so any pan offset accumulated by the user collapses
  // back to ORBIT_TARGET — without this, "recenter" would still leave the
  // arm visually shifted in the viewport.
  const recenterTarget = useRef<{ y: number; r: number } | null>(null);
  useEffect(() => {
    if (recenterAt > 0) {
      recenterTarget.current = { y: CAM_HOME[1], r: Math.hypot(CAM_HOME[0], CAM_HOME[2]) };
    }
  }, [recenterAt]);

  useFrame(({ clock }) => {
    // POV pose lerp takes priority and short-circuits the azimuth path: move the
    // camera to CAM_POV and the orbit pivot to POV_TARGET, then hand back to
    // OrbitControls so the user can fine-tune from the wearer's vantage.
    if (povTarget.current && !autoRotate) {
      const pose = povTarget.current;
      const orbit = orbitRef?.current;
      camera.position.lerp(pose.pos, 0.16);
      if (orbit) orbit.target.lerp(pose.target, 0.16);
      const arrived =
        camera.position.distanceTo(pose.pos) < 0.01 &&
        (!orbit || orbit.target.distanceTo(pose.target) < 0.01);
      if (arrived) {
        camera.position.copy(pose.pos);
        if (orbit) orbit.target.copy(pose.target);
        povTarget.current = null;
      }
      camera.lookAt(orbit ? orbit.target : pose.target);
      return; // skip the azimuth lerp + view sampler while moving to POV
    }
    // Live payoff-framing tween: azimuth-only, radius/height preserved — the
    // same easing profile as the view-chip lerp below. Mutually exclusive with
    // the chip path (arming either cancels the other).
    if (frameAz.current != null && !autoRotate) {
      const r = Math.hypot(camera.position.x, camera.position.z);
      const current = Math.atan2(camera.position.x, camera.position.z);
      let delta = frameAz.current - current;
      while (delta > Math.PI) delta -= 2 * Math.PI;
      while (delta < -Math.PI) delta += 2 * Math.PI;
      if (Math.abs(delta) < 0.004) {
        frameAz.current = null;
      } else {
        const step = Math.sign(delta) * Math.min(Math.abs(delta) * 0.18, 0.06);
        const nextAngle = current + step;
        camera.position.x = Math.sin(nextAngle) * r;
        camera.position.z = Math.cos(nextAngle) * r;
        const orbit = orbitRef?.current;
        if (orbit) camera.lookAt(orbit.target);
        else camera.lookAt(ORBIT_TARGET[0], ORBIT_TARGET[1], ORBIT_TARGET[2]);
      }
    }
    if (target && !autoRotate) {
      const r = Math.hypot(camera.position.x, camera.position.z);
      const current = Math.atan2(camera.position.x, camera.position.z);
      let delta = targetAz.current - current;
      while (delta > Math.PI) delta -= 2 * Math.PI;
      while (delta < -Math.PI) delta += 2 * Math.PI;
      // Ease toward target; cap step so very large angles still feel smooth.
      const step = Math.sign(delta) * Math.min(Math.abs(delta) * 0.18, 0.06);
      // Pull distance + height back to home alongside the azimuth lerp when
      // the user hit "recenter" (otherwise leave radius/height alone so an
      // ambient zoom is preserved across chip changes).
      let nextR = r;
      let nextY = camera.position.y;
      if (recenterTarget.current) {
        nextR = r + (recenterTarget.current.r - r) * 0.16;
        nextY = camera.position.y + (recenterTarget.current.y - camera.position.y) * 0.16;
      }
      const arrivedAz = Math.abs(delta) < 0.004;
      const arrivedR =
        !recenterTarget.current ||
        (Math.abs(nextR - recenterTarget.current.r) < 0.003 &&
          Math.abs(nextY - recenterTarget.current.y) < 0.003);
      // Pull orbit target (the camera's lookAt pivot) back toward home so
      // any user pan is undone alongside the azimuth/distance lerp.
      const orbit = orbitRef?.current;
      if (recenterTarget.current && orbit) {
        orbit.target.lerp(
          new THREE.Vector3(ORBIT_TARGET[0], ORBIT_TARGET[1], ORBIT_TARGET[2]),
          0.16,
        );
      }

      if (arrivedAz && arrivedR) {
        if (recenterTarget.current) {
          camera.position.y = recenterTarget.current.y;
          const finalR = recenterTarget.current.r;
          camera.position.x = Math.sin(targetAz.current) * finalR;
          camera.position.z = Math.cos(targetAz.current) * finalR;
          if (orbit) orbit.target.set(ORBIT_TARGET[0], ORBIT_TARGET[1], ORBIT_TARGET[2]);
          recenterTarget.current = null;
        }
        camera.lookAt(ORBIT_TARGET[0], ORBIT_TARGET[1], ORBIT_TARGET[2]);
        onArrived();
      } else {
        const nextAngle = current + step;
        camera.position.x = Math.sin(nextAngle) * nextR;
        camera.position.z = Math.cos(nextAngle) * nextR;
        camera.position.y = nextY;
        if (orbit) {
          camera.lookAt(orbit.target);
        } else {
          camera.lookAt(ORBIT_TARGET[0], ORBIT_TARGET[1], ORBIT_TARGET[2]);
        }
      }
    }

    // Clamp the orbit target so a wild pan can't drag the arm completely
    // off-screen. The arm spans roughly y ∈ [-0.5*HEIGHT, +0.5*HEIGHT] with
    // the shoulder cap extending up to ~+0.55 and the hand down to ~-0.6.
    // Allowing the target to drift ±1.2 vertically from SHOULDER_TARGET_Y
    // lets the user pull EITHER endpoint — shoulder cap or wrist/hand — all
    // the way to the center of frame, plus a bit of headroom for elbow-bend
    // poses where the hand swings forward and lower. Horizontal pan is a
    // bit tighter since the arm is narrow on that axis.
    const orbit2 = orbitRef?.current;
    if (orbit2 && !recenterTarget.current) {
      const PAN_Y = 1.2;
      const PAN_X = 0.8;
      const PAN_Z = 0.8;
      const t = orbit2.target;
      const dy = t.y - SHOULDER_TARGET_Y;
      if (Math.abs(dy) > PAN_Y) t.y = SHOULDER_TARGET_Y + Math.sign(dy) * PAN_Y;
      if (Math.abs(t.x) > PAN_X) t.x = Math.sign(t.x) * PAN_X;
      if (Math.abs(t.z) > PAN_Z) t.z = Math.sign(t.z) * PAN_Z;
    }

    const now = clock.elapsedTime;
    if (now - lastSampleAt.current > 0.1) {
      lastSampleAt.current = now;
      const az = Math.atan2(camera.position.x, camera.position.z);
      const deg = (az * 180) / Math.PI;
      const abs = Math.abs(deg);
      const next: ViewId = abs <= 45 ? 'front' : abs >= 135 ? 'back' : 'side';
      if (next !== lastReportedView.current) {
        lastReportedView.current = next;
        onActiveChange(next);
      }
    }
  });

  return null;
}

// ===========================================================================
// ArmCylinder — the lathe geometry + texture + shoulder + hand.
// ===========================================================================

function ArmCylinder({
  arm,
  layers,
  images: imagesProp,
  elbowDeg,
  wristFlexDeg,
  forearmRotDeg,
  showLandmarks,
  showCallouts,
  selectedId,
  editable = true,
  onSelect,
  onLayerDragStart,
  onLayerDragLive,
  onLayerDragEnd,
  onLayerResizeStart,
  onLayerResizeLive,
  onLayerResizeEnd,
  orbitRef,
  onSkinLongPress,
  justPlacedLayerId,
  onPlacedPulseDone,
}: {
  arm: Arm;
  layers: Layer[];
  images?: Map<string, HTMLImageElement>;
  elbowDeg: number;
  wristFlexDeg: number;
  forearmRotDeg: number;
  showLandmarks: boolean;
  showCallouts: boolean;
  selectedId?: string | null;
  editable?: boolean;
  onSelect?: (id: string | null) => void;
  onLayerDragStart?: (id: string) => void;
  onLayerDragLive?: (
    id: string,
    patch: { angleDeg?: number; y?: number; rotation?: number },
  ) => void;
  onLayerDragEnd?: (id: string) => void;
  onLayerResizeStart?: (id: string) => void;
  onLayerResizeLive?: (
    id: string,
    patch: { widthCm?: number; heightCm?: number; rotation?: number },
  ) => void;
  onLayerResizeEnd?: (id: string) => void;
  orbitRef?: React.MutableRefObject<OrbitControlsImpl | null>;
  onSkinLongPress?: (spot: { angleDeg: number; y: number }) => void;
  justPlacedLayerId?: string | null;
  onPlacedPulseDone?: () => void;
}) {
  // When the caller supplies an `images` prop we use it directly; otherwise
  // fall back to the default fetcher hook.
  const internalImages = useLayerImages(imagesProp ? [] : layers);
  const images = imagesProp ?? internalImages;

  const bounds = useMemo(() => trapezoidBounds(arm), [arm]);

  const upperFrac =
    arm.length.shoulderToElbow /
    Math.max(0.001, arm.length.shoulderToElbow + arm.length.elbowToWrist);
  // Geometry is oriented SHOULDER-UP / WRIST-DOWN: yCm=0 (shoulder) maps to
  // y_world = +0.5*HEIGHT (top); yCm=heightCm (wrist) maps to -0.5*HEIGHT
  // (bottom). The painted texture's V axis is flipped via repeat.y/offset.y
  // below so the canvas top (yCm=0) still lines up with the shoulder vertices.
  const elbowY = (0.5 - upperFrac) * HEIGHT;
  const elbowRad = (elbowDeg * Math.PI) / 180;
  // The bend zone widens with deeper flex: a 0° elbow needs no smoothing, but
  // a 120° elbow needs a much longer transition or the inner crease becomes
  // a visible kink. Clamp the result so the zone never extends past the
  // wrist (the wristPos calc assumes full rotation there).
  const bendHalf = Math.min(
    Math.abs(elbowY - -0.5 * HEIGHT) - 0.02,
    HEIGHT * BEND_HALF_FRAC * (1 + Math.min(1.3, Math.abs(elbowRad) / Math.PI) * 1.6),
  );

  const maxRadiusCm = bounds.widthCm / (2 * Math.PI);
  const cmToWorldR = (rCm: number) => (rCm / maxRadiusCm) * WORLD_MAX_R;
  const worldRadiusAt = (yCm: number) => cmToWorldR(smoothRadiusCm(arm, yCm));

  const wristRadiusWorld = useMemo(
    () => cmToWorldR(arm.circumference.wrist / (2 * Math.PI)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [arm.circumference.wrist, bounds.widthCm],
  );
  const shoulderRadiusWorld = useMemo(
    () => cmToWorldR(arm.circumference.shoulder / (2 * Math.PI)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [arm.circumference.shoulder, bounds.widthCm],
  );

  // Smoothly-blended bend fraction at a given world y. In the SHOULDER-UP
  // layout the forearm sits BELOW the elbow (y < elbowY): vertices above the
  // bend zone (bicep side) get no rotation; vertices below (forearm side)
  // get full rotation; vertices inside the zone smoothstep between.
  const bendFracAt = (y: number): number => {
    const top = elbowY + bendHalf;
    const bot = elbowY - bendHalf;
    if (y >= top) return 0;
    if (y <= bot) return 1;
    return smoothstep((top - y) / (2 * bendHalf));
  };
  // Apply the bend transform to a point. Smooth fractional rotation around
  // the X-axis pivot (0, elbowY, 0). The forearm sits below the elbow (dy<0)
  // and a positive elbow angle should swing it FORWARD (+Z). The rotation
  // matrix used here is Rx(-α) under the three.js convention, which gives
  // new_z = -dy * sinα > 0 for dy<0 — exactly the desired direction.
  const applyBend = (x: number, y: number, z: number): [number, number, number] => {
    const frac = bendFracAt(y);
    if (frac === 0) return [x, y, z];
    const angle = elbowRad * frac;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const dy = y - elbowY;
    return [x, elbowY + dy * cosA + z * sinA, -dy * sinA + z * cosA];
  };
  // Latest bend transform for event-time reads (the corner-grip projection
  // runs from pointer handlers, outside the render closure) — same pattern
  // as paintArgsRef below.
  const applyBendRef = useRef(applyBend);
  applyBendRef.current = applyBend;

  const geometry = useMemo(() => {
    // Segment count is shared with the wallV() UV math above — the cap-hit
    // rejection depends on the exact point count of this path.
    const segments = LATHE_SEGMENTS;
    const radial = 144;
    const points: THREE.Vector2[] = [];
    const topY = 0.5 * HEIGHT;
    const bottomY = -0.5 * HEIGHT;
    // SHOULDER-UP layout. Build the lathe path TOP→BOTTOM (shoulder cap,
    // then loop shoulder→wrist, then wrist cap) and reverse — the reverse
    // produces the bottom-to-top vertex order LatheGeometry needs to give
    // OUTWARD-facing normals when phi sweeps CCW. Flipping this order
    // inverts the winding so the texture renders on the INSIDE of the
    // cylinder (the e2e sandbox test guards against that regression).
    points.push(new THREE.Vector2(0.001, topY + 0.01));
    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      const yCm = t * bounds.heightCm;
      const r = worldRadiusAt(yCm);
      const y = (0.5 - t) * HEIGHT;
      points.push(new THREE.Vector2(r, y));
    }
    points.push(new THREE.Vector2(0.001, bottomY - 0.01));
    points.reverse();
    const g = new THREE.LatheGeometry(points, radial);

    if (elbowRad > 0.001) {
      const pos = g.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        const y = pos.getY(i);
        const z = pos.getZ(i);
        const [nx, ny, nz] = applyBend(x, y, z);
        if (nx !== x || ny !== y || nz !== z) pos.setXYZ(i, nx, ny, nz);
      }
      pos.needsUpdate = true;
    }
    g.computeVertexNormals();
    return g;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arm, bounds, elbowRad, elbowY, bendHalf]);

  const wristPos = useMemo<[number, number, number]>(() => {
    // Wrist sits at the BOTTOM of the cylinder, well below the bend zone —
    // full rotation applies. dy = yWrist - elbowY < 0, and applyBend's
    // Rx(-α) form gives new_z = -dy * sin α > 0 (swings forward).
    const yWrist = -0.5 * HEIGHT;
    const dy = yWrist - elbowY;
    const newY = elbowY + dy * Math.cos(elbowRad);
    const newZ = -dy * Math.sin(elbowRad);
    return [0, newY, newZ];
  }, [elbowRad, elbowY]);

  // Pre-computed landmark world positions, with bend applied to the spine
  // point and tangent angle. SHOULDER-UP layout: yCm=0 (shoulder) → top
  // (+0.5*HEIGHT); yCm=heightCm (wrist) → bottom (-0.5*HEIGHT).
  const landmarkPoses = useMemo(() => {
    return landmarks(arm).map((row) => {
      const yWorld = (0.5 - row.yCm / bounds.heightCm) * HEIGHT;
      const rWorld = worldRadiusAt(row.yCm);
      const [, py, pz] = applyBend(0, yWorld, 0);
      const angle = elbowRad * bendFracAt(yWorld);
      return { ...row, yWorld, rWorld, py, pz, angle };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arm, bounds, elbowRad, elbowY, bendHalf]);

  const { texture, canvas } = useMemo(() => {
    const c = document.createElement('canvas');
    c.width = TEX_W;
    c.height = TEX_H;
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    // Reversing the lathe points (above, for outward normals) ALSO mirrors
    // U-perception from the viewer's POV. The lathe gives uGeom=0 at the
    // FRONT of the cylinder (phi=0, +Z side, what the camera looks at) and
    // wraps around to uGeom=1 at the same point. With repeat.x = -1 and
    // offset.x = 0.5, u_used = 0.5 - uGeom, which means:
    //   uGeom = 0   (front)  → u_used = 0.5  (canvas center, angleDeg = 0)   ✓
    //   uGeom = 0.5 (back)   → u_used = 0    (canvas edge,  angleDeg = ±180) ✓
    // So the outer-arm seam (±180°) lands at the seam in the painted canvas
    // and the inner arm (0°) faces the camera — which is what the hit-test
    // below assumes. ("Inner" here means the palm-facing/flexor side of the
    // default pose, not "outer" as this comment used to claim — the Hand
    // component below renders the default pose palm-forward, i.e. facing
    // +Z/the camera, and LatheGeometry's phi=0 (uGeom=0) is world +Z
    // [vertex.x = r·sin(phi), vertex.z = r·cos(phi)]. Verified empirically
    // in e2e/arm-angle-convention.spec.ts; see src/lib/arm.ts's
    // INNER_ARM_DEG/OUTER_ARM_DEG for the full writeup.)
    tex.repeat.x = -1;
    tex.offset.x = 0.5;
    // V: identity transform. Three.js CanvasTexture defaults to flipY = true,
    // which already maps painted-canvas-top → texture v=1, and the lathe's
    // post-reverse uvY=1 sits at the geometry's top vertex (shoulder cap) —
    // so the chain canvas-top → sampled-at-top → cylinder-top "just works"
    // without an extra flip. A repeat.y=-1 here was double-inverting and
    // putting shoulder paintings at the wrist end of the cylinder.
    tex.repeat.y = 1;
    tex.offset.y = 0;
    tex.anisotropy = 4;
    return { texture: tex, canvas: c };
  }, []);

  const loadedImageCount = layers.reduce(
    (n, l) => (l.imageBlobId && images.has(l.imageBlobId) ? n + 1 : n),
    0,
  );

  // ------------------------------------------------------------------------
  // Repaint scheduling. Every state change used to repaint the
  // full 1024x2048 canvas synchronously in this effect — once per pointermove
  // during a drag. Now the effect only marks the texture dirty; the scheduler
  // coalesces to ONE paint + GPU upload per animation frame, reading the
  // LATEST props through paintArgsRef at flush time (last state wins). While
  // a gesture is live (drag/pinch/wheel — see gestureActiveRef) the paint
  // composites pre-shadowed cached sprites instead of re-blurring every
  // layer; gesture end explicitly requests a 'full' repaint so the settled
  // render is pixel-identical to the pre-cache painter.
  // ------------------------------------------------------------------------
  const spriteCache = useMemo(() => new SpriteCache(), []);
  const paintArgsRef = useRef({ arm, layers, images, selectedId, editable });
  paintArgsRef.current = { arm, layers, images, selectedId, editable };
  const gestureActiveRef = useRef(false);
  const paintNow = useCallback(
    (quality: 'fast' | 'full') => {
      const a = paintArgsRef.current;
      paintTexture(
        canvas,
        a.arm,
        a.layers,
        a.images,
        a.selectedId,
        a.editable,
        quality === 'fast' ? spriteCache : undefined,
      );
      texture.needsUpdate = true;
    },
    [canvas, texture, spriteCache],
  );
  // The scheduler lives in an effect + ref, NOT useMemo: StrictMode's dev
  // double-mount runs the unmount cleanup once against a memoized value that
  // survives the simulated remount, so a useMemo scheduler came back
  // permanently disposed and every repaint after mount was a silent no-op.
  // The effect gives the second setup a fresh, live scheduler; the cleanup
  // also resets paintedOnceRef so the remount takes the synchronous
  // first-paint branch below, exactly like a real mount.
  const paintSchedulerRef = useRef<PaintScheduler | null>(null);
  const paintedOnceRef = useRef(false);
  useEffect(() => {
    const scheduler = createPaintScheduler(paintNow);
    paintSchedulerRef.current = scheduler;
    return () => {
      scheduler.dispose();
      if (paintSchedulerRef.current === scheduler) paintSchedulerRef.current = null;
      paintedOnceRef.current = false;
      spriteCache.clear();
    };
  }, [paintNow, spriteCache]);

  useEffect(() => {
    // First paint stays synchronous — the mount frame (and the off-screen
    // capture path, which reads the canvas within two rAFs of mounting) must
    // never render an unpainted texture. Everything after goes through the
    // frame-coalescing scheduler.
    if (!paintedOnceRef.current) {
      paintedOnceRef.current = true;
      paintNow('full');
      return;
    }
    paintSchedulerRef.current?.request(gestureActiveRef.current ? 'fast' : 'full');
  }, [paintNow, arm, layers, canvas, texture, images, loadedImageCount, selectedId, editable]);

  useEffect(() => () => {
    texture.dispose();
    geometry.dispose();
  }, [texture, geometry]);

  const material = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        map: texture,
        roughness: 0.65,
        metalness: 0.0,
        color: '#e8d8c4',
        side: THREE.FrontSide,
      }),
    [texture],
  );
  useEffect(() => () => material.dispose(), [material]);

  // Untextured skin for the shoulder cap + hand. NOT the material color of
  // the wall ('#e8d8c4') — the wall's final tone is texture × color, so the
  // bare-material parts must use the pre-multiplied tone or they read as
  // bright whipped cream against the tan arm (part of the "lollipop" look).
  // '#cdb193' ≈ the wall gradient's skin tones × '#e8d8c4'.
  const skinMat = useMemo(
    () => new THREE.MeshStandardMaterial({ color: '#cdb193', roughness: 0.7 }),
    [],
  );
  useEffect(() => () => skinMat.dispose(), [skinMat]);

  // Debug snapshot used by e2e tests to assert two geometry invariants:
  //   1. Hand sits BELOW the shoulder cap (handCenterY < shoulderCenterY).
  //   2. The cylinder's surface normal at the +X side points outward
  //      (sampleNormal.x > 0) — guards against a winding flip that would
  //      render the texture on the inside of the arm.
  // The values are in the cylinder group's LOCAL frame (pre-tilt). Cheap
  // to populate and stays out of the rendered output.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const pos = geometry.attributes.position as THREE.BufferAttribute;
    const norm = geometry.attributes.normal as THREE.BufferAttribute;
    // LatheGeometry layout: outer loop i=0..segments, inner j=0..points-1.
    // We passed `radial` (144) as the segments param; points.length comes
    // from the loop + 2 caps. Recover it from the vertex count to stay
    // robust if either constant changes later.
    const radialCount = 144;
    const pointsCount = Math.round(pos.count / (radialCount + 1));
    // i at the +X side (phi = π/2), j at roughly the middle of the path.
    const iX = Math.floor(radialCount / 4);
    const jMid = Math.floor(pointsCount / 2);
    const idx = iX * pointsCount + jMid;
    const sampleVertex = {
      x: pos.getX(idx),
      y: pos.getY(idx),
      z: pos.getZ(idx),
    };
    const sampleNormal = {
      x: norm.getX(idx),
      y: norm.getY(idx),
      z: norm.getZ(idx),
    };
    (window as unknown as { __arm3DDebug?: object }).__arm3DDebug = {
      // Matches the shoulder ellipsoid's <mesh position> below — the cap is
      // seated into the cylinder top, so its center sits just under the rim.
      shoulderCenterY: 0.5 * HEIGHT - shoulderRadiusWorld * 0.09,
      handCenterY: wristPos[1],
      sampleVertex,
      sampleNormal,
    };
  }, [geometry, wristPos, shoulderRadiusWorld]);

  // ------------------------------------------------------------------------
  // Direct manipulation: pointer events on the cylinder mesh.
  //
  // pointerdown is delegated to r3f (we read event.uv from the raycast hit).
  // pointermove + pointerup are upgraded to window-level listeners with a
  // manually-driven Raycaster — r3f's per-frame raycast only fires
  // pointermove while the cursor is over the mesh, and even setPointerCapture
  // on the canvas doesn't always restore e.uv mid-drag (raycast still
  // depends on a hit, and a fast drag past the silhouette would otherwise
  // freeze the layer in place). The window listeners track the pointer in
  // CSS pixels, raycast against the same mesh, and pull (u, v) off the
  // intersection — same source of truth as the pointerdown path.
  // ------------------------------------------------------------------------
  const interactive = onSelect != null || onLayerDragLive != null;
  const meshRef = useRef<THREE.Mesh>(null);
  const { gl, camera } = useThree();
  // True while a corner-grip resize drag (useCornerResize, below) owns the
  // pointer — the r3f pointerdown path must not also start a select/move.
  const cornerActiveRef = useRef(false);
  const dragRef = useRef<{
    id: string;
    // 'move' = translate angleDeg/y (default). 'rotate' = shift-drag, spins
    // the layer around the grabbed copy's center.
    mode: 'move' | 'rotate';
    initAngleDeg: number;
    initY: number;
    initRotation: number;
    // For rotate mode: the pivot is the grabbed copy's UV center plus the
    // pointer's initial angle around it (in canvas-px space). Subsequent
    // moves recompute the pointer angle and add the delta to initRotation.
    pivotUCenter: number;
    pivotVCenter: number;
    initPivotAngleRad: number;
    // (uv at hit) - (uCenter of the COPY that was grabbed): keeps grab offset
    // stable across the drag. With repeats>1, copies live at the layer's
    // angleDeg + copyOffsetDeg; we stash that offset so applyDragUV can
    // recover the base angleDeg from the new copy-center.
    grabDU: number;
    grabDV: number;
    copyOffsetDeg: number;
    startScreenX: number; // for tap-vs-drag threshold (CSS pixels)
    startScreenY: number;
    moved: boolean;
    onMove: (e: PointerEvent) => void;
    onUp: (e: PointerEvent) => void;
  } | null>(null);

  // Returns the layer-id of the topmost layer at (uGeo, vGeo), or null if
  // the click landed on bare skin. vGeo must be WALL-normalized (via wallV;
  // cap hits never reach here). Handles per-layer rotation by rotating
  // the hit point into the layer's local frame; handles U-wrap (a layer
  // straddling the seam) by comparing du through the shortest arc. With
  // repeats>1, a click on any of the N copies maps back to the source
  // layer's id — we try each copy's center angle in turn.
  //
  // LOCKED layers are hit-testable: lock means "don't move it", not "can't
  // look at it" — a locked layer stays selectable (the inspector shows its
  // numbers, the strip can unlock it) while every drag/resize/rotate path
  // checks .locked and declines (locked layers were fully inert,
  // un-fixable from a phone with no lock toggle in reach).
  const hitTestLayer = useCallback(
    (uGeo: number, vGeo: number): string | null => {
      const uTex = 0.5 - uGeo;
      const vTex = 1 - vGeo;
      for (const l of layers) {
        if (l.hidden) continue;
        const yCenter = l.y + l.heightCm / 2;
        const circ = widthAtY(arm, yCenter);
        const vCenter = yCenter / bounds.heightCm;
        const wU = l.widthCm / circ;
        const hV = l.heightCm / bounds.heightCm;
        const repeats = Math.max(1, Math.floor(l.repeats ?? 1));
        let hit = false;
        for (let k = 0; k < repeats && !hit; k++) {
          const angleDeg = (() => {
            let a = l.angleDeg + (k * 360) / repeats;
            while (a > 180) a -= 360;
            while (a <= -180) a += 360;
            return a;
          })();
          const uCenter = (angleDeg + 180) / 360;
          // Bring hit point into layer-local pre-rotation coords. Scale to
          // canvas px (W, H) so the rotation is uniform regardless of UV
          // anisotropy; texture aspect ratio doesn't matter because we then
          // compare against the same canvas-space half-extents.
          const du = wrapDU(uTex, uCenter);
          const dv = vTex - vCenter;
          const dx = du * TEX_W;
          const dy = dv * TEX_H;
          const rot = (-l.rotation * Math.PI) / 180;
          const cosR = Math.cos(rot);
          const sinR = Math.sin(rot);
          const lx = dx * cosR - dy * sinR;
          const ly = dx * sinR + dy * cosR;
          const halfW = (wU * TEX_W) / 2;
          const halfH = (hV * TEX_H) / 2;
          if (Math.abs(lx) <= halfW && Math.abs(ly) <= halfH) hit = true;
        }
        if (hit) return l.id;
      }
      return null;
    },
    [arm, bounds, layers],
  );

  const setOrbitEnabled = useCallback(
    (enabled: boolean) => {
      if (orbitRef?.current) orbitRef.current.enabled = enabled;
    },
    [orbitRef],
  );

  // Reusable Raycaster for the window-level drag. Vec2 is reused per move
  // to avoid GC pressure on a hot path.
  const raycasterRef = useRef(new THREE.Raycaster());
  const ndcRef = useRef(new THREE.Vector2());

  // Compute the cylinder hit (mesh-uv + screen → world) for an absolute
  // CSS-pixel pointer position. Only WALL hits count: cap-fan intersections
  // (the discs closing the shoulder/wrist ends) are skipped in favor of the
  // wall surface behind them, else treated as a miss. Returns null when the
  // pointer leaves the arm entirely — the caller freezes the drag at the
  // last valid position rather than jumping. `v` is wall-normalized (0..1
  // over the painted arm), not the raw lathe uv.y.
  const raycastUV = useCallback(
    (clientX: number, clientY: number): { u: number; v: number } | null => {
      const mesh = meshRef.current;
      if (!mesh) return null;
      const rect = gl.domElement.getBoundingClientRect();
      ndcRef.current.set(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1,
      );
      raycasterRef.current.setFromCamera(ndcRef.current, camera);
      const hits = raycasterRef.current.intersectObject(mesh, false);
      for (const h of hits) {
        if (!h.uv) continue;
        const v = wallV(h.uv.y);
        if (v == null) continue; // cap fan — try the surface behind it
        return { u: h.uv.x, v };
      }
      return null;
    },
    [gl, camera],
  );

  // Apply a UV hit (geometry-u + WALL-normalized v) to the currently-dragged
  // layer using the grab offset stashed at pointerdown — keeps the click-
  // relative position on the layer stable across the drag.
  const applyDragUV = useCallback(
    (uGeo: number, vGeo: number) => {
      const d = dragRef.current;
      if (!d || !d.id) return;
      const layer = layers.find((l) => l.id === d.id);
      if (!layer) return;
      const uTex = 0.5 - uGeo;
      const vTex = 1 - vGeo;

      if (d.mode === 'rotate') {
        // Pointer angle around the grabbed copy's center, measured in canvas
        // pixels (TEX_W × TEX_H) so the U/V anisotropy doesn't twist the
        // gesture. Sign on dx is negated because the cylinder's texture is
        // mirrored via repeat.x=-1: a clockwise drag on screen lands as
        // counterclockwise in u_canvas space. Negating dx restores the
        // expected "drag clockwise → layer rotates clockwise" feel.
        const dx = -wrapDU(uTex, d.pivotUCenter) * TEX_W;
        const dy = (vTex - d.pivotVCenter) * TEX_H;
        const angleNow = Math.atan2(dy, dx);
        const deltaRad = angleNow - d.initPivotAngleRad;
        const rotation = d.initRotation + (deltaRad * 180) / Math.PI;
        onLayerDragLive?.(d.id, { rotation });
        return;
      }

      const newUCenter = uTex - d.grabDU;
      const newVCenter = vTex - d.grabDV;
      // newUCenter is the new center for the COPY that was grabbed; subtract
      // the copy's offset to recover the underlying layer.angleDeg.
      const angleDeg = normAngle(newUCenter * 360 - 180 - d.copyOffsetDeg);
      const yCenter = newVCenter * bounds.heightCm;
      const yTop = yCenter - layer.heightCm / 2;
      const minY = 0;
      const maxY = Math.max(0, bounds.heightCm - layer.heightCm);
      const nextY = Math.max(minY, Math.min(maxY, yTop));
      onLayerDragLive?.(d.id, { angleDeg, y: nextY });
    },
    [bounds, layers, onLayerDragLive],
  );

  const onPointerDown = useCallback(
    (e: ThreeEvent<PointerEvent>) => {
      if (!interactive || !e.uv) return;
      // A corner-grip drag (useCornerResize) claimed this pointer in the
      // capture phase before r3f dispatched it here — don't also start a
      // select/move gesture on the same finger.
      if (cornerActiveRef.current) return;
      // Cap-fan press (the disc closing the shoulder/wrist end) → not a
      // paintable spot; treat it exactly like bare skin so orbit owns it.
      const vWall = wallV(e.uv.y);
      const hit = vWall == null ? null : hitTestLayer(e.uv.x, vWall);
      // Locked layers select on tap but never drag — route them through the
      // tap-select path below alongside "not yet selected".
      const hitLocked = hit ? layers.find((l) => l.id === hit)?.locked === true : false;
      if (!hit || hit !== selectedId || hitLocked) {
        // Bare skin, OR a layer that is NOT currently selected. Either way
        // orbit controls owns the drag — don't capture, don't stopPropagation.
        // A still TAP resolves on release: select the layer under the pointer,
        // or deselect when the tap landed on skin. Requiring select-before-
        // move keeps orbit gestures that start on a tattooed patch from
        // yanking the layer around (owner report: "rotating the arm selects
        // and moves flashes I don't want").
        const startX = e.nativeEvent.clientX;
        const startY = e.nativeEvent.clientY;
        const pointerId = e.nativeEvent.pointerId;
        let moved = false;

        // Long-press "place here" — armed only on genuinely BARE
        // wall skin (never a layer hit, never the cap fans). Cancel rules are
        // movement (>8px), a SECOND touch (pinch), pointerup/-cancel — never
        // an OrbitControls event (its `start` fires on plain pointerdown).
        const lpSpot =
          onSkinLongPress && hit == null && vWall != null
            ? {
                // Same uv→cylinder conversion the drag math uses: texture
                // u = 0.5 − uGeo, and a layer centered at angleDeg d sits at
                // uCenter = (d + 180)/360. Layer y-space runs in the FLIPPED
                // wall coordinate (vTex = 1 − vGeo — see hitTestLayer and
                // applyDragUV above): shoulder is y=0, wrist is y=heightCm.
                angleDeg: normAngle((0.5 - e.uv.x) * 360 - 180),
                y: (1 - vWall) * bounds.heightCm,
              }
            : null;
        let lpFired = false;
        let cueTimer: number | undefined;
        let fireTimer: number | undefined;
        let ripple: HTMLDivElement | null = null;
        const clearLongPress = () => {
          if (cueTimer !== undefined) clearTimeout(cueTimer);
          if (fireTimer !== undefined) clearTimeout(fireTimer);
          cueTimer = fireTimer = undefined;
          if (ripple) {
            ripple.remove();
            ripple = null;
          }
        };
        // A second finger = pinch — cancel. Guard on pointerId so the very
        // pointerdown that armed this (still propagating to window) doesn't
        // cancel itself.
        const onSecondPointer = (pe: PointerEvent) => {
          if (pe.pointerId !== pointerId) clearLongPress();
        };
        if (lpSpot) {
          cueTimer = window.setTimeout(() => {
            // Growing ring cue at the touch point (DOM overlay, 24→44px).
            ripple = document.createElement('div');
            ripple.dataset.testid = 'place-here-ripple';
            Object.assign(ripple.style, {
              position: 'fixed',
              left: `${startX}px`,
              top: `${startY}px`,
              width: '24px',
              height: '24px',
              marginLeft: '-12px',
              marginTop: '-12px',
              borderRadius: '9999px',
              border: '2px solid rgba(231,86,58,0.9)',
              boxShadow: '0 0 12px rgba(231,86,58,0.5)',
              pointerEvents: 'none',
              zIndex: '60',
            } as Partial<CSSStyleDeclaration>);
            document.body.appendChild(ripple);
            ripple.animate(
              [
                { width: '24px', height: '24px', marginLeft: '-12px', marginTop: '-12px', opacity: 0.6 },
                { width: '44px', height: '44px', marginLeft: '-22px', marginTop: '-22px', opacity: 1 },
              ],
              { duration: 200, fill: 'forwards' },
            );
          }, 250);
          fireTimer = window.setTimeout(() => {
            lpFired = true;
            clearLongPress();
            navigator.vibrate?.(10);
            onSkinLongPress!(lpSpot);
          }, 500);
          window.addEventListener('pointerdown', onSecondPointer);
        }

        const onMove = (me: PointerEvent) => {
          const dist = Math.hypot(me.clientX - startX, me.clientY - startY);
          if (dist > 5) moved = true;
          if (dist > 8) clearLongPress(); // movement hands the gesture to orbit
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          window.removeEventListener('pointerdown', onSecondPointer);
          clearLongPress();
          if (lpFired) return; // the long-press consumed this gesture
          if (moved) return;
          if (hit) onSelect?.(hit);
          else if (selectedId) onSelect?.(null);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        return;
      }

      // Press on the ALREADY-selected layer → begin a move/rotate drag.
      e.stopPropagation();
      const layer = layers.find((l) => l.id === hit)!;
      const yCenter = layer.y + layer.heightCm / 2;
      const vCenter = yCenter / bounds.heightCm;
      const hitUTex = 0.5 - e.uv.x;
      const hitVTex = 1 - vWall!;
      // Find which copy the user grabbed (k=0 by default). Pick the copy
      // whose center is closest to the hit in u-space; this maps a click on
      // copy k back to copyOffsetDeg = k·(360/N) so dragging moves only the
      // underlying angleDeg, not the visual relationship between copies.
      const repeatsForGrab = Math.max(1, Math.floor(layer.repeats ?? 1));
      let copyOffsetDeg = 0;
      let bestDist = Infinity;
      for (let k = 0; k < repeatsForGrab; k++) {
        const offset = (k * 360) / repeatsForGrab;
        let aDeg = layer.angleDeg + offset;
        while (aDeg > 180) aDeg -= 360;
        while (aDeg <= -180) aDeg += 360;
        const ucK = (aDeg + 180) / 360;
        const d = Math.abs(wrapDU(hitUTex, ucK));
        if (d < bestDist) {
          bestDist = d;
          copyOffsetDeg = offset;
        }
      }
      let grabbedCopyAngle = layer.angleDeg + copyOffsetDeg;
      while (grabbedCopyAngle > 180) grabbedCopyAngle -= 360;
      while (grabbedCopyAngle <= -180) grabbedCopyAngle += 360;
      const uCenter = (grabbedCopyAngle + 180) / 360;
      const grabDU = wrapDU(hitUTex, uCenter);
      const grabDV = hitVTex - vCenter;
      setOrbitEnabled(false);

      const startX = e.nativeEvent.clientX;
      const startY = e.nativeEvent.clientY;

      const onMove = (me: PointerEvent) => {
        const d = dragRef.current;
        if (!d || !d.id) return;
        // Tap vs drag classification in CSS pixels — independent of camera
        // zoom (a small UV delta at high zoom is a big screen-px delta).
        if (!d.moved) {
          if (Math.hypot(me.clientX - d.startScreenX, me.clientY - d.startScreenY) < 5) return;
          d.moved = true;
          gestureActiveRef.current = true; // sprite-cached repaints until pointerup
          onLayerDragStart?.(d.id);
        }
        const uv = raycastUV(me.clientX, me.clientY);
        if (!uv) return; // pointer drifted off the silhouette; pause until it returns
        applyDragUV(uv.u, uv.v);
      };
      const onUp = () => {
        const d = dragRef.current;
        dragRef.current = null;
        setOrbitEnabled(true);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (d?.moved) {
          // Drag settle: back to full-quality painting, and repaint NOW so
          // the sprite-cache shortcuts never persist visually.
          gestureActiveRef.current = false;
          paintSchedulerRef.current?.request('full');
          onLayerDragEnd?.(d.id);
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);

      // Modifier-aware gesture mode. Shift-drag on a selected (or just-
      // selected) layer = rotate around the grabbed copy's center. Plain
      // drag = move. Capture the cursor's initial angle around the copy
      // center now so the rotate gesture has a stable reference even if
      // the user wiggles past the tap-vs-drag threshold.
      const wantsRotate = e.nativeEvent.shiftKey;
      const mode: 'move' | 'rotate' = wantsRotate ? 'rotate' : 'move';
      const pivotDx = -wrapDU(hitUTex, uCenter) * TEX_W;
      const pivotDy = (hitVTex - vCenter) * TEX_H;
      const initPivotAngleRad = Math.atan2(pivotDy, pivotDx);

      dragRef.current = {
        id: hit,
        mode,
        initAngleDeg: layer.angleDeg,
        initY: layer.y,
        initRotation: layer.rotation,
        pivotUCenter: uCenter,
        pivotVCenter: vCenter,
        initPivotAngleRad,
        grabDU,
        grabDV,
        copyOffsetDeg,
        startScreenX: startX,
        startScreenY: startY,
        moved: false,
        onMove,
        onUp,
      };
    },
    // hitTestLayer + layers + bounds capture the geometry; selectedId
    // changes per click but is read directly from the closure so the
    // handlers stay reentrant across rapid clicks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      interactive,
      hitTestLayer,
      layers,
      bounds,
      selectedId,
      onSelect,
      onSkinLongPress,
      onLayerDragStart,
      onLayerDragEnd,
      raycastUV,
      applyDragUV,
    ],
  );

  // On unmount, make sure no stray window listeners outlive the canvas.
  useEffect(() => {
    return () => {
      const d = dragRef.current;
      if (d) {
        window.removeEventListener('pointermove', d.onMove);
        window.removeEventListener('pointerup', d.onUp);
        window.removeEventListener('pointercancel', d.onUp);
      }
      gestureActiveRef.current = false;
    };
  }, []);

  // ------------------------------------------------------------------------
  // Wheel-to-resize: when a layer is selected, scrolling over the canvas
  // scales its widthCm + heightCm uniformly. OrbitControls.enableZoom is
  // always-true now (the selection gate hijacked pinch-zoom on
  // touch), so when this handler CLAIMS a wheel tick it must also stop it
  // from reaching OrbitControls: this listener registered before drei's
  // OrbitControls connected (child effects flush before later siblings'), so
  // stopImmediatePropagation reliably starves the camera dolly; unclaimed
  // ticks (no selection / locked layer) fall through and zoom the camera.
  // The listener attaches once for the cylinder's lifetime and reads live
  // state through a ref so re-renders mid-gesture don't restart the gesture
  // (which would explode the undo stack).
  // ------------------------------------------------------------------------
  const wheelStateRef = useRef({
    selectedId,
    layers,
    arm,
    bounds,
    editable,
    onLayerResizeStart,
    onLayerResizeLive,
    onLayerResizeEnd,
  });
  wheelStateRef.current = {
    selectedId,
    layers,
    arm,
    bounds,
    editable,
    onLayerResizeStart,
    onLayerResizeLive,
    onLayerResizeEnd,
  };
  const resizeGestureRef = useRef<{
    active: boolean;
    id: string | null;
    endTimer: ReturnType<typeof setTimeout> | null;
  }>({ active: false, id: null, endTimer: null });

  useEffect(() => {
    const dom = gl.domElement;
    const idleMs = 400;
    // One stable object for the effect's lifetime — cleanup must see the
    // in-flight gesture, not a re-read of the ref.
    const gesture = resizeGestureRef.current;
    const endGesture = () => {
      const g = gesture;
      if (g.active && g.id) {
        // Gesture settle → full-quality repaint (see paintScheduler doc).
        gestureActiveRef.current = false;
        paintSchedulerRef.current?.request('full');
        wheelStateRef.current.onLayerResizeEnd?.(g.id);
      }
      g.active = false;
      g.id = null;
      g.endTimer = null;
    };
    const onWheel = (e: WheelEvent) => {
      const s = wheelStateRef.current;
      const id = s.selectedId;
      if (!id || !s.onLayerResizeLive) return;
      const layer = s.layers.find((l) => l.id === id);
      // Locked = not resizable: fall through so the wheel zooms the camera.
      if (!layer || layer.locked) return;
      e.preventDefault();
      // Claimed — starve OrbitControls' own wheel listener (see block doc).
      e.stopImmediatePropagation();
      e.stopPropagation();

      const g = gesture;
      if (!g.active) {
        g.active = true;
        g.id = id;
        gestureActiveRef.current = true;
        s.onLayerResizeStart?.(id);
      }

      // Shift+wheel = rotate. Trackpad-friendly alternative to shift+drag:
      // a two-finger vertical scroll with shift held nudges rotation in ~5°
      // chunks per typical notch. Sign: deltaY > 0 (scroll down) rotates
      // clockwise — matches the existing shift+drag direction convention.
      if (e.shiftKey) {
        const degPerNotch = 5;
        const delta = (e.deltaY / 100) * degPerNotch;
        const newRotation = layer.rotation + delta;
        s.onLayerResizeLive(id, { rotation: newRotation });
        if (g.endTimer != null) clearTimeout(g.endTimer);
        g.endTimer = setTimeout(endGesture, idleMs);
        return;
      }

      // Plain wheel = uniform resize. Roughly ±15% per notch; capped so a
      // fast trackpad flick can't double-or-halve the layer in one tick.
      const raw = -e.deltaY * 0.0015;
      const factor = Math.max(0.6, Math.min(1.6, 1 + raw));
      // Bounds: lower at 0.5 cm (must stay visible/hit-testable); upper at
      // ~1.8× the local circumference, which is well past the "wider than
      // arm at this height" warning the Inspector shows but still bounded.
      const yCenter = layer.y + layer.heightCm / 2;
      const localCirc = widthAtY(s.arm, yCenter);
      const maxDim = Math.max(localCirc * 1.8, 30);
      const minDim = 0.5;
      const newW = Math.min(maxDim, Math.max(minDim, layer.widthCm * factor));
      const newH = Math.min(maxDim, Math.max(minDim, layer.heightCm * factor));
      s.onLayerResizeLive(id, { widthCm: newW, heightCm: newH });
      if (g.endTimer != null) clearTimeout(g.endTimer);
      g.endTimer = setTimeout(endGesture, idleMs);
    };
    dom.addEventListener('wheel', onWheel, { passive: false, capture: true });
    return () => {
      dom.removeEventListener('wheel', onWheel, { capture: true } as AddEventListenerOptions);
      const g = gesture;
      if (g.endTimer != null) clearTimeout(g.endTimer);
      if (g.active && g.id) wheelStateRef.current.onLayerResizeEnd?.(g.id);
      if (g.active) gestureActiveRef.current = false;
      g.active = false;
      g.id = null;
      g.endTimer = null;
    };
  }, [gl]);

  // ------------------------------------------------------------------------
  // Touch transform gestures + corner grips. Two shared hooks:
  //
  //   - useCornerResize: the drawn corner pips are REAL resize grips — a
  //     pointerdown within the grip radius starts a uniform scale about the
  //     piece's center instead of orbiting the camera.
  //   - useLayerPinch: two-finger pinch+twist claims the gesture ONLY when
  //     the first finger lands on the selected piece (ownsPinchPoint below);
  //     any other two-finger touch stays camera zoom (enableZoom is
  //     always-true again).
  //
  // Both read live state through wheelStateRef so re-renders mid-gesture
  // don't restart the gesture.
  // ------------------------------------------------------------------------
  const requestFullRepaint = useCallback(() => {
    paintSchedulerRef.current?.request('full');
  }, []);

  const getSelectedLayer = useCallback(() => {
    const s = wheelStateRef.current;
    return s.selectedId ? s.layers.find((l) => l.id === s.selectedId) : undefined;
  }, []);

  // Shared min/max clamp for pinch + corner-grip resizes — mirrors the wheel
  // path's bounds exactly (lower 0.5 cm, upper ~1.8× local circumference).
  const clampArmDims = useCallback((w: number, h: number) => {
    const s = wheelStateRef.current;
    const layer = s.selectedId ? s.layers.find((l) => l.id === s.selectedId) : undefined;
    const yCenter = layer ? layer.y + layer.heightCm / 2 : 0;
    const localCirc = widthAtY(s.arm, yCenter);
    const maxDim = Math.max(localCirc * 1.8, 30);
    const minDim = 0.5;
    return {
      widthCm: Math.min(maxDim, Math.max(minDim, w)),
      heightCm: Math.min(maxDim, Math.max(minDim, h)),
    };
  }, []);

  // Cancel the r3f-initiated single-finger move/rotate drag (the second
  // finger of a pinch promotes it into the two-finger gesture).
  const cancelR3fDrag = useCallback(() => {
    const d = dragRef.current;
    if (!d) return;
    window.removeEventListener('pointermove', d.onMove);
    window.removeEventListener('pointerup', d.onUp);
    window.removeEventListener('pointercancel', d.onUp);
    dragRef.current = null;
  }, []);

  // Pinch OWNERSHIP test: does this screen point land on the selected piece?
  // Same rotated-rect math as hitTestLayer, but only against the selected
  // layer and with fat-finger slack (max of 3 cm or 40% of the piece's
  // dimension per axis) — two fingers landing on-or-near the piece read as
  // "resize this", anything farther is a camera zoom.
  const ownsPinchPoint = useCallback(
    (clientX: number, clientY: number): boolean => {
      const s = wheelStateRef.current;
      const id = s.selectedId;
      if (!id) return false;
      const layer = s.layers.find((l) => l.id === id);
      if (!layer || layer.hidden || layer.locked) return false;
      const uv = raycastUV(clientX, clientY);
      if (!uv) return false;
      const uTex = 0.5 - uv.u;
      const vTex = 1 - uv.v;
      const yCenter = layer.y + layer.heightCm / 2;
      const circ = widthAtY(s.arm, yCenter);
      const vCenter = yCenter / s.bounds.heightCm;
      const slackWcm = Math.max(3, layer.widthCm * 0.4);
      const slackHcm = Math.max(3, layer.heightCm * 0.4);
      const halfW = (((layer.widthCm + 2 * slackWcm) / circ) * TEX_W) / 2;
      const halfH = (((layer.heightCm + 2 * slackHcm) / s.bounds.heightCm) * TEX_H) / 2;
      const rot = (-layer.rotation * Math.PI) / 180;
      const cosR = Math.cos(rot);
      const sinR = Math.sin(rot);
      const repeats = Math.max(1, Math.floor(layer.repeats ?? 1));
      for (let k = 0; k < repeats; k++) {
        const copyAngle = normAngle(layer.angleDeg + (k * 360) / repeats);
        const uCenter = (copyAngle + 180) / 360;
        const dx = wrapDU(uTex, uCenter) * TEX_W;
        const dy = (vTex - vCenter) * TEX_H;
        const lx = dx * cosR - dy * sinR;
        const ly = dx * sinR + dy * cosR;
        if (Math.abs(lx) <= halfW && Math.abs(ly) <= halfH) return true;
      }
      return false;
    },
    [raycastUV],
  );

  // Painted-surface point (angleDeg°, yCm) → world → CSS-pixel screen space.
  // Mirrors the texture mapping (a layer at angleDeg d renders at world
  // azimuth -d — see the tex.repeat writeup above) plus the elbow bend and
  // the cylinder group's fixed tilt. rScale > 1 samples just off the surface;
  // the delta to the surface point gives the outward normal for back-face
  // culling of grips.
  const projVecRef = useRef(new THREE.Vector3());
  const projectArmPoint = useCallback(
    (
      angleDeg: number,
      yCm: number,
      rScale = 1,
    ): { x: number; y: number; world: THREE.Vector3 } | null => {
      const s = wheelStateRef.current;
      const yClamped = Math.max(0, Math.min(s.bounds.heightCm, yCm));
      const maxRadiusCm = s.bounds.widthCm / (2 * Math.PI);
      const r = (smoothRadiusCm(s.arm, yClamped) / maxRadiusCm) * WORLD_MAX_R * rScale;
      const phi = (-angleDeg * Math.PI) / 180;
      const yWorld = (0.5 - yClamped / s.bounds.heightCm) * HEIGHT;
      const [bx, by, bz] = applyBendRef.current(
        r * Math.sin(phi),
        yWorld,
        r * Math.cos(phi),
      );
      // The cylinder group carries rotation={[-0.12, 0, 0]} — apply the same
      // tilt to reach world space (Rx(θ): y' = y·cosθ − z·sinθ; z' = y·sinθ + z·cosθ).
      const ct = Math.cos(-0.12);
      const st = Math.sin(-0.12);
      const world = new THREE.Vector3(bx, by * ct - bz * st, by * st + bz * ct);
      const v = projVecRef.current.copy(world).project(camera);
      if (v.z > 1) return null; // behind the camera
      const rect = gl.domElement.getBoundingClientRect();
      return {
        x: rect.left + ((v.x + 1) / 2) * rect.width,
        y: rect.top + ((1 - v.y) / 2) * rect.height,
        world,
      };
    },
    [camera, gl],
  );

  // Screen-space corner pips (+ their copy centers, the scale pivots) of the
  // selected layer — the click targets useCornerResize claims. Corners whose
  // outward surface normal faces away from the camera are culled so a grip
  // you can't see never swallows an orbit drag.
  const selectionGrips = useCallback((): CornerGrip[] => {
    const s = wheelStateRef.current;
    const id = s.selectedId;
    if (!id || !s.editable) return [];
    const layer = s.layers.find((l) => l.id === id);
    if (!layer || layer.hidden || layer.locked) return [];
    const yCenter = layer.y + layer.heightCm / 2;
    const circ = widthAtY(s.arm, yCenter);
    const halfWpx = ((layer.widthCm / circ) * TEX_W) / 2;
    const halfHpx = ((layer.heightCm / s.bounds.heightCm) * TEX_H) / 2;
    const rot = (layer.rotation * Math.PI) / 180;
    const cosR = Math.cos(rot);
    const sinR = Math.sin(rot);
    const facing = (p: { world: THREE.Vector3 }, angleDeg: number, yCm: number): boolean => {
      const out = projectArmPoint(angleDeg, yCm, 1.25);
      if (!out) return false;
      const n = out.world.sub(p.world); // outward normal (approx)
      return n.dot(camera.position.clone().sub(p.world)) > 0;
    };
    const repeats = Math.max(1, Math.floor(layer.repeats ?? 1));
    const grips: CornerGrip[] = [];
    for (let k = 0; k < repeats; k++) {
      const copyAngle = normAngle(layer.angleDeg + (k * 360) / repeats);
      const center = projectArmPoint(copyAngle, yCenter);
      if (!center) continue;
      for (const [sx, sy] of [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ] as const) {
        const dx = sx * halfWpx;
        const dy = sy * halfHpx;
        // Same rotation the painter applies (ctx.rotate(layer.rotation)),
        // in canvas-px space so U/V anisotropy doesn't skew the corners.
        const rx = dx * cosR - dy * sinR;
        const ry = dx * sinR + dy * cosR;
        const cornerAngle = normAngle(copyAngle + (rx / TEX_W) * 360);
        const cornerYCm = yCenter + (ry / TEX_H) * s.bounds.heightCm;
        const corner = projectArmPoint(cornerAngle, cornerYCm);
        if (!corner) continue;
        if (!facing(corner, cornerAngle, cornerYCm)) continue;
        grips.push({ x: corner.x, y: corner.y, centerX: center.x, centerY: center.y });
      }
    }
    return grips;
  }, [camera, projectArmPoint]);

  const transformEnabled = !!selectedId && editable && onLayerResizeLive != null;
  const { cancel: cancelCornerDrag } = useCornerResize({
    dom: gl.domElement,
    enabled: transformEnabled,
    activeRef: cornerActiveRef,
    getGrips: selectionGrips,
    getSelected: getSelectedLayer,
    clampDims: clampArmDims,
    setOrbitEnabled,
    gestureActiveRef,
    requestFullRepaint,
    onResizeStart: onLayerResizeStart,
    onResizeLive: onLayerResizeLive,
    onResizeEnd: onLayerResizeEnd,
  });

  useLayerPinch({
    dom: gl.domElement,
    enabled: transformEnabled,
    selectedId: selectedId ?? null,
    orbitRef,
    setOrbitEnabled,
    ownsPoint: ownsPinchPoint,
    getSelected: getSelectedLayer,
    clampDims: clampArmDims,
    // -1: the cylinder texture is X-mirrored (tex.repeat.x = -1) — see the
    // twistSign doc in useLayerPinch and e2e/studio-twist.spec.ts.
    twistSign: -1,
    gestureActiveRef,
    requestFullRepaint,
    cancelInProgressDrag: () => {
      cancelR3fDrag();
      cancelCornerDrag();
    },
    onResizeStart: onLayerResizeStart,
    onResizeLive: onLayerResizeLive,
    onResizeEnd: onLayerResizeEnd,
  });

  // e2e hooks (companion to __arm3DDebug): live camera position + the
  // selected layer's screen-space grips, so specs can aim synthetic pointers
  // at real corner pips and assert the camera didn't orbit.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const w = window as unknown as {
      __arm3DTest?: { cameraPos: () => number[]; grips: () => CornerGrip[] };
    };
    w.__arm3DTest = {
      cameraPos: () => [camera.position.x, camera.position.y, camera.position.z],
      grips: () => selectionGrips(),
    };
    return () => {
      delete w.__arm3DTest;
    };
  }, [camera, selectionGrips]);

  // Placement-pulse geometry: the just-placed layer's center projected onto
  // the (bent) arm surface, in this group's LOCAL frame, plus a ring radius
  // slightly larger than the piece's half-diagonal. Recomputed only when the
  // pulse target changes — a 300ms one-shot doesn't chase elbow edits.
  const placedLayer = justPlacedLayerId
    ? layers.find((l) => l.id === justPlacedLayerId)
    : undefined;
  const placedPulse = useMemo(() => {
    if (!placedLayer) return null;
    const yCenter = placedLayer.y + placedLayer.heightCm / 2;
    const r = worldRadiusAt(yCenter) * 1.04; // just off the skin
    const phi = (-placedLayer.angleDeg * Math.PI) / 180;
    const yWorld = (0.5 - yCenter / bounds.heightCm) * HEIGHT;
    const [bx, by, bz] = applyBendRef.current(
      r * Math.sin(phi),
      yWorld,
      r * Math.cos(phi),
    );
    const worldPerCm = HEIGHT / bounds.heightCm;
    const radius =
      (Math.hypot(placedLayer.widthCm, placedLayer.heightCm) / 2 + 1) * worldPerCm;
    return { pos: [bx, by, bz] as [number, number, number], radius };
    // worldRadiusAt/applyBendRef are stable per arm+elbow; the pulse pins its
    // geometry at fire time on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placedLayer, bounds]);
  // The pulse target can vanish mid-flight (undo, draft switch adopting fewer
  // layers) — report done so the caller's flag can't wedge.
  const pulseDoneRef = useRef(onPlacedPulseDone);
  pulseDoneRef.current = onPlacedPulseDone;
  useEffect(() => {
    if (justPlacedLayerId && !placedLayer) pulseDoneRef.current?.();
  }, [justPlacedLayerId, placedLayer]);

  return (
    <group rotation={[-0.12, 0, 0]}>
      <mesh
        ref={meshRef}
        geometry={geometry}
        material={material}
        castShadow
        receiveShadow
        onPointerDown={interactive ? onPointerDown : undefined}
      />

      {/* Shoulder cap — a flattened ellipsoid seated INTO the cylinder's top
          so it reads as a deltoid rounding the arm off, not a ball sitting on
          it (owner report: "giant lollipop"). Equator ≈ the shoulder radius
          (1.03×, well under the 1.08× bulge budget) and the center sits just
          below the rim, leaving only a low dome above the wall. */}
      <mesh
        position={[0, 0.5 * HEIGHT - shoulderRadiusWorld * 0.09, 0]}
        scale={[1.03, 0.6, 1.03]}
      >
        <sphereGeometry args={[shoulderRadiusWorld, 32, 24]} />
        <primitive object={skinMat} attach="material" />
      </mesh>

      <Hand
        wristPos={wristPos}
        elbowRad={elbowRad}
        wristFlexRad={(wristFlexDeg * Math.PI) / 180}
        forearmRotRad={(forearmRotDeg * Math.PI) / 180}
        radius={wristRadiusWorld}
        side={arm.side}
        mat={skinMat}
      />

      {showLandmarks &&
        landmarkPoses.map((p) => <LandmarkRing key={p.key} pose={p} />)}
      {showLandmarks &&
        showCallouts &&
        landmarkPoses.map((p) => (
          <LandmarkCallout key={`callout-${p.key}`} pose={p} />
        ))}

      {/* One-shot placement pulse (stage 3): a billboarded ring at the just-
          placed layer's surface center — overlay mesh only, never a texture
          repaint. Keyed by layer id so a rapid second placement restarts it. */}
      {placedPulse && (
        <PlacedPulse
          key={justPlacedLayerId!}
          position={placedPulse.pos}
          radius={placedPulse.radius}
          onDone={onPlacedPulseDone}
        />
      )}

      <mesh position={[0, -0.6, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <circleGeometry args={[0.7, 64]} />
        <meshBasicMaterial color="#1a1a18" transparent opacity={0.45} />
      </mesh>
    </group>
  );
}

// ===========================================================================
// PlacedPulse — the stage-3 placement emphasis: a camera-facing ring at the
// just-placed layer's surface point. Opacity 0→1 with one 1.0→1.06→1.0 scale
// pulse over ~300ms, then the completion callback fires and the caller clears
// the id (which unmounts this). Overlay mesh only — no texture repaint.
// ===========================================================================

// Inverse of the arm group's fixed tilt (rotation={[-0.12, 0, 0]}), so the
// billboard's LOCAL quaternion can cancel it: local = tiltInv · cameraQuat.
const GROUP_TILT_INV = new THREE.Quaternion()
  .setFromEuler(new THREE.Euler(-0.12, 0, 0))
  .invert();

function PlacedPulse({
  position,
  radius,
  onDone,
}: {
  position: [number, number, number];
  radius: number;
  onDone?: () => void;
}) {
  const meshRef = useRef<THREE.Mesh>(null);
  const matRef = useRef<THREE.MeshBasicMaterial>(null);
  const { camera } = useThree();
  const startRef = useRef<number | null>(null);
  const finishedRef = useRef(false);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useFrame(() => {
    const m = meshRef.current;
    const mat = matRef.current;
    if (!m || !mat || finishedRef.current) return;
    if (startRef.current == null) startRef.current = performance.now();
    const t = (performance.now() - startRef.current) / 300;
    if (t >= 1) {
      finishedRef.current = true;
      doneRef.current?.();
      return;
    }
    mat.opacity = Math.min(1, t * 2); // 0→1 across the first half
    m.scale.setScalar(1 + 0.06 * Math.sin(Math.PI * t)); // 1→1.06→1
    m.quaternion.copy(GROUP_TILT_INV).multiply(camera.quaternion);
  });

  return (
    <mesh ref={meshRef} position={position} renderOrder={10}>
      <ringGeometry args={[radius * 0.86, radius, 48]} />
      <meshBasicMaterial
        ref={matRef}
        color="#e7563a"
        transparent
        opacity={0}
        depthTest={false}
        side={THREE.DoubleSide}
      />
    </mesh>
  );
}

// ===========================================================================
// Landmark rings + labels — small, low-noise affordances that make placement
// + scale legible at a glance. Rings hug the cylinder at each landmark y;
// labels float beside them with the landmark name + cm circumference. Both
// follow the bend (position transformed, ring tilt set by local tangent).
// ===========================================================================

type LandmarkPose = {
  key: 'shoulder' | 'bicep' | 'elbow' | 'forearm' | 'wrist';
  widthCm: number;
  yCm: number;
  yWorld: number;
  rWorld: number;
  py: number;
  pz: number;
  angle: number;
};

function LandmarkRing({ pose }: { pose: LandmarkPose }) {
  // Slight outset so the ring sits on the skin, not inside the texture.
  const outset = 1.006;
  const tubeR = pose.key === 'elbow' ? 0.0011 : 0.0008;
  const isElbow = pose.key === 'elbow';
  return (
    <mesh
      position={[0, pose.py, pose.pz]}
      rotation={[Math.PI / 2 + pose.angle, 0, 0]}
    >
      <torusGeometry args={[pose.rWorld * outset, tubeR, 8, 80]} />
      <meshBasicMaterial
        color={isElbow ? '#e7563a' : '#f0e3cf'}
        transparent
        opacity={isElbow ? 0.7 : 0.45}
      />
    </mesh>
  );
}

// Lateral offset (world units) where landmark labels live. Chosen to clear
// the WORLD_MAX_R envelope by a comfortable margin so the label column
// never overlaps the tattoo surface, regardless of the painted layers.
const LABEL_X = -(WORLD_MAX_R * 1.7);

function LandmarkCallout({ pose }: { pose: LandmarkPose }) {
  // A thin cylinder serves as the leader line — runs from the outer edge
  // of the ring out to the start of the label. Both share Y/Z, so the
  // leader is a horizontal segment in the rotated arm frame; it tilts with
  // the bend automatically because pose.pz already follows the spine.
  const isElbow = pose.key === 'elbow';
  const startX = -pose.rWorld * 1.02;
  const endX = LABEL_X + 0.012;
  const leaderLen = Math.max(0, startX - endX);
  const leaderMid = (startX + endX) / 2;

  return (
    <>
      {leaderLen > 0.001 && (
        <mesh position={[leaderMid, pose.py, pose.pz]} rotation={[0, 0, Math.PI / 2]}>
          <cylinderGeometry args={[0.0006, 0.0006, leaderLen, 6]} />
          <meshBasicMaterial
            color={isElbow ? '#e7563a' : '#c9b9a3'}
            transparent
            opacity={isElbow ? 0.75 : 0.55}
          />
        </mesh>
      )}
      <Html
        position={[LABEL_X, pose.py, pose.pz]}
        style={{
          pointerEvents: 'none',
          // Right-anchor the label so it grows to the LEFT of the leader
          // endpoint, keeping the cylinder side clear at all arm sizes.
          transform: 'translate(-100%, -50%)',
        }}
      >
        <div className="select-none whitespace-nowrap rounded border border-[var(--border)] bg-[var(--bg-2)]/85 px-1.5 py-0.5 text-[9px] numeric text-[var(--text-1)] shadow-sm backdrop-blur-sm">
          <span
            className={
              'mr-1 uppercase tracking-wide ' +
              (isElbow ? 'text-[var(--accent)]' : 'text-[var(--text-3)]')
            }
          >
            {pose.key}
          </span>
          <span>{pose.widthCm.toFixed(1)}cm</span>
        </div>
      </Html>
    </>
  );
}

// ===========================================================================
// Hand — compact relaxed pose (artist-mannequin, stylized, NOT anatomical):
// a narrow flattened palm, four short fingers held together with a shared
// gentle curl, thumb tucked in along the palm edge. The previous build
// fanned five long tube fingers off a bulbous palm, which at arm scale read
// as an inflated glove (owner report). Sized relative to the wrist radius so
// it scales with the arm.
//
// Orientation: the hand attaches at the BOTTOM of the cylinder and extends
// DOWNWARD — fingertips point toward -Y. The group's X rotation is NEGATED
// because applyBend(...) uses Rx(-α) — a positive elbow angle bends the
// forearm toward +Z. Without the negation, the hand would visibly swing the
// opposite way from the forearm.
//
// Forearm pronation is a rotation around the hand's local Y (long) axis;
// applying it as the inner Euler component (XYZ order: Rz=0 first, then Ry,
// then Rx) keeps it a twist around the forearm long-axis regardless of bend.
//
// Side mirroring: the thumb sits on the lateral edge of the palm. For a
// left arm with the palm facing forward (default), the thumb is on +X. The
// right arm mirrors this across the median plane (thumb on -X).
// ===========================================================================

function Hand({
  wristPos,
  elbowRad,
  wristFlexRad,
  forearmRotRad,
  radius,
  side,
  mat,
}: {
  wristPos: [number, number, number];
  elbowRad: number;
  wristFlexRad: number;
  forearmRotRad: number;
  radius: number;
  side: 'left' | 'right';
  mat: THREE.Material;
}) {
  const r = radius;
  const sideSign = side === 'right' ? -1 : 1;

  // Per-finger config (pinky → index), in units of r. No fan/stagger: the
  // 0.34r pitch against the 0.18r capsule radius makes adjacent fingers just
  // touch, so the four read as one relaxed mass instead of splayed tubes.
  const FINGERS = [
    { x: -0.51, len: 1.05 }, // pinky
    { x: -0.17, len: 1.4 }, // ring
    { x: 0.17, len: 1.45 }, // middle
    { x: 0.51, len: 1.25 }, // index
  ];

  return (
    <group position={wristPos}>
      {/*
        Rotation order via single Euler in three.js XYZ convention is
        R = Rx * Ry * Rz applied right-to-left: pronation (Y) is applied
        FIRST to the local coords, then elbow+wrist flex (X). This keeps
        pronation as a twist around the forearm's long axis.

        The X rotation is NEGATED because the cylinder uses Rx(-α) — see
        applyBend(). Both ends of the joint must rotate in the same
        direction or the hand visibly bends backward from the forearm.
      */}
      {/* Natural rest-curl of the wrist: hand hangs ~12° toward the palm
          when at rest, breaking the rigid pylon read. Stacked with the
          elbow + wrist-flex bend so user-controlled flex still composes. */}
      <group rotation={[-(elbowRad + wristFlexRad) - 0.21, sideSign * forearmRotRad, 0]}>
        {/* Wrist bevel — a tapered cone that starts at EXACTLY the cylinder's
            wrist radius and tapers down to the back-of-hand radius. This
            replaces the visible diameter step seam where the lathe used to
            butt against a smaller sphere. The cylinder geometry has its
            radius at y = -0.5*HEIGHT, so we render the top of this cone at
            y=0 in the hand frame (i.e. flush with wristPos). */}
        <mesh position={[0, -r * 0.18, 0]} scale={[1.0, 1.0, 0.82]}>
          <cylinderGeometry args={[r * 0.99, r * 0.92, r * 0.36, 32, 1, false]} />
          <primitive object={mat} attach="material" />
        </mesh>
        {/* Soft transition pad — slightly flattened, sits just below the
            bevel cone so the front/back faces blend smoothly into the palm. */}
        <mesh position={[0, -r * 0.5, 0]} scale={[1.04, 0.95, 0.78]}>
          <sphereGeometry args={[r * 0.9, 24, 18]} />
          <primitive object={mat} attach="material" />
        </mesh>

        {/* Palm — narrow flattened slab, barely wider than the wrist. The
            previous 1.18×1.55 bulb read as a balloon at arm scale. */}
        <mesh position={[0, -r * 1.35, 0]} scale={[1.0, 1.3, 0.55]}>
          <sphereGeometry args={[r * 0.95, 30, 22]} />
          <primitive object={mat} attach="material" />
        </mesh>

        {/* Thenar pad — small bulge where the tucked thumb roots, keeps the
            radial palm edge from reading as a flat plank. */}
        <mesh
          position={[sideSign * r * 0.55, -r * 1.15, r * 0.15]}
          scale={[1.0, 1.1, 0.7]}
        >
          <sphereGeometry args={[r * 0.38, 16, 12]} />
          <primitive object={mat} attach="material" />
        </mesh>

        {/* Finger block — shared root + shared curl so the four fingers move
            as one relaxed mass, tips curling toward the palm side (+Z). */}
        <group position={[0, -r * 2.3, r * 0.02]} rotation={[-0.3, 0, 0]}>
          {FINGERS.map((f, i) => {
            const prox = f.len * 0.58 * r;
            const dist = f.len * 0.42 * r;
            return (
              <group key={`finger-${i}`} position={[f.x * r, 0, 0]}>
                <mesh position={[0, -prox / 2, 0]}>
                  <capsuleGeometry args={[r * 0.18, prox, 4, 12]} />
                  <primitive object={mat} attach="material" />
                </mesh>
                {/* distal segment continues the curl */}
                <group position={[0, -prox, 0]} rotation={[-0.4, 0, 0]}>
                  <mesh position={[0, -dist / 2, 0]}>
                    <capsuleGeometry args={[r * 0.155, dist, 4, 12]} />
                    <primitive object={mat} attach="material" />
                  </mesh>
                </group>
              </group>
            );
          })}
        </group>

        {/* Thumb — tucked in along the palm edge at a shallow angle (no
            hitch-hiker splay): a short 2-segment capsule chain leaning
            toward the fingers. */}
        <group
          position={[sideSign * r * 0.72, -r * 1.2, r * 0.28]}
          rotation={[-0.3, 0, sideSign * -0.45]}
        >
          <mesh position={[0, -r * 0.42, 0]}>
            <capsuleGeometry args={[r * 0.2, r * 0.75, 4, 12]} />
            <primitive object={mat} attach="material" />
          </mesh>
          <group position={[0, -r * 0.8, 0]} rotation={[-0.35, 0, sideSign * -0.2]}>
            <mesh position={[0, -r * 0.28, 0]}>
              <capsuleGeometry args={[r * 0.165, r * 0.5, 4, 12]} />
              <primitive object={mat} attach="material" />
            </mesh>
          </group>
        </group>
      </group>
    </group>
  );
}

// ===========================================================================
// Texture painting — pure function, exported for testing.
// ===========================================================================

export function paintTexture(
  canvas: HTMLCanvasElement,
  arm: Arm,
  layers: Layer[],
  images: Map<string, HTMLImageElement>,
  selectedId: string | null = null,
  // False drops the selection outline's corner pips (read-only surface).
  editable: boolean = true,
  // When provided, layers composite from pre-shadowed cached sprites instead
  // of re-blurring shadowBlur=24 per layer — the mid-gesture fast path (see
  // paintPerf.ts). Omit for the full-quality settled render.
  sprites?: SpriteCache,
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0.0, '#d4c0a8');
  g.addColorStop(0.15, '#eadbc4');
  g.addColorStop(0.85, '#eadbc4');
  g.addColorStop(1.0, '#c9b29a');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  const bounds = trapezoidBounds(arm);
  const rows = landmarks(arm);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(60,40,20,0.08)';
  ctx.setLineDash([6, 14]);
  rows.forEach((r) => {
    const y = (r.yCm / bounds.heightCm) * H;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
    ctx.stroke();
  });
  ctx.setLineDash([]);

  // Outer-arm seam highlight at the back of the cylinder (angleDeg ±180 —
  // see src/lib/arm.ts's OUTER_ARM_DEG).
  const seamW = 60;
  const seamGradient = ctx.createLinearGradient(0, 0, seamW, 0);
  seamGradient.addColorStop(0, 'rgba(255,240,220,0.45)');
  seamGradient.addColorStop(1, 'rgba(255,240,220,0)');
  ctx.fillStyle = seamGradient;
  ctx.fillRect(0, 0, seamW, H);
  const seamGradient2 = ctx.createLinearGradient(W - seamW, 0, W, 0);
  seamGradient2.addColorStop(0, 'rgba(255,240,220,0)');
  seamGradient2.addColorStop(1, 'rgba(255,240,220,0.45)');
  ctx.fillStyle = seamGradient2;
  ctx.fillRect(W - seamW, 0, seamW, H);

  const ordered = [...layers].reverse();
  for (const layer of ordered) {
    if (layer.hidden) continue;
    const img = layer.imageBlobId ? images.get(layer.imageBlobId) : undefined;
    // repeats=N draws N evenly-spaced copies around the arm. Each copy is the
    // layer at angleDeg + k·(360/N). angleDeg ∈ [-180, +180]; texture u ∈ [0,1].
    // uCenter for a copy is (angleDeg + 180)/360. wU is the copy's angular
    // extent as a fraction of one full revolution = widthCm/circ at this y (a
    // 10 cm piece wraps a larger fraction of the wrist than the shoulder —
    // that's correct, anatomically). If a copy straddles u=0 or u=1 we draw
    // the ghost-shifted versions so the seam looks continuous.
    const repeats = Math.max(1, Math.floor(layer.repeats ?? 1));
    for (let k = 0; k < repeats; k++) {
      const copy: Layer =
        k === 0
          ? layer
          : {
              ...layer,
              angleDeg: (() => {
                let a = layer.angleDeg + (k * 360) / repeats;
                while (a > 180) a -= 360;
                while (a <= -180) a += 360;
                return a;
              })(),
            };
      drawLayerOnTexture(ctx, copy, arm, bounds, W, H, 0, img, sprites);
      const yCmK = copy.y + copy.heightCm / 2;
      const circK = widthAtY(arm, yCmK);
      const uCenterK = (copy.angleDeg + 180) / 360;
      // Use the ROTATED bounding-box width when deciding whether to paint a
      // seam-wrap ghost. drawLayerOnTexture rotates the image via ctx.rotate,
      // so a tall narrow layer at a steep rotation paints a u-extent of
      // (|w·cos| + |h·sin|) — much wider than widthCm. Using the un-rotated
      // wU here would miss copies that visually cross the seam, leaving the
      // back of the cylinder cut by a hard edge.
      const rotRad = (copy.rotation * Math.PI) / 180;
      const rotatedExtentCm =
        Math.abs(copy.widthCm * Math.cos(rotRad)) +
        Math.abs(copy.heightCm * Math.sin(rotRad));
      const wUK = rotatedExtentCm / circK;
      if (uCenterK - wUK / 2 < 0) drawLayerOnTexture(ctx, copy, arm, bounds, W, H, +W, img, sprites);
      if (uCenterK + wUK / 2 > 1) drawLayerOnTexture(ctx, copy, arm, bounds, W, H, -W, img, sprites);
    }
  }

  // Selection outline — painted last so it sits ON TOP of every layer
  // (including any siblings stacked above the selected one). One outline per
  // repeated copy, with the ghost-shift treatment per copy so each wraps
  // cleanly across the seam.
  if (selectedId) {
    const sel = layers.find((l) => l.id === selectedId);
    if (sel && !sel.hidden) {
      // Pips are an honest resize affordance now (real grips) — suppress them
      // on read-only surfaces AND on locked layers, which can't be resized.
      const withPips = editable && !sel.locked;
      const repeats = Math.max(1, Math.floor(sel.repeats ?? 1));
      for (let k = 0; k < repeats; k++) {
        const copy: Layer =
          k === 0
            ? sel
            : {
                ...sel,
                angleDeg: (() => {
                  let a = sel.angleDeg + (k * 360) / repeats;
                  while (a > 180) a -= 360;
                  while (a <= -180) a += 360;
                  return a;
                })(),
              };
        drawSelectionOutline(ctx, copy, arm, bounds, W, H, 0, withPips);
        const yCm = copy.y + copy.heightCm / 2;
        const circ = widthAtY(arm, yCm);
        const uCenter = (copy.angleDeg + 180) / 360;
        const rotRad = (copy.rotation * Math.PI) / 180;
        const rotatedExtentCm =
          Math.abs(copy.widthCm * Math.cos(rotRad)) +
          Math.abs(copy.heightCm * Math.sin(rotRad));
        const wU = rotatedExtentCm / circ;
        if (uCenter - wU / 2 < 0) drawSelectionOutline(ctx, copy, arm, bounds, W, H, +W, withPips);
        if (uCenter + wU / 2 > 1) drawSelectionOutline(ctx, copy, arm, bounds, W, H, -W, withPips);
      }
    }
  }
}

function drawSelectionOutline(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  arm: Arm,
  bounds: ReturnType<typeof trapezoidBounds>,
  W: number,
  H: number,
  uShiftPx: number,
  // Corner pips advertise "you can resize this" — suppressed on read-only.
  withPips: boolean = true,
) {
  const yCm = layer.y + layer.heightCm / 2;
  const circ = widthAtY(arm, yCm);
  const u = (layer.angleDeg + 180) / 360;
  const v = yCm / bounds.heightCm;
  const wU = layer.widthCm / circ;
  const hV = layer.heightCm / bounds.heightCm;
  const cx = u * W + uShiftPx;
  const cy = v * H;
  const w = wU * W;
  const h = hV * H;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((layer.rotation * Math.PI) / 180);
  // Marching-ant style dashed rect + a thicker translucent outer halo so the
  // selection reads against any tattoo / skin color underneath.
  ctx.lineWidth = 6;
  ctx.strokeStyle = 'rgba(231,86,58,0.85)';
  ctx.setLineDash([22, 14]);
  ctx.strokeRect(-w / 2, -h / 2, w, h);
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(255,255,255,0.95)';
  ctx.setLineDash([]);
  ctx.strokeRect(-w / 2, -h / 2, w, h);
  // Corner pips — visual affordance that this is a manipulable object.
  if (withPips) {
    const handle = Math.max(14, Math.min(w, h) * 0.06);
    ctx.fillStyle = 'rgba(231,86,58,0.95)';
    const corners: Array<[number, number]> = [
      [-w / 2, -h / 2],
      [+w / 2, -h / 2],
      [+w / 2, +h / 2],
      [-w / 2, +h / 2],
    ];
    for (const [px, py] of corners) {
      ctx.fillRect(px - handle / 2, py - handle / 2, handle, handle);
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 2;
      ctx.strokeRect(px - handle / 2, py - handle / 2, handle, handle);
    }
  }
  ctx.restore();
}

function drawLayerOnTexture(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  arm: Arm,
  bounds: ReturnType<typeof trapezoidBounds>,
  W: number,
  H: number,
  uShiftPx: number,
  img?: HTMLImageElement,
  sprites?: SpriteCache,
) {
  const yCm = layer.y + layer.heightCm / 2;
  const circ = widthAtY(arm, yCm);
  const u = (layer.angleDeg + 180) / 360;
  const v = yCm / bounds.heightCm;
  const wU = layer.widthCm / circ;
  const hV = layer.heightCm / bounds.heightCm;

  const cx = u * W + uShiftPx;
  const cy = v * H;
  const w = wU * W;
  const h = hV * H;

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((layer.rotation * Math.PI) / 180);

  // Mid-gesture fast path: composite the pre-shadowed sprite (paintPerf.ts)
  // instead of re-blurring the shadow per frame. Alpha is applied at
  // composite time (multiplies the sprite's baked shadow exactly the way the
  // slow path's globalAlpha multiplies its live-drawn shadow). Falls through
  // to the full-quality painter if a sprite can't be baked.
  if (sprites) {
    const sprite = layerSprite(sprites, layer, img, w, h);
    if (sprite) {
      ctx.globalAlpha = layer.opacity * (layer.fillMode === 'greywash' ? 0.6 : 1);
      // Same double-mirror cancellation as the slow path below: the cylinder
      // texture is X-mirrored (tex.repeat.x = -1), so the sprite (content +
      // label baked unmirrored) is flipped about its own centre here and the
      // texture mirror flips it back to read correctly.
      ctx.scale(-1, 1);
      const dw = sprite.canvas.width * (w / sprite.contentW);
      const dh = sprite.canvas.height * (h / sprite.contentH);
      ctx.drawImage(sprite.canvas, -dw / 2, -dh / 2, dw, dh);
      ctx.restore();
      return;
    }
  }

  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 6;
  ctx.globalAlpha = layer.opacity * (layer.fillMode === 'greywash' ? 0.6 : 1);

  if (img && img.naturalWidth > 0) {
    // The cylinder texture is X-mirrored (tex.repeat.x = -1) so the angle
    // mapping puts 0° at the camera-facing front. That mirror also flips image
    // CONTENT, so text / asymmetric art reads BACKWARDS on the arm. Pre-flip the
    // image horizontally here so the two mirrors cancel and it reads correctly.
    // Position + rotation are unaffected — they come from cx/cy + the rotate
    // above; this scale only mirrors the image about its own centre. (Back3D is
    // NOT mirrored, so it draws drawLayerImage directly without this flip.)
    ctx.save();
    ctx.scale(-1, 1);
    drawLayerImage(ctx, img, layer.imageCrop, -w / 2, -h / 2, w, h);
    ctx.restore();
  } else {
    roundRect(ctx, -w / 2, -h / 2, w, h, Math.min(w, h) * 0.08);
    ctx.fillStyle = layer.swatch;
    ctx.fill();
  }

  ctx.shadowBlur = 0;
  ctx.globalAlpha = 1;

  if (!img && w > 80 && h > 28) {
    ctx.fillStyle = 'rgba(255,255,255,0.88)';
    ctx.font = '600 28px "JetBrains Mono", ui-monospace, monospace';
    ctx.textBaseline = 'top';
    // Same double-mirror cancellation as the image draw above: the cylinder
    // texture is X-mirrored (tex.repeat.x = -1), so a raw fillText reads
    // BACKWARDS on the arm — exactly the illegible blockout labels the sleeve
    // walkthrough caught. Drawing under scale(-1, 1) makes the two mirrors
    // cancel: content reads normally from the camera, and because the flip is
    // about the rect's own centre the anchor lands at the same visual corner
    // (14px in from the edge the viewer sees as left).
    ctx.save();
    ctx.scale(-1, 1);
    ctx.fillText(layer.name, -w / 2 + 14, -h / 2 + 12);
    ctx.restore();
  }
  ctx.restore();
}

// Draw a layer's source image into a destination rect, honoring an optional
// normalized crop. Shared by the arm + back painters so cropping behaves the
// same on every surface. The kept source region is stretched to fill the dest
// rect (same as an uncropped image), so the layer's on-skin size is unchanged.
export function drawLayerImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  crop: ImageCrop | undefined,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
) {
  if (crop) {
    const sx = crop.x * img.naturalWidth;
    const sy = crop.y * img.naturalHeight;
    const sw = Math.max(1, crop.w * img.naturalWidth);
    const sh = Math.max(1, crop.h * img.naturalHeight);
    ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);
  } else {
    ctx.drawImage(img, dx, dy, dw, dh);
  }
}

// Pre-shadowed sprite for one layer, from/into the given cache. The bake is
// UNMIRRORED and rotation-free — mirroring (arm only) and rotation are applied
// by the composite transform, so one sprite serves every copy/ghost of a
// repeated layer and both surfaces (Back3D imports this via ../Arm3D). Keyed
// by content identity (blob id + crop, or swatch + label for placeholders)
// plus quantized pixel size; opacity/greywash are composite-time alpha and
// deliberately NOT part of the key. Exported for Back3D's fast path.
export function layerSprite(
  sprites: SpriteCache,
  layer: Layer,
  img: HTMLImageElement | undefined,
  wPx: number,
  hPx: number,
): Sprite | null {
  const qw = quantizeSpriteDim(wPx);
  const qh = quantizeSpriteDim(hPx);
  const hasImg = !!img && img.naturalWidth > 0;
  // Label visibility follows the slow path's ACTUAL-size threshold, not the
  // quantized bake size, so the fast path never shows a label the settled
  // render would drop (or vice versa).
  const label = !hasImg && wPx > 80 && hPx > 28;
  const crop = layer.imageCrop;
  const key = hasImg
    ? `i:${layer.imageBlobId}:${crop ? [crop.x, crop.y, crop.w, crop.h].join(',') : ''}|${qw}x${qh}`
    : `p:${layer.swatch}:${label ? layer.name : ''}|${qw}x${qh}`;
  return sprites.getOrBake(key, qw, qh, (ctx, x, y, w, h) => {
    // ctx arrives with the standard layer shadow pre-set (paintPerf.ts).
    if (hasImg) {
      drawLayerImage(ctx, img!, crop, x, y, w, h);
      return;
    }
    roundRect(ctx, x, y, w, h, Math.min(w, h) * 0.08);
    ctx.fillStyle = layer.swatch;
    ctx.fill();
    if (label) {
      // The label never casts a shadow (matches the slow path, which resets
      // shadowBlur before drawing it).
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = 'rgba(255,255,255,0.88)';
      ctx.font = '600 28px "JetBrains Mono", ui-monospace, monospace';
      ctx.textBaseline = 'top';
      ctx.fillText(layer.name, x + 14, y + 12);
    }
  });
}

// Exported so Back3D's paintBackTexture can reuse the rounded-rect placeholder
// painter (the arm/back share the swatch fallback look) without copy-pasting.
export function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}
