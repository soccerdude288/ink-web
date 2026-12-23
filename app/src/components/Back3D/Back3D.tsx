import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useThree, type ThreeEvent } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import * as THREE from 'three';
import {
  CaptureBridge,
  createPaintScheduler,
  drawLayerImage,
  layerSprite,
  roundRect,
  SpriteCache,
  useLayerImages,
} from '../Arm3D';
import type { CameraPose, CaptureApi, CapturePose, PaintScheduler } from '../Arm3D';
import { useCornerResize, type CornerGrip } from '../../hooks/useCornerResize';
import { useLayerPinch } from '../../hooks/useLayerPinch';
import { Studio3DControls } from '../Studio3DControls';
import type { Layer } from '../../lib/types';

// ===========================================================================
// Back3D — a presentational 3D BACK / TORSO preview, parallel to Arm3D's
// ArmCylinder but deliberately MUCH simpler. The arm is a lathe with bend /
// hand / landmark machinery; the back is a single gently-curved panel.
//
// HONEST CAVEAT (v1): the back panel is an UNCALIBRATED approximation. The
// dimensions below are sensible real-cm constants for an adult upper back, but
// there is no per-user measurement input yet (calibration is future work —
// the arm has armStore; the back uses constants).
//
// COORDINATE REUSE: a back Layer reuses the SAME numeric fields as an arm
// layer to keep the Layer type monomorphic + serialization unchanged:
//   layer.angleDeg → xNorm : horizontal position in [-100, +100], percent
//                            from the spine centerline (− = left, + = right).
//   layer.y        → cm DOWN from the C7 / neck reference (top of panel).
// The panel is flat-ish (no wrap), so xNorm maps LINEARLY to canvas-x — unlike
// the arm where angleDeg maps to a cylinder wrap. See paintBackTexture.
// ===========================================================================

// Texture canvas resolution — matches Arm3D's so the placeholder text / shadow
// sizes read the same across surfaces.
const TEX_W = 1024;
const TEX_H = 2048;

// Approximate adult upper-back / torso panel dimensions, in cm. Uncalibrated
// constants for v1 (see caveat above).
export type BackDims = {
  widthCm: number; // shoulder-to-shoulder span the panel covers
  heightCm: number; // C7 down to roughly mid/lower back the panel covers
};
export const DEFAULT_BACK_DIMS: BackDims = {
  widthCm: 46, // ~shoulder span
  heightCm: 50, // upper-to-mid back
};

// World-space size of the panel. The panel is taller than wide for an upper
// back; we scale so it sits comfortably in the same camera framing as the arm.
const WORLD_W = 0.78;
const WORLD_H = (WORLD_W * DEFAULT_BACK_DIMS.heightCm) / DEFAULT_BACK_DIMS.widthCm;
// Curvature: the back is not flat — model it as a shallow section of a large
// cylinder. DEPTH is how far the side edges bow toward the camera (−Z) vs the
// centerline. A small depth keeps it a gentle curve, not a tube.
const CURVE_DEPTH = 0.16;

// ===========================================================================
// Back texture painter — small + self-contained. Reuses roundRect (exported
// from Arm3D) for the swatch placeholder; the layer-placement math is
// back-specific (linear xNorm→canvas-x) so it does NOT reuse the arm's
// angle-wrap drawLayerOnTexture.
// ===========================================================================

// Map a back layer's center to canvas coords (px). xNorm ∈ [-100,100] →
// [0, W]; yCm (top edge) + half-height → [0, H] against the panel height.
function backLayerRect(layer: Layer, dims: BackDims, W: number, H: number) {
  const xNorm = layer.angleDeg; // reused field — see header.
  const yCmCenter = layer.y + layer.heightCm / 2;
  const cx = ((xNorm + 100) / 200) * W;
  const cy = (yCmCenter / dims.heightCm) * H;
  const w = (layer.widthCm / dims.widthCm) * W;
  const h = (layer.heightCm / dims.heightCm) * H;
  return { cx, cy, w, h };
}

export function paintBackTexture(
  canvas: HTMLCanvasElement,
  dims: BackDims,
  layers: Layer[],
  images: Map<string, HTMLImageElement>,
  selectedId: string | null = null,
  // False drops the selection outline's corner pips (read-only surface).
  editable: boolean = true,
  // When provided, layers composite from pre-shadowed cached sprites — the
  // mid-gesture fast path (see Arm3D/paintPerf.ts). Omit for the
  // full-quality settled render.
  sprites?: SpriteCache,
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  // Skin gradient (slightly cooler / broader than the arm to read as a torso).
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0.0, '#d4c0a8');
  g.addColorStop(0.12, '#eadbc4');
  g.addColorStop(0.88, '#eadbc4');
  g.addColorStop(1.0, '#c9b29a');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  // Spine centerline (xNorm = 0) — a soft vertical guide.
  ctx.save();
  ctx.strokeStyle = 'rgba(60,40,20,0.10)';
  ctx.lineWidth = 2;
  ctx.setLineDash([6, 14]);
  ctx.beginPath();
  ctx.moveTo(W / 2, 0);
  ctx.lineTo(W / 2, H);
  ctx.stroke();
  // Shoulder line (a few cm down from the top) — a horizontal guide.
  const shoulderY = (8 / dims.heightCm) * H;
  ctx.beginPath();
  ctx.moveTo(0, shoulderY);
  ctx.lineTo(W, shoulderY);
  ctx.stroke();
  ctx.restore();

  // Layers, back-to-front (mirror Arm3D's reverse so the top of the array
  // paints last / on top — consistent z-order semantics across surfaces).
  const ordered = [...layers].reverse();
  for (const layer of ordered) {
    if (layer.hidden) continue;
    const img = layer.imageBlobId ? images.get(layer.imageBlobId) : undefined;
    drawBackLayer(ctx, layer, dims, W, H, img, sprites);
  }

  if (selectedId) {
    const sel = layers.find((l) => l.id === selectedId);
    // Pips are real resize grips now — suppressed on read-only surfaces AND
    // on locked layers, which can't be resized.
    if (sel && !sel.hidden) drawBackSelection(ctx, sel, dims, W, H, editable && !sel.locked);
  }
}

function drawBackLayer(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  dims: BackDims,
  W: number,
  H: number,
  img?: HTMLImageElement,
  sprites?: SpriteCache,
) {
  const { cx, cy, w, h } = backLayerRect(layer, dims, W, H);
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((layer.rotation * Math.PI) / 180);

  // Mid-gesture fast path — pre-shadowed sprite composite instead of a live
  // shadowBlur per layer per frame. Unlike the arm, the back panel's texture
  // is NOT X-mirrored, so the sprite draws without a flip. Falls through to
  // the full-quality painter if a sprite can't be baked.
  if (sprites) {
    const sprite = layerSprite(sprites, layer, img, w, h);
    if (sprite) {
      ctx.globalAlpha = layer.opacity * (layer.fillMode === 'greywash' ? 0.6 : 1);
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
    drawLayerImage(ctx, img, layer.imageCrop, -w / 2, -h / 2, w, h);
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
    ctx.fillText(layer.name, -w / 2 + 14, -h / 2 + 12);
  }
  ctx.restore();
}

function drawBackSelection(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  dims: BackDims,
  W: number,
  H: number,
  // Corner pips advertise "you can resize this" — suppressed on read-only.
  withPips: boolean = true,
) {
  const { cx, cy, w, h } = backLayerRect(layer, dims, W, H);
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((layer.rotation * Math.PI) / 180);
  ctx.lineWidth = 6;
  ctx.strokeStyle = 'rgba(231,86,58,0.85)';
  ctx.setLineDash([22, 14]);
  ctx.strokeRect(-w / 2, -h / 2, w, h);
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(255,255,255,0.95)';
  ctx.setLineDash([]);
  ctx.strokeRect(-w / 2, -h / 2, w, h);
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

// ===========================================================================
// Props — a focused subset of Arm3DProps. Same callback shapes so the Studio
// wrapper can drive both surfaces through one store path.
// ===========================================================================

export type Back3DProps = {
  layers: Layer[];
  /** Map of blob id → loaded image. Omit to let the component fetch blobs. */
  images?: Map<string, HTMLImageElement>;
  fill?: boolean;
  heightPx?: number;
  selectedId?: string | null;
  /** False = read-only surface (view-role share): orbit/zoom/select stay,
   *  layer-manipulation callbacks are ignored, selection loses its pips. */
  editable?: boolean;
  onSelect?: (id: string | null) => void;
  onLayerDragStart?: (id: string) => void;
  // Plain drag sends { angleDeg (=xNorm), y }. Same callback name as the arm so
  // the wrapper feeds updateLayerLive through one path.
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
  /** Reference-sheet capture bridge — see Arm3DProps.captureApiRef. */
  captureApiRef?: React.MutableRefObject<CaptureApi | null>;
  /** DPR override; the capture path pins 1 to keep WebGL memory low. */
  dpr?: number;
  /**
   * Full initial camera pose (position + orbit target) — replaces CAM_HOME
   * when provided so a remounting Studio restores the exact camera the user
   * left (studioViewStore). Mount-time only.
   */
  initialPose?: CameraPose;
  /**
   * Fired with the current camera pose when an orbit interaction settles
   * (OrbitControls `end`) and once from unmount cleanup. Never per-frame.
   */
  onPoseSettle?: (pose: CameraPose) => void;
  /** Translate the bottom-anchored Studio3DControls dock up by this many px
   *  so it rides the mobile StudioSheet's visible edge — mirrors Arm3D. */
  dockInsetPx?: number;
  /** Fade + disable the dock (the sheet's FULL snap). */
  dockHidden?: boolean;
};

const CAM_HOME: [number, number, number] = [0, 0, 2.4];
const ORBIT_TARGET: [number, number, number] = [0, 0, 0];

/** Canonical straight-on pose for the reference-sheet "back panel" capture. */
export const BACK_CAPTURE_POSE: CapturePose = { pos: CAM_HOME, target: ORBIT_TARGET };

/**
 * Flat-panel 3D back/torso preview with tattoo layers painted to scale; same
 * selection / drag / resize contract as Arm3D.
 * @category 3d
 */
export function Back3D({
  layers,
  images,
  fill = false,
  heightPx,
  selectedId = null,
  editable = true,
  onSelect,
  onLayerDragStart,
  onLayerDragLive,
  onLayerDragEnd,
  onLayerResizeStart,
  onLayerResizeLive,
  onLayerResizeEnd,
  captureApiRef,
  dpr,
  initialPose,
  onPoseSettle,
  dockInsetPx,
  dockHidden,
}: Back3DProps) {
  // Read-only gate — mirror Arm3D: select survives, manipulation doesn't.
  const dragStart = editable ? onLayerDragStart : undefined;
  const dragLive = editable ? onLayerDragLive : undefined;
  const dragEnd = editable ? onLayerDragEnd : undefined;
  const resizeStart = editable ? onLayerResizeStart : undefined;
  const resizeLive = editable ? onLayerResizeLive : undefined;
  const resizeEnd = editable ? onLayerResizeEnd : undefined;
  const orbitRef = useRef<OrbitControlsImpl | null>(null);
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  // Restored camera pose (studioViewStore) — captured once; after mount the
  // camera belongs to OrbitControls. Mirrors Arm3D's initialPose handling.
  const [initialCamPos] = useState<[number, number, number]>(() =>
    initialPose ? [initialPose.pos[0], initialPose.pos[1], initialPose.pos[2]] : CAM_HOME,
  );
  const [initialOrbitTarget] = useState<[number, number, number]>(() =>
    initialPose
      ? [initialPose.target[0], initialPose.target[1], initialPose.target[2]]
      : ORBIT_TARGET,
  );
  // Pose settle: OrbitControls `end` + once from unmount cleanup, never
  // per-frame — mirrors Arm3D (see comments there).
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
      <Canvas
        camera={{ position: initialCamPos, fov: 30 }}
        dpr={dpr ?? [1, 2]}
        gl={{ antialias: true, alpha: true }}
        onPointerMissed={(e) => {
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
        <BackPanel
          layers={layers}
          images={images}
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
        />
        <OrbitControls
          ref={orbitRef}
          enablePan
          screenSpacePanning
          // Always-true — same rescope as Arm3D: claimed wheel ticks are
          // stopped at the source, pinch is owned only when it starts on the
          // selected piece, everything else zooms the camera.
          enableZoom
          minDistance={0.8}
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
      {dockInsetPx != null || dockHidden != null ? (
        // Dock riser — mirrors Arm3D: positioned wrapper (same anchor box),
        // pointer-events-none so the full-canvas area stays orbit-able, the
        // control row re-enables itself; visibility guarantees no taps at full.
        <div
          className="pointer-events-none absolute inset-0 z-10"
          style={{
            transform: `translateY(${-(dockInsetPx ?? 0)}px)`,
            opacity: dockHidden ? 0 : 1,
            visibility: dockHidden ? 'hidden' : undefined,
            transition:
              'transform 260ms cubic-bezier(0.32, 0.72, 0, 1), opacity 120ms ease, visibility 0s ' +
              (dockHidden ? '120ms' : '0s'),
          }}
        >
          <Studio3DControls orbitRef={orbitRef} selectedId={selectedId} onSelect={onSelect} />
        </div>
      ) : (
        <Studio3DControls orbitRef={orbitRef} selectedId={selectedId} onSelect={onSelect} />
      )}
    </div>
  );
}

// ===========================================================================
// BackPanel — the curved-panel geometry + texture + interaction.
// ===========================================================================

function BackPanel({
  layers,
  images: imagesProp,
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
}: {
  layers: Layer[];
  images?: Map<string, HTMLImageElement>;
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
}) {
  const internalImages = useLayerImages(imagesProp ? [] : layers);
  const images = imagesProp ?? internalImages;
  const dims = DEFAULT_BACK_DIMS;

  // Curved panel: a PlaneGeometry whose vertices are pushed in −Z toward the
  // side edges to bow the surface gently toward the camera. UVs from
  // PlaneGeometry run u∈[0,1] left→right, v∈[0,1] bottom→top; the painted
  // canvas top (yCm=0, the neck) must land at the TOP of the panel, so we map
  // texture v with the default flipY and paint yCm growing DOWN the canvas.
  const geometry = useMemo(() => {
    const segX = 64;
    const segY = 64;
    const g = new THREE.PlaneGeometry(WORLD_W, WORLD_H, segX, segY);
    const pos = g.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      // Bow: max at the centerline... actually we want the side edges to wrap
      // AWAY from the camera (around the ribcage), so push −Z proportional to
      // x². At x=0 (spine) z=0; at the edges z = −CURVE_DEPTH.
      const nx = x / (WORLD_W / 2); // −1..+1
      const z = -CURVE_DEPTH * nx * nx;
      pos.setZ(i, z);
    }
    pos.needsUpdate = true;
    g.computeVertexNormals();
    return g;
  }, []);

  const { texture, canvas } = useMemo(() => {
    const c = document.createElement('canvas');
    c.width = TEX_W;
    c.height = TEX_H;
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    // PlaneGeometry UVs already run left→right / bottom→top with CanvasTexture
    // flipY=true, so canvas-top → v=1 → panel top. No repeat/offset needed.
    tex.anisotropy = 4;
    return { texture: tex, canvas: c };
  }, []);

  const loadedImageCount = layers.reduce(
    (n, l) => (l.imageBlobId && images.has(l.imageBlobId) ? n + 1 : n),
    0,
  );

  // rAF-coalesced repaints + mid-gesture sprite cache — the same scheme as
  // Arm3D's ArmCylinder (see the block comment there and Arm3D/paintPerf.ts):
  // state changes only mark the texture dirty; ONE paint + GPU upload per
  // animation frame, latest props win; drags composite pre-shadowed sprites
  // and gesture end repaints at full quality.
  const spriteCache = useMemo(() => new SpriteCache(), []);
  const paintArgsRef = useRef({ dims, layers, images, selectedId, editable });
  paintArgsRef.current = { dims, layers, images, selectedId, editable };
  const gestureActiveRef = useRef(false);
  const paintNow = useCallback(
    (quality: 'fast' | 'full') => {
      const a = paintArgsRef.current;
      paintBackTexture(
        canvas,
        a.dims,
        a.layers,
        a.images,
        a.selectedId ?? null,
        a.editable,
        quality === 'fast' ? spriteCache : undefined,
      );
      texture.needsUpdate = true;
    },
    [canvas, texture, spriteCache],
  );
  // Effect + ref, NOT useMemo — StrictMode's dev double-mount would dispose a
  // memoized scheduler permanently and freeze all repaints (see the matching
  // comment in Arm3D's ArmCylinder). Cleanup resets paintedOnceRef so the
  // simulated remount takes the synchronous first-paint branch again.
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
    // First paint stays synchronous (mount frame + off-screen capture path
    // must never see an unpainted texture); the rest coalesce per frame.
    if (!paintedOnceRef.current) {
      paintedOnceRef.current = true;
      paintNow('full');
      return;
    }
    paintSchedulerRef.current?.request(gestureActiveRef.current ? 'fast' : 'full');
  }, [paintNow, canvas, dims, layers, images, loadedImageCount, selectedId, texture, editable]);

  useEffect(
    () => () => {
      texture.dispose();
      geometry.dispose();
    },
    [texture, geometry],
  );

  const material = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        map: texture,
        roughness: 0.65,
        metalness: 0.0,
        color: '#e8d8c4',
        side: THREE.DoubleSide,
      }),
    [texture],
  );
  useEffect(() => () => material.dispose(), [material]);

  const interactive = onSelect != null || onLayerDragLive != null;
  const meshRef = useRef<THREE.Mesh>(null);
  const { gl, camera } = useThree();
  // True while a corner-grip resize drag owns the pointer (see Arm3D).
  const cornerActiveRef = useRef(false);
  const raycasterRef = useRef(new THREE.Raycaster());
  const ndcRef = useRef(new THREE.Vector2());
  const dragRef = useRef<{
    id: string;
    grabXNorm: number; // (hit xNorm) − (layer center xNorm)
    grabYCm: number; // (hit yCm) − (layer center yCm)
    moved: boolean;
    onMove: (e: PointerEvent) => void;
    onUp: (e: PointerEvent) => void;
  } | null>(null);

  const setOrbitEnabled = (enabled: boolean) => {
    if (orbitRef?.current) orbitRef.current.enabled = enabled;
  };

  // Convert a raycast UV on the panel into back coords. u∈[0,1] left→right →
  // xNorm∈[-100,+100]; v∈[0,1] bottom→top → yCm DOWN from the top.
  const uvToBack = (u: number, v: number) => {
    const xNorm = u * 200 - 100;
    const yCm = (1 - v) * dims.heightCm;
    return { xNorm, yCm };
  };

  // Raycast the panel for an absolute CSS-pixel pointer; null if it misses.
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
      const h = hits[0];
      if (!h || !h.uv) return null;
      return { u: h.uv.x, v: h.uv.y };
    },
    [gl, camera],
  );

  // Topmost layer at (xNorm, yCm), accounting for per-layer rotation. Returns
  // the layer id or null for bare skin. Rect hit-test in cm space.
  // LOCKED layers stay hit-testable (selectable-but-not-draggable — every
  // manipulation path checks .locked and declines); see the matching note on
  // Arm3D's hitTestLayer.
  const hitTestLayer = useCallback(
    (xNorm: number, yCm: number): string | null => {
      for (const l of layers) {
        if (l.hidden) continue;
        const cxNorm = l.angleDeg;
        const cyCm = l.y + l.heightCm / 2;
        // dx in cm: convert the xNorm delta to cm via the panel width.
        const dxCm = ((xNorm - cxNorm) / 200) * dims.widthCm;
        const dyCm = yCm - cyCm;
        const rot = (-l.rotation * Math.PI) / 180;
        const cosR = Math.cos(rot);
        const sinR = Math.sin(rot);
        const lx = dxCm * cosR - dyCm * sinR;
        const ly = dxCm * sinR + dyCm * cosR;
        if (Math.abs(lx) <= l.widthCm / 2 && Math.abs(ly) <= l.heightCm / 2) return l.id;
      }
      return null;
    },
    [layers, dims],
  );

  const onPointerDown = useCallback(
    (e: ThreeEvent<PointerEvent>) => {
      if (!interactive || !e.uv) return;
      // A corner-grip drag claimed this pointer in the capture phase — don't
      // also start a select/move gesture on the same finger.
      if (cornerActiveRef.current) return;
      const { xNorm, yCm } = uvToBack(e.uv.x, e.uv.y);
      const hit = hitTestLayer(xNorm, yCm);
      // Locked layers select on tap but never drag.
      const hitLocked = hit ? layers.find((l) => l.id === hit)?.locked === true : false;
      if (!hit || hit !== selectedId || hitLocked) {
        // Select-before-move, mirroring Arm3D: a press on bare skin or on a
        // NOT-selected layer leaves the drag to OrbitControls; a still tap
        // (<5px) resolves on release as select/deselect. Without this, orbit
        // gestures that start on a tattooed patch yank the layer around.
        const startX = e.nativeEvent.clientX;
        const startY = e.nativeEvent.clientY;
        let moved = false;
        const onTapMove = (me: PointerEvent) => {
          if (Math.hypot(me.clientX - startX, me.clientY - startY) > 5) moved = true;
        };
        const onTapUp = () => {
          window.removeEventListener('pointermove', onTapMove);
          window.removeEventListener('pointerup', onTapUp);
          window.removeEventListener('pointercancel', onTapUp);
          if (moved) return;
          if (hit) onSelect?.(hit);
          else if (selectedId) onSelect?.(null);
        };
        window.addEventListener('pointermove', onTapMove);
        window.addEventListener('pointerup', onTapUp);
        window.addEventListener('pointercancel', onTapUp);
        return;
      }
      const layer = layers.find((l) => l.id === hit);
      if (!layer) return;
      gestureActiveRef.current = true; // sprite-cached repaints until pointerup
      onLayerDragStart?.(hit);

      const grabXNorm = xNorm - layer.angleDeg;
      const grabYCm = yCm - (layer.y + layer.heightCm / 2);

      const onMove = (ev: PointerEvent) => {
        const d = dragRef.current;
        if (!d) return;
        const uv = raycastUV(ev.clientX, ev.clientY);
        if (!uv) return;
        const back = uvToBack(uv.u, uv.v);
        const newXNorm = Math.max(-100, Math.min(100, back.xNorm - d.grabXNorm));
        const yCenter = back.yCm - d.grabYCm;
        const newY = Math.max(0, yCenter - layer.heightCm / 2);
        onLayerDragLive?.(d.id, { angleDeg: newXNorm, y: newY });
        d.moved = true;
      };
      const onUp = () => {
        const d = dragRef.current;
        dragRef.current = null;
        setOrbitEnabled(true);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        // Drag settle → full-quality repaint (see the paintScheduler doc).
        gestureActiveRef.current = false;
        paintSchedulerRef.current?.request('full');
        if (d) onLayerDragEnd?.(d.id);
      };

      dragRef.current = { id: hit, grabXNorm, grabYCm, moved: false, onMove, onUp };
      setOrbitEnabled(false);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [interactive, layers, selectedId, hitTestLayer, raycastUV, onSelect, onLayerDragStart, onLayerDragLive, onLayerDragEnd],
  );

  // Wheel resize while a layer is selected. Mirrors Arm3D: Start on first
  // wheel tick of a gesture, Live per tick, End after a short idle gap. Plain
  // wheel scales width+height; shift+wheel rotates.
  useEffect(() => {
    if (!interactive) return;
    const dom = gl.domElement;
    let gesture = false;
    let idle: ReturnType<typeof setTimeout> | null = null;
    const endSoon = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => {
        if (gesture && selectedId) {
          // Gesture settle → full-quality repaint (see the paintScheduler doc).
          gestureActiveRef.current = false;
          paintSchedulerRef.current?.request('full');
          onLayerResizeEnd?.(selectedId);
        }
        gesture = false;
      }, 400);
    };
    const onWheel = (e: WheelEvent) => {
      if (!selectedId) return;
      const layer = layers.find((l) => l.id === selectedId);
      // Locked = not resizable: fall through so the wheel zooms the camera.
      if (!layer || layer.locked) return;
      e.preventDefault();
      // Claimed — starve OrbitControls' always-enabled wheel zoom (this
      // listener registered before drei's OrbitControls connected; see the
      // matching writeup on Arm3D's wheel handler).
      e.stopImmediatePropagation();
      e.stopPropagation();
      if (!gesture) {
        gesture = true;
        gestureActiveRef.current = true;
        onLayerResizeStart?.(selectedId);
      }
      if (e.shiftKey) {
        const next = layer.rotation + (e.deltaY > 0 ? 4 : -4);
        onLayerResizeLive?.(selectedId, { rotation: next });
      } else {
        const factor = e.deltaY > 0 ? 0.95 : 1.05;
        onLayerResizeLive?.(selectedId, {
          widthCm: Math.max(1, layer.widthCm * factor),
          heightCm: Math.max(1, layer.heightCm * factor),
        });
      }
      endSoon();
    };
    dom.addEventListener('wheel', onWheel, { passive: false, capture: true });
    return () => {
      dom.removeEventListener('wheel', onWheel, { capture: true } as AddEventListenerOptions);
      if (idle) clearTimeout(idle);
      if (gesture) gestureActiveRef.current = false;
    };
  }, [interactive, gl, layers, selectedId, onLayerResizeStart, onLayerResizeLive, onLayerResizeEnd]);

  // ------------------------------------------------------------------------
  // Touch transform gestures + corner grips — Arm3D parity via the shared
  // useLayerPinch / useCornerResize hooks (the back had NO touch
  // resize at all, and its pips were paint-only). The back panel is not
  // X-mirrored, so twistSign is +1 and the canvas→world mapping is linear.
  // ------------------------------------------------------------------------
  const liveRef = useRef({
    layers,
    selectedId,
    editable,
    onLayerResizeStart,
    onLayerResizeLive,
    onLayerResizeEnd,
  });
  liveRef.current = {
    layers,
    selectedId,
    editable,
    onLayerResizeStart,
    onLayerResizeLive,
    onLayerResizeEnd,
  };

  const requestFullRepaint = useCallback(() => {
    paintSchedulerRef.current?.request('full');
  }, []);

  const getSelectedLayer = useCallback(() => {
    const s = liveRef.current;
    return s.selectedId ? s.layers.find((l) => l.id === s.selectedId) : undefined;
  }, []);

  // Same bounds as the back wheel path (lower clamp 1 cm, no upper clamp —
  // the flat panel has no circumference to overflow).
  const clampBackDims = useCallback(
    (w: number, h: number) => ({
      widthCm: Math.max(1, w),
      heightCm: Math.max(1, h),
    }),
    [],
  );

  const cancelR3fDrag = useCallback(() => {
    const d = dragRef.current;
    if (!d) return;
    window.removeEventListener('pointermove', d.onMove);
    window.removeEventListener('pointerup', d.onUp);
    dragRef.current = null;
  }, []);

  // Pinch OWNERSHIP: rotated-rect test in cm space against the selected
  // layer only, with fat-finger slack (max of 3 cm / 40% per axis).
  const ownsPinchPoint = useCallback(
    (clientX: number, clientY: number): boolean => {
      const s = liveRef.current;
      const id = s.selectedId;
      if (!id) return false;
      const layer = s.layers.find((l) => l.id === id);
      if (!layer || layer.hidden || layer.locked) return false;
      const uv = raycastUV(clientX, clientY);
      if (!uv) return false;
      const xNorm = uv.u * 200 - 100;
      const yCm = (1 - uv.v) * dims.heightCm;
      const dxCm = ((xNorm - layer.angleDeg) / 200) * dims.widthCm;
      const dyCm = yCm - (layer.y + layer.heightCm / 2);
      const rot = (-layer.rotation * Math.PI) / 180;
      const cosR = Math.cos(rot);
      const sinR = Math.sin(rot);
      const lx = dxCm * cosR - dyCm * sinR;
      const ly = dxCm * sinR + dyCm * cosR;
      const slackW = Math.max(3, layer.widthCm * 0.4);
      const slackH = Math.max(3, layer.heightCm * 0.4);
      return (
        Math.abs(lx) <= layer.widthCm / 2 + slackW &&
        Math.abs(ly) <= layer.heightCm / 2 + slackH
      );
    },
    [raycastUV, dims],
  );

  // Painted-canvas point (px) → panel world position → CSS-pixel screen
  // space. Mirrors the PlaneGeometry curve: x maps linearly across WORLD_W,
  // y down WORLD_H, z bows by -CURVE_DEPTH·nx².
  const projVecRef = useRef(new THREE.Vector3());
  const projectBackPoint = useCallback(
    (canvasX: number, canvasY: number): { x: number; y: number } | null => {
      const cx = Math.max(0, Math.min(TEX_W, canvasX));
      const cy = Math.max(0, Math.min(TEX_H, canvasY));
      const wx = (cx / TEX_W - 0.5) * WORLD_W;
      const wy = (0.5 - cy / TEX_H) * WORLD_H;
      const nx = wx / (WORLD_W / 2);
      const wz = -CURVE_DEPTH * nx * nx;
      const v = projVecRef.current.set(wx, wy, wz).project(camera);
      if (v.z > 1) return null;
      const rect = gl.domElement.getBoundingClientRect();
      return {
        x: rect.left + ((v.x + 1) / 2) * rect.width,
        y: rect.top + ((1 - v.y) / 2) * rect.height,
      };
    },
    [camera, gl],
  );

  // Screen-space corner pips (+ the copy center, the scale pivot) of the
  // selected layer. The back paints exactly one copy — no repeats, no
  // back-face culling needed on the always-front panel.
  const selectionGrips = useCallback((): CornerGrip[] => {
    const s = liveRef.current;
    const id = s.selectedId;
    if (!id || !s.editable) return [];
    const layer = s.layers.find((l) => l.id === id);
    if (!layer || layer.hidden || layer.locked) return [];
    const { cx, cy, w, h } = backLayerRect(layer, dims, TEX_W, TEX_H);
    const center = projectBackPoint(cx, cy);
    if (!center) return [];
    const rot = (layer.rotation * Math.PI) / 180;
    const cosR = Math.cos(rot);
    const sinR = Math.sin(rot);
    const grips: CornerGrip[] = [];
    for (const [sx, sy] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ] as const) {
      const dx = (sx * w) / 2;
      const dy = (sy * h) / 2;
      const rx = dx * cosR - dy * sinR;
      const ry = dx * sinR + dy * cosR;
      const corner = projectBackPoint(cx + rx, cy + ry);
      if (!corner) continue;
      grips.push({ x: corner.x, y: corner.y, centerX: center.x, centerY: center.y });
    }
    return grips;
  }, [dims, projectBackPoint]);

  const transformEnabled = !!selectedId && editable && onLayerResizeLive != null;
  const { cancel: cancelCornerDrag } = useCornerResize({
    dom: gl.domElement,
    enabled: transformEnabled,
    activeRef: cornerActiveRef,
    getGrips: selectionGrips,
    getSelected: getSelectedLayer,
    clampDims: clampBackDims,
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
    clampDims: clampBackDims,
    // +1: the back panel's texture is NOT mirrored (unlike the arm).
    twistSign: 1,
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

  return (
    <group>
      <mesh
        ref={meshRef}
        geometry={geometry}
        material={material}
        onPointerDown={interactive ? onPointerDown : undefined}
      />
    </group>
  );
}
