// Conversational refine generation. A refinement reuses the existing
// photo→linework plumbing end-to-end: the parent turn's image is sent to the
// image-conditioned edits endpoint (gpt-image-1 /v1/images/edits) as the source,
// with buildRefinePrompt steering an incremental change. The result is uploaded
// as a flash blob and returned for the caller to record as a new RefineTurn.

import { getProvider } from '.';
import { buildRefinePrompt } from './prompt';
import type { FlashConstraints, FlashGenOpts, FlashOrientation } from './types';
import { loadImageBlob, putFlashBlob } from '../storage/flashStore';

/**
 * Flatten an image onto an opaque white field. Refine sources are transparent
 * tattoo PNGs; some edits backends treat fully-transparent pixels as an implicit
 * edit mask, which would let the model repaint the whole background. Compositing
 * onto white first removes that ambiguity and matches the prompt ("pure white
 * background"), and the result is re-keyed to transparent on the server
 * (server/imaging.ts). No-op semantics are preserved for already-opaque sources.
 *
 * It also normalizes the container: the canvas re-encodes to a real image/png,
 * which is why transformUpload reuses it — blobs reloaded from storage can come
 * back typed application/octet-stream, and the OpenAI edits endpoint rejects any
 * non image/jpeg|png|webp file.
 */
export async function flattenOnWhite(blob: Blob): Promise<Blob> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('could not decode source image'));
      i.src = url;
    });
    const w = img.naturalWidth || 1024;
    const h = img.naturalHeight || 1024;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2d canvas unavailable');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('flatten failed'))),
        'image/png',
      ),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

function orientationFor(widthCm: number, heightCm: number): FlashOrientation {
  if (Math.abs(widthCm - heightCm) / Math.max(widthCm, heightCm) < 0.05) return 'square';
  return widthCm > heightCm ? 'horizontal' : 'vertical';
}

export type RefinementResult = {
  id: string;
  imageBlobId: string;
  widthCm: number;
  heightCm: number;
  provider?: string;
  createdAt: number;
};

/**
 * Produce one refined image from a source turn's image + an instruction. The
 * blob is uploaded before returning, so the caller only needs to record the
 * turn metadata.
 */
export async function generateRefinement(args: {
  sourceBlobId: string;
  instruction: string;
  style?: string;
  widthCm: number;
  heightCm: number;
  /** The source tile's own recipe, so a refine doesn't reinvent it. */
  fill?: FlashConstraints['fill'];
  composition?: FlashConstraints['composition'];
  tone?: FlashConstraints['tone'];
  subject?: FlashConstraints['subject'];
}, opts?: FlashGenOpts): Promise<RefinementResult> {
  const source = await loadImageBlob(args.sourceBlobId);
  if (!source) throw new Error('source image not found');
  const flattened = await flattenOnWhite(source);

  const style = args.style ?? 'Fine line';
  // Carry the SOURCE piece's own recipe wherever the caller knows it. These
  // used to be hardcoded neutral defaults on the theory that "the edits
  // endpoint only reads style + dimensions" — but buildRefinePrompt now branches
  // on fill to decide whether to preserve greywash/stippling or keep the piece
  // flat, so fabricating 'outline+greywash' for a Blackwork source told the
  // model to invent shading the original never had. The tile stores all four
  // (libraryStore.LibraryTile); pass them through.
  const constraints: FlashConstraints = {
    widthCm: args.widthCm,
    heightCm: args.heightCm,
    orientation: orientationFor(args.widthCm, args.heightCm),
    fill: args.fill ?? 'outline+greywash',
    background: 'transparent',
    composition: args.composition ?? 'centered',
    tone: args.tone ?? 'neutral',
    subject: args.subject ?? 'auto',
  };

  const prompt = buildRefinePrompt({ instruction: args.instruction, style, constraints });

  const out = await getProvider().generateFlash(
    {
      prompt,
      style,
      motifs: [],
      constraints,
      references: [flattened],
      variants: 1,
      mode: 'photo',
      // Advisory for gpt-image-1 edits (ignored); high so fal img2img stays close.
      strength: 0.85,
    },
    // Threads the refine job's AbortController into the in-flight request so
    // cancelling from the RunChip actually stops the network call.
    opts,
  );
  if (out.length === 0) throw new Error('no image returned');

  const r = out[0];
  await putFlashBlob(r.id, r.imageBlob);
  return {
    id: r.id,
    imageBlobId: r.id,
    widthCm: r.widthCm,
    heightCm: r.heightCm,
    provider: r.provider,
    createdAt: r.createdAt,
  };
}
