// OpenAI image generation adapter (server-side).
// Defaults to gpt-image-2; gpt-image-1 shuts down 2026-10-23. Model and render
// quality are both env-overridable, and quality can also be raised per request.

import type { ServerGenRequest, ServerGenResult, ImageQuality } from '../types.js';
import { describeReferences, withReferenceEnrichment } from '../vision.js';

/**
 * Which model, and how hard it renders.
 *
 * gpt-image-1 is deprecated with a shutdown date of 2026-10-23, so the default
 * is its named successor. Both are overridable because the next deprecation is
 * a matter of time, and a model id should never require a code change.
 *
 * Quality defaults to 'low' on the strength of the bake-off in
 * scripts/bakeoff (run 2026-07-26, six cases x four candidates):
 *
 *   gpt-image-2          avg 44.7s, PEAK 53.4s, ink 47%, bg 87%
 *   gpt-image-2 'low'    avg 20.1s, peak 28.7s, ink 48%, bg 86%
 *
 * Identical output on both measures, 2.2x faster — and the default quality
 * peaked within five seconds of the client's 58s abort (lib/ai/providers/
 * server.ts) and Vercel's 60s maxDuration. That is a coin flip on every slow
 * request, and it fails as an opaque timeout rather than an error worth
 * reading. 'low' is the honest default; OPENAI_IMAGE_QUALITY or a per-request
 * `quality` raises it when you're re-rendering a chosen piece properly.
 */
const model = () => process.env.OPENAI_IMAGE_MODEL?.trim() || 'gpt-image-2';

const defaultQuality = (): ImageQuality => {
  const raw = process.env.OPENAI_IMAGE_QUALITY?.trim();
  return raw === 'medium' || raw === 'high' || raw === 'low' ? raw : 'low';
};

type OpenAIImageSize = '1024x1024' | '1024x1536' | '1536x1024' | 'auto';

const pickSize = (widthCm: number, heightCm: number): OpenAIImageSize => {
  const ratio = widthCm / heightCm;
  if (ratio < 0.85) return '1024x1536';
  if (ratio > 1.18) return '1536x1024';
  return '1024x1024';
};

/** width / height of each canvas the image endpoints will actually produce. */
const SIZE_ASPECT: Record<Exclude<OpenAIImageSize, 'auto'>, number> = {
  '1024x1024': 1,
  '1024x1536': 1024 / 1536,
  '1536x1024': 1536 / 1024,
};

/**
 * The real-world size of what we ACTUALLY generated.
 *
 * These models offer three canvases (1:1, 2:3, 3:2), so most requested shapes
 * are unbuildable — "long wrap · 8 × 28" (0.29) comes back as a 2:3 image
 * (0.67). Echoing the requested cm back meant the tile claimed a shape the
 * pixels didn't have, and Arm3D then stretched those pixels to fill it: every
 * wrapping piece was squashed by ~2.3x on the arm.
 *
 * Correct the cm to the aspect we got, anchored on whichever side the user
 * asked to be longer, so the piece keeps its intended reach along the arm and
 * only the other dimension gives. The result is a tile whose stated size is
 * the truth, which also means no downstream stretch.
 */
const actualSize = (
  size: OpenAIImageSize,
  widthCm: number,
  heightCm: number,
): { widthCm: number; heightCm: number } => {
  if (size === 'auto') return { widthCm, heightCm };
  const aspect = SIZE_ASPECT[size];
  const round = (n: number) => Math.round(n * 10) / 10;
  return widthCm >= heightCm
    ? { widthCm: round(widthCm), heightCm: round(widthCm / aspect) }
    : { widthCm: round(heightCm * aspect), heightCm: round(heightCm) };
};

export async function generateWithOpenAI(
  req: ServerGenRequest,
  apiKey: string,
): Promise<ServerGenResult[]> {
  const size = pickSize(req.widthCm, req.heightCm);
  // gpt-image-1 has aggressive per-minute org limits (especially Tier 1). We
  // cap at OPENAI_MAX_VARIANTS (default 1) so the UI doesn't 429. Click
  // generate again for more variants.
  const maxN = Math.max(
    1,
    Number(process.env.OPENAI_MAX_VARIANTS ?? 1),
  );

  // Vision enrichment: when the user attached reference images, ask
  // gpt-4o-mini to describe each one and weave the descriptions into the
  // prompt. gpt-image-1 has no native image conditioning, so this is how
  // references actually influence the output.
  let prompt = req.prompt;
  if (req.references && req.references.length > 0) {
    const descriptions = await describeReferences(req.references, apiKey);
    prompt = withReferenceEnrichment(prompt, descriptions);
  }

  const body: Record<string, unknown> = {
    model: model(),
    prompt,
    n: Math.min(req.variants ?? maxN, maxN),
    size,
    // gpt-image-2 REJECTS this outright ("Transparent background is not
    // supported for this model", 400) while gpt-image-1 needs it. Rather than
    // hardcode which models support what — a fact with a short shelf life —
    // ask, and drop it on the specific rejection below. The server keys
    // backgrounds itself now (server/imaging.ts), so losing it costs nothing.
    background: 'transparent',
    output_format: 'png',
    quality: req.quality ?? defaultQuality(),
  };

  const post = () =>
    fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    });

  let res = await post();
  if (!res.ok && 'background' in body) {
    const text = await res.clone().text();
    if (/background/i.test(text) && /not supported|invalid_value/i.test(text)) {
      delete body.background;
      res = await post();
    }
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`openai: ${res.status} ${res.statusText} — ${text.slice(0, 240)}`);
  }

  const json = (await res.json()) as {
    data: Array<{ b64_json?: string; url?: string }>;
  };

  const dims = actualSize(size, req.widthCm, req.heightCm);

  return json.data.map((d, i) => {
    if (!d.b64_json) {
      throw new Error(`openai: image ${i} missing b64_json`);
    }
    return {
      id: `oai_${Date.now()}_${i}`,
      pngBase64: d.b64_json,
      ...dims,
      // Return the ENRICHED prompt (with reference descriptions) so the
      // library tile records exactly what produced the image.
      prompt,
      provider: 'openai' as const,
      createdAt: Date.now(),
    };
  });
}

// --- Photo → linework via the image-conditioned EDITS endpoint ---------------
// Unlike generations, /v1/images/edits does REAL image
// conditioning: the source photo (references[0]) is sent as the `image` and
// transformed per the linework prompt. Edits ignores high `n` and has NO seed
// param, so we always send n=1 and never thread req.seed here.

/** Decode a `data:<mime>;base64,<…>` URL into bytes + mime type. */
function decodeDataUrl(dataUrl: string): { buffer: Buffer; mime: string } {
  const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
  if (!match) {
    throw new Error('openai edits: source image must be a base64 data URL');
  }
  return { buffer: Buffer.from(match[2], 'base64'), mime: match[1] };
}

function extForMime(mime: string): string {
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
  return 'png';
}

export async function generateWithOpenAIEdit(
  req: ServerGenRequest,
  apiKey: string,
): Promise<ServerGenResult[]> {
  const source = req.references?.[0];
  if (!source) {
    throw new Error('photo mode requires a source image');
  }

  // pickSize can return 'auto'; the edits endpoint wants a concrete size, so
  // fall back to a square frame in that case.
  const picked = pickSize(req.widthCm, req.heightCm);
  const size = picked === 'auto' ? '1024x1024' : picked;
  // Edits is slower than generations.
  // Same default and per-request override as generations; OPENAI_EDIT_QUALITY
  // still wins if set, since the edits path has its own latency profile.
  const quality = process.env.OPENAI_EDIT_QUALITY?.trim() || req.quality || defaultQuality();
  const { buffer, mime } = decodeDataUrl(source);

  // Multipart form per the edits API: model + image file + prompt + size + quality.
  const form = new FormData();
  form.append('model', model());
  form.append('image', new Blob([buffer], { type: mime }), `source.${extForMime(mime)}`);
  form.append('prompt', req.prompt);
  form.append('size', size);
  form.append('quality', quality);
  form.append('n', '1');

  const res = await fetch('https://api.openai.com/v1/images/edits', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`openai edits: ${res.status} ${res.statusText} — ${text.slice(0, 240)}`);
  }

  const json = (await res.json()) as {
    data: Array<{ b64_json?: string; url?: string }>;
  };

  return json.data.map((d, i) => {
    if (!d.b64_json) {
      throw new Error(`openai edits: image ${i} missing b64_json (expected for gpt-image-1)`);
    }
    return {
      id: `oai_edit_${Date.now()}_${i}`,
      pngBase64: d.b64_json,
      // Same aspect correction as generations — the edits endpoint is bound to
      // the same three canvases, so the requested cm are just as unbuildable.
      ...actualSize(size, req.widthCm, req.heightCm),
      prompt: req.prompt,
      provider: 'openai' as const,
      createdAt: Date.now(),
    };
  });
}
