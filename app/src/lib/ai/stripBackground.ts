/**
 * Corner-sample chromakey background removal — UPLOAD path only.
 *
 * The AI-generation path no longer comes through here: it is keyed on the
 * server (server/imaging.ts) so the buffers never exist on the device. What
 * remains are the two user-upload callers (Pieces' auto-strip and the
 * per-tile background toggle), which operate on bytes the browser already
 * holds. Moving those server-side too would need an upload round-trip, so
 * they keep the capped, canvas-based implementation below.
 *
 * Image models (especially gpt-image-1) often return PNGs with alpha=255
 * everywhere but a tinted vignette painted in — the alpha channel is "there"
 * but the visible pixels are not actually transparent. This helper samples
 * 8 perimeter points to estimate the background colour, then maps RGB
 * distance from that colour to alpha: at/below T_FULL → alpha 0, above
 * T_FADE → alpha untouched, in between → linear ramp for soft edges.
 *
 * Works for any provider that returns tinted/solid backgrounds. Does NOT
 * work for backgrounds that genuinely match parts of the subject (e.g. a
 * black ink mass on a black background); for those, train a real matting
 * model. For tattoo flash on a tan/grey/white background, this is enough.
 */
// Cap the long edge we actually process. gpt-image-1 returns up to 1536px; at
// full res this routine holds THREE full RGBA buffers live at once (decoded
// bitmap + canvas backing store + getImageData copy). On iOS Safari, that
// transient spike — stacked on the already memory-heavy WebGL 3D arm scene —
// can cross the hard per-tab memory limit, which Safari resolves by silently
// killing and reloading the tab (no JS error to catch). 1024px on the long
// edge is plenty for on-screen display and the 3D texture, and downscaling
// here also shrinks every stored library blob (lower baseline memory too).
const MAX_PROCESS_DIM = 1024;

// How tightly the perimeter samples must cluster (max Euclidean RGB distance
// from their mean) to count as a "flat" background for tryStripBackground's
// requireFlatBorder mode. Paper scans / studio backdrops sit well inside this;
// real-world photos (skin, rooms, outdoors) blow past it at the corners.
const FLAT_BORDER_TOL = 40;

type ChromakeyResult = {
  /** Re-encoded PNG, downscaled to maxDim. Only meaningful when keyed. */
  blob: Blob;
  /** True when a background was actually keyed out. */
  keyed: boolean;
};

async function chromakeyCore(
  blob: Blob,
  maxDim: number,
  requireFlatBorder: boolean,
): Promise<ChromakeyResult> {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));

  // Off-screen canvas. Use OffscreenCanvas where available (no DOM dep).
  const canvas: OffscreenCanvas | HTMLCanvasElement =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(w, h)
      : Object.assign(document.createElement('canvas'), { width: w, height: h });

  const ctx = (canvas as OffscreenCanvas).getContext('2d') as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null;
  if (!ctx) throw new Error('stripBackground: no 2d context');

  // Scaled draw (down to maxDim), then release the decoded source bitmap right
  // away so it isn't still resident while we allocate the getImageData copy.
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close?.();
  const imageData = ctx.getImageData(0, 0, w, h);
  const d = imageData.data;

  // 8-point perimeter sample: 4 corners + 4 edge midpoints
  const samples: Array<[number, number]> = [
    [0, 0],
    [w - 1, 0],
    [0, h - 1],
    [w - 1, h - 1],
    [Math.floor(w / 2), 0],
    [Math.floor(w / 2), h - 1],
    [0, Math.floor(h / 2)],
    [w - 1, Math.floor(h / 2)],
  ];
  // Estimate the background from OPAQUE perimeter samples only. When gpt-image-1
  // honors the transparent-background request, the perimeter pixels are alpha 0
  // with RGB (0,0,0); folding those into the average makes the "background" read
  // as pure black, and the chromakey below then erases every black-ink pixel —
  // turning a Blackwork (bold black linework) piece into a fully blank image.
  let br = 0;
  let bg = 0;
  let bb = 0;
  let opaque = 0;
  const opaqueRGB: Array<[number, number, number]> = [];
  for (const [x, y] of samples) {
    const i = (y * w + x) * 4;
    if (d[i + 3] < 16) continue; // already-transparent border pixel — ignore
    br += d[i];
    bg += d[i + 1];
    bb += d[i + 2];
    opaqueRGB.push([d[i], d[i + 1], d[i + 2]]);
    opaque++;
  }

  // Only chromakey when most of the border is opaque, i.e. there's a genuine
  // solid/tinted background to remove. If the PNG already came back with a
  // transparent border, its alpha is fine as-is — keying it would risk erasing
  // dark subject pixels (the black-on-black failure mode) for no gain. The
  // scaled draw on the canvas is already the result; just leave it untouched.
  let keyed = false;
  if (opaque >= 6) {
    br /= opaque;
    bg /= opaque;
    bb /= opaque;

    // Flat-border gate (uploads): only key when the perimeter is one solid-ish
    // colour — a paper scan, not a photo whose edges are scenery. Skipping here
    // leaves the caller's original bytes untouched.
    const flat = opaqueRGB.every(([r, g, b]) => {
      const dr = r - br;
      const dg = g - bg;
      const db = b - bb;
      return Math.sqrt(dr * dr + dg * dg + db * db) <= FLAT_BORDER_TOL;
    });

    if (!requireFlatBorder || flat) {
      // Distance thresholds. Tuned empirically against gpt-image-1 sepia output.
      const T_FULL = 32; // ≤ this RGB distance → fully transparent
      const T_FADE = 70; // > T_FULL and ≤ this → linear alpha ramp (soft edge)

      for (let i = 0; i < d.length; i += 4) {
        const dr = d[i] - br;
        const dg = d[i + 1] - bg;
        const db = d[i + 2] - bb;
        const dist = Math.sqrt(dr * dr + dg * dg + db * db);
        if (dist <= T_FULL) {
          d[i + 3] = 0;
        } else if (dist < T_FADE) {
          const ramp = (dist - T_FULL) / (T_FADE - T_FULL);
          d[i + 3] = Math.round(d[i + 3] * ramp);
        }
        // else: leave alpha untouched (likely subject pixel)
      }

      ctx.putImageData(imageData, 0, 0);
      keyed = true;
    }
  }

  // Free the canvas backing store as soon as we've encoded the result. On an
  // HTMLCanvasElement, zeroing the dimensions releases the GPU/CPU buffer
  // immediately rather than waiting for GC — one less large allocation lingering
  // on a memory-tight iOS tab.
  const release = () => {
    if (!('convertToBlob' in canvas)) {
      (canvas as HTMLCanvasElement).width = 0;
      (canvas as HTMLCanvasElement).height = 0;
    }
  };

  if ('convertToBlob' in canvas) {
    const out = await (canvas as OffscreenCanvas).convertToBlob({ type: 'image/png' });
    return { blob: out, keyed };
  }
  return await new Promise<ChromakeyResult>((resolve, reject) => {
    (canvas as HTMLCanvasElement).toBlob((b) => {
      release();
      if (b) resolve({ blob: b, keyed });
      else reject(new Error('canvas.toBlob returned null'));
    }, 'image/png');
  });
}

/**
 * AI-generation path: always returns a re-encoded PNG capped at maxDim, keyed
 * when the border is opaque (the vignette case), untouched-but-downscaled when
 * the provider already delivered real transparency.
 */
export async function stripBackground(
  blob: Blob,
  maxDim = MAX_PROCESS_DIM,
): Promise<Blob> {
  const { blob: out } = await chromakeyCore(blob, maxDim, false);
  return out;
}

/**
 * Upload path: strip only "if needed". Returns the keyed PNG, or null when
 * there is nothing worth stripping — the border is already transparent, or
 * (with `requireFlatBorder`, the auto-upload mode) the border isn't one flat
 * colour and keying would likely chew up a real photo. On null the caller
 * should keep its original bytes; unlike stripBackground, no downscaled
 * re-encode is returned, so a skipped image loses no resolution.
 */
export async function tryStripBackground(
  blob: Blob,
  opts: { maxDim?: number; requireFlatBorder?: boolean } = {},
): Promise<Blob | null> {
  const { blob: out, keyed } = await chromakeyCore(
    blob,
    opts.maxDim ?? MAX_PROCESS_DIM,
    opts.requireFlatBorder ?? false,
  );
  return keyed ? out : null;
}
