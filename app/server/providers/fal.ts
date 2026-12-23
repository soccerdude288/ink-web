// fal.ai server-side adapter — uses the same @fal-ai/client SDK that we had on
// the browser, but now the key lives in process.env and never touches the
// frontend. Same fal-ai/flux/schnell model as before for cheap fast iteration.

import { fal } from '@fal-ai/client';
import type { ServerGenRequest, ServerGenResult } from '../types.js';

type FalImageSize =
  | 'square_hd'
  | 'square'
  | 'portrait_4_3'
  | 'portrait_16_9'
  | 'landscape_4_3'
  | 'landscape_16_9';

const pickSize = (widthCm: number, heightCm: number): FalImageSize => {
  const r = widthCm / heightCm;
  if (r < 0.7) return 'portrait_16_9';
  if (r < 0.95) return 'portrait_4_3';
  if (r > 1.43) return 'landscape_16_9';
  if (r > 1.05) return 'landscape_4_3';
  return 'square_hd';
};

export async function generateWithFal(
  req: ServerGenRequest,
  apiKey: string,
): Promise<ServerGenResult[]> {
  fal.config({ credentials: apiKey });

  // Photo → linework: route to img2img instead of text→image.
  if (req.mode === 'photo') {
    return generateWithFalImg2Img(req);
  }

  const result = (await fal.subscribe('fal-ai/flux/schnell', {
    input: {
      prompt: req.prompt,
      image_size: pickSize(req.widthCm, req.heightCm),
      num_inference_steps: 4,
      num_images: req.variants ?? 6,
    },
  })) as { data: { images: Array<{ url: string }> } };

  const images = result.data?.images ?? [];

  return Promise.all(
    images.map(async (img, i): Promise<ServerGenResult> => {
      const resp = await fetch(img.url);
      if (!resp.ok) throw new Error(`fal: failed to fetch image ${i}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      return {
        id: `fal_${Date.now()}_${i}`,
        pngBase64: buf.toString('base64'),
        widthCm: req.widthCm,
        heightCm: req.heightCm,
        prompt: req.prompt,
        provider: 'fal' as const,
        createdAt: Date.now(),
      };
    }),
  );
}

// --- Photo → linework via img2img -------------------------------------------
// Best-effort: the dev/test env has NO FAL_KEY, so this path is never exercised
// in tests. flux/dev/image-to-image takes the source photo as image_url plus a
// `strength` knob (higher = closer to the photo). ControlNet-lineart would be
// the ideal future upgrade for geometry fidelity, but its SDK shape is heavier —
// keep this simple and surface any failure as a clear Error.
async function generateWithFalImg2Img(
  req: ServerGenRequest,
): Promise<ServerGenResult[]> {
  const source = req.references?.[0];
  if (!source) {
    throw new Error('photo mode requires a source image');
  }

  try {
    const result = (await fal.subscribe('fal-ai/flux/dev/image-to-image', {
      input: {
        // fal accepts a data URL or a hosted URL for image_url.
        image_url: source,
        prompt: req.prompt,
        strength: req.strength ?? 0.85,
        num_images: 1,
        ...(req.seed != null ? { seed: req.seed } : {}),
      },
    })) as { data: { images: Array<{ url: string }> } };

    const images = result.data?.images ?? [];
    return Promise.all(
      images.map(async (img, i): Promise<ServerGenResult> => {
        const resp = await fetch(img.url);
        if (!resp.ok) throw new Error(`fal img2img: failed to fetch image ${i}`);
        const buf = Buffer.from(await resp.arrayBuffer());
        return {
          id: `fal_edit_${Date.now()}_${i}`,
          pngBase64: buf.toString('base64'),
          widthCm: req.widthCm,
          heightCm: req.heightCm,
          prompt: req.prompt,
          provider: 'fal' as const,
          createdAt: Date.now(),
        };
      }),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`fal img2img: ${message}`, { cause: err });
  }
}
