// 3D still-frame capture for the printable reference sheet.
//
// captureSheetViews mounts a hidden Arm3D (and, when back layers exist, a
// Back3D) into an off-screen container, waits for the WebGL context + textures
// to settle, then grabs front/side/back/pov JPEGs through the CaptureBridge —
// a synchronous pose→render→toDataURL API exposed on a ref (valid without
// preserveDrawingBuffer, see components/Arm3D).
//
// MEMORY DISCIPLINE (iOS Safari OOM is a real prior incident in this app):
//   - dpr is pinned to 1 (a 900×1200 buffer, ~4 MB — not retina-doubled)
//   - ONE WebGL context at a time; all arm poses share it sequentially
//   - the root is unmounted + the container removed in a finally
//   - a hard 6s timeout resolves null so the sheet degrades gracefully
//     ("3d views unavailable on this device") instead of hanging

import type { MutableRefObject, ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Arm3D, ARM_CAPTURE_POSES } from '../components/Arm3D';
import type { CaptureApi, CapturePose } from '../components/Arm3D';
import { Back3D, BACK_CAPTURE_POSE } from '../components/Back3D/Back3D';
import { getFlashBlob } from './storage/flashStore';
import { layerRegion } from './types';
import type { Arm, Layer } from './types';

export type CapturedView = { label: string; dataUrl: string };

const CAPTURE_TIMEOUT_MS = 6000;

// --- shared blob resolution --------------------------------------------------
// One place that understands both blob-ref shapes (also used by
// referenceSheet.ts for its data-URL resolution):
//   - "<flashId>"                → this account's blob via flashStore
//   - "shared:<authorHash>/<id>" → another account's blob via /api/shared/...

export async function fetchBlobForRef(blobId: string): Promise<Blob | null> {
  try {
    if (blobId.startsWith('shared:')) {
      const rest = blobId.slice('shared:'.length);
      const slash = rest.indexOf('/');
      if (slash < 0) return null;
      const authorHash = rest.slice(0, slash);
      const id = rest.slice(slash + 1);
      const r = await fetch(
        `/api/shared/${encodeURIComponent(authorHash)}/${encodeURIComponent(id)}`,
      );
      if (!r.ok) return null;
      return await r.blob();
    }
    return (await getFlashBlob(blobId)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Preload every image referenced by the given layers into decoded
 * HTMLImageElements, keyed by blob id — the shape Arm3D/Back3D take via their
 * `images` prop for deterministic (no-internal-fetch) rendering. Best-effort:
 * misses are omitted and the layer falls back to its swatch.
 */
export async function loadLayerImageMap(layers: Layer[]): Promise<Map<string, HTMLImageElement>> {
  const ids = new Set<string>();
  for (const l of layers) if (l.imageBlobId) ids.add(l.imageBlobId);

  const map = new Map<string, HTMLImageElement>();
  for (const id of ids) {
    const blob = await fetchBlobForRef(id);
    if (!blob) continue;
    const url = URL.createObjectURL(blob);
    const img = new Image();
    await new Promise<void>((resolve) => {
      img.onload = () => resolve();
      img.onerror = () => resolve();
      img.src = url;
    });
    URL.revokeObjectURL(url); // decoded — the object URL is no longer needed
    if (img.naturalWidth > 0) map.set(id, img);
  }
  return map;
}

// --- capture orchestration ---------------------------------------------------

function nextFrames(n: number): Promise<void> {
  return new Promise((resolve) => {
    const tick = (left: number) => {
      if (left <= 0) return resolve();
      requestAnimationFrame(() => tick(left - 1));
    };
    tick(n);
  });
}

function waitFor(cond: () => boolean, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const tick = () => {
      if (cond()) return resolve();
      if (performance.now() - start > timeoutMs)
        return reject(new Error('capture: renderer not ready'));
      requestAnimationFrame(tick);
    };
    tick();
  });
}

type Shot = CapturePose & { label: string };

/**
 * Mount one 3D surface off-screen, capture the given poses sequentially on its
 * single WebGL context, and ALWAYS unmount + remove the container (finally).
 * The container is position:fixed off-screen — NOT display:none, which would
 * zero the canvas and give WebGL nothing to rasterize.
 */
async function captureSurface(
  render: (apiRef: MutableRefObject<CaptureApi | null>) => ReactElement,
  shots: Shot[],
): Promise<CapturedView[]> {
  const container = document.createElement('div');
  container.style.position = 'fixed';
  container.style.left = '-9999px';
  container.style.top = '0';
  container.style.width = '900px';
  container.style.height = '1200px';
  container.setAttribute('aria-hidden', 'true');
  document.body.appendChild(container);

  const apiRef: MutableRefObject<CaptureApi | null> = { current: null };
  const root = createRoot(container);
  try {
    root.render(render(apiRef));
    await waitFor(() => apiRef.current != null, CAPTURE_TIMEOUT_MS);
    // Two frames so the canvas texture paint + first real render both land.
    await nextFrames(2);
    const out: CapturedView[] = [];
    for (const s of shots) {
      const api = apiRef.current;
      if (!api) break;
      out.push({ label: s.label, dataUrl: api.capture(s.pos, s.target) });
    }
    return out;
  } finally {
    root.unmount();
    container.remove();
  }
}

async function captureAll(arm: Arm, layers: Layer[]): Promise<CapturedView[]> {
  const visible = layers.filter((l) => !l.hidden);
  const armLayers = visible.filter((l) => layerRegion(l) === 'arm');
  const backLayers = visible.filter((l) => layerRegion(l) === 'back');
  const images = await loadLayerImageMap(visible);

  const views = await captureSurface(
    (apiRef) => (
      <Arm3D
        arm={arm}
        layers={armLayers}
        images={images}
        fill
        hideUi
        showLandmarks
        elbowDegOverride={30}
        dpr={1}
        captureApiRef={apiRef}
      />
    ),
    [
      { label: 'front', ...ARM_CAPTURE_POSES.front },
      { label: 'side', ...ARM_CAPTURE_POSES.side },
      { label: 'back', ...ARM_CAPTURE_POSES.back },
      { label: "wearer's pov", ...ARM_CAPTURE_POSES.pov },
    ],
  );

  if (backLayers.length > 0) {
    const backViews = await captureSurface(
      (apiRef) => (
        <Back3D layers={backLayers} images={images} fill dpr={1} captureApiRef={apiRef} />
      ),
      [{ label: 'back panel', ...BACK_CAPTURE_POSE }],
    );
    views.push(...backViews);
  }
  return views;
}

/**
 * Capture the reference-sheet 3D views, or null when the device can't
 * (WebGL init failure, capture error, or the 6s deadline elapsing). The sheet
 * builder renders a muted "3d views unavailable" note for null.
 */
export async function captureSheetViews(
  arm: Arm,
  layers: Layer[],
): Promise<CapturedView[] | null> {
  try {
    const result = await Promise.race([
      captureAll(arm, layers),
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), CAPTURE_TIMEOUT_MS);
      }),
    ]);
    return result && result.length > 0 ? result : null;
  } catch {
    return null;
  }
}
