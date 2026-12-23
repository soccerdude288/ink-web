/**
 * Server-side chromakey background removal.
 *
 * This is a port of the client-side routine that used to live in
 * src/lib/ai/stripBackground.ts, moved here for one reason: on iOS Safari the
 * browser version held THREE full RGBA buffers live at once (decoded bitmap +
 * canvas backing store + getImageData copy), and that transient spike — landing
 * on top of the already memory-heavy WebGL arm scene — could cross the hard
 * per-tab memory limit. Safari resolves that by silently killing and reloading
 * the tab, with no JS error to catch. Doing the work here means the buffer
 * never exists on the phone at all, so the failure mode is gone by
 * construction rather than by staying under a cap.
 *
 * The algorithm is unchanged and the thresholds are the ones tuned empirically
 * against gpt-image-1 output. Sample 8 perimeter points to estimate the
 * background colour, then map RGB distance from it to alpha: at/below T_FULL →
 * fully transparent, above T_FADE → untouched, in between → a linear ramp for
 * soft edges.
 *
 * Still does NOT work when the background genuinely matches part of the
 * subject — a black ink mass on a black background. That case needs a real
 * matting model; this is a fast, free approximation that covers tattoo flash
 * on a tan/grey/white field.
 */

import sharp from 'sharp';

/** ≤ this RGB distance from the estimated background → fully transparent. */
const T_FULL = 32;
/** > T_FULL and ≤ this → linear alpha ramp, so edges stay soft. */
const T_FADE = 70;

export type ChromakeyResult = { png: Buffer; keyed: boolean };

/**
 * Key the background out of a PNG. Returns the re-encoded image and whether
 * anything was actually removed.
 *
 * `maxDim` caps the long edge when given. Unlike the browser version this is
 * optional — the memory ceiling that forced a cap was a phone constraint, not
 * an algorithmic one — so callers that want full resolution can simply omit it.
 */
export async function chromakeyPng(
  input: Buffer,
  opts: { maxDim?: number } = {},
): Promise<ChromakeyResult> {
  let pipeline = sharp(input);
  if (opts.maxDim) {
    pipeline = pipeline.resize({
      width: opts.maxDim,
      height: opts.maxDim,
      fit: 'inside',
      withoutEnlargement: true,
    });
  }

  const { data, info } = await pipeline
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width: w, height: h, channels } = info;
  if (channels !== 4) {
    // ensureAlpha should guarantee RGBA; bail rather than corrupt the buffer.
    return { png: await sharp(input).png().toBuffer(), keyed: false };
  }

  // 8-point perimeter sample: 4 corners + 4 edge midpoints.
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

  // Estimate the background from OPAQUE perimeter samples only. When the model
  // honours the transparent-background request the perimeter is alpha 0 with
  // RGB (0,0,0); averaging those in makes the "background" read as pure black,
  // and the key below then erases every black-ink pixel — turning a Blackwork
  // piece into a blank image.
  let br = 0;
  let bg = 0;
  let bb = 0;
  let opaque = 0;
  for (const [x, y] of samples) {
    const i = (y * w + x) * 4;
    if (data[i + 3] < 16) continue;
    br += data[i];
    bg += data[i + 1];
    bb += data[i + 2];
    opaque++;
  }

  // Only key when most of the border is opaque, i.e. there is a genuine solid
  // or tinted background to remove. An already-transparent border is fine as
  // it is, and keying it would risk the black-on-black failure for no gain.
  if (opaque < 6) {
    const png = await sharp(data, { raw: { width: w, height: h, channels: 4 } })
      .png()
      .toBuffer();
    return { png, keyed: false };
  }

  br /= opaque;
  bg /= opaque;
  bb /= opaque;

  for (let i = 0; i < data.length; i += 4) {
    const dr = data[i] - br;
    const dg = data[i + 1] - bg;
    const db = data[i + 2] - bb;
    const dist = Math.sqrt(dr * dr + dg * dg + db * db);
    if (dist <= T_FULL) {
      data[i + 3] = 0;
    } else if (dist < T_FADE) {
      const ramp = (dist - T_FULL) / (T_FADE - T_FULL);
      data[i + 3] = Math.round(data[i + 3] * ramp);
    }
    // else: leave alpha alone — almost certainly a subject pixel.
  }

  const png = await sharp(data, { raw: { width: w, height: h, channels: 4 } })
    .png()
    .toBuffer();
  return { png, keyed: true };
}
