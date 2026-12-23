// What we're comparing, and how to call it.
//
// Adding a provider is meant to be a new `run` function plus entries in
// CANDIDATES — nothing else in the harness knows about OpenAI specifically.
// fal and Replicate slot in here once their keys exist; the runner, the
// scoring sheet and the case list are all provider-agnostic.

/**
 * 'text'      — prompt only.
 * 'photo'     — the source image is CONDITIONED on via the edits endpoint.
 * 'reference' — the app's real text-mode reference path: the image is described
 *               by gpt-4o-mini and that SENTENCE is spliced into a text prompt.
 *               The pixels never reach the image model. Kept as its own mode
 *               precisely so the two can be compared side by side.
 */
export type GenMode = 'text' | 'photo' | 'reference';

export type RunCtx = {
  /** Fully-built prompt, straight from the app's own prompt builders. */
  prompt: string;
  /** Requested real-world size — drives the aspect the adapter asks for. */
  widthCm: number;
  heightCm: number;
  /** Source photo bytes, photo mode only. */
  source?: { buffer: Buffer; mime: string };
};

export type RunResult = {
  png: Buffer;
  ms: number;
  /** Whatever the provider reports — token counts, etc. Shape varies. */
  usage?: unknown;
};

export type Candidate = {
  /** Short slug; becomes the output filename and the sheet column header. */
  id: string;
  label: string;
  modes: GenMode[];
  /** One line on why this one is in the run. */
  rationale: string;
  run: (ctx: RunCtx, mode: GenMode) => Promise<RunResult>;
};

type OpenAISize = '1024x1024' | '1024x1536' | '1536x1024';

const pickSize = (widthCm: number, heightCm: number): OpenAISize => {
  const ratio = widthCm / heightCm;
  if (ratio < 0.85) return '1024x1536';
  if (ratio > 1.18) return '1536x1024';
  return '1024x1024';
};

function requireKey(): string {
  const k = process.env.OPENAI_API_KEY?.trim();
  if (!k) throw new Error('OPENAI_API_KEY not set (the runner loads app/.env)');
  return k;
}

/**
 * One OpenAI image model, both paths.
 *
 * `transparent` is a per-candidate flag on purpose: gpt-image-1 supports
 * `background: 'transparent'` and the app relies on it, but that is exactly
 * the sort of parameter that moves between model generations. Testing a
 * candidate with and without it is a legitimate comparison, so it's a knob
 * rather than a constant.
 */
function openaiCandidate(opts: {
  id: string;
  model: string;
  label: string;
  rationale: string;
  quality?: string;
  transparent?: boolean;
  modes?: GenMode[];
}): Candidate {
  const { model, quality = 'medium', transparent = true } = opts;
  return {
    id: opts.id,
    label: opts.label,
    rationale: opts.rationale,
    modes: opts.modes ?? ['text', 'photo', 'reference'],
    async run(ctx, mode) {
      const key = requireKey();
      const size = pickSize(ctx.widthCm, ctx.heightCm);
      const started = Date.now();

      // 'reference' is a text generation whose prompt was already enriched
      // upstream (see cases.ts) — from here it is indistinguishable from
      // 'text', which is exactly the point being demonstrated.
      if (mode === 'photo') {
        if (!ctx.source) throw new Error('photo mode needs a source image');
        const form = new FormData();
        form.append('model', model);
        form.append(
          'image',
          new Blob([new Uint8Array(ctx.source.buffer)], { type: ctx.source.mime }),
          `source.${ctx.source.mime.includes('png') ? 'png' : 'jpg'}`,
        );
        form.append('prompt', ctx.prompt);
        form.append('size', size);
        form.append('quality', quality);
        form.append('n', '1');
        const res = await fetch('https://api.openai.com/v1/images/edits', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}` },
          body: form,
        });
        if (!res.ok) throw new Error(`${model} edits ${res.status}: ${(await res.text()).slice(0, 300)}`);
        const json = (await res.json()) as { data: Array<{ b64_json?: string }>; usage?: unknown };
        const b64 = json.data?.[0]?.b64_json;
        if (!b64) throw new Error(`${model} edits: no b64_json in response`);
        return { png: Buffer.from(b64, 'base64'), ms: Date.now() - started, usage: json.usage };
      }

      const body: Record<string, unknown> = {
        model,
        prompt: ctx.prompt,
        n: 1,
        size,
        output_format: 'png',
        quality,
      };
      if (transparent) body.background = 'transparent';

      const post = () =>
        fetch('https://api.openai.com/v1/images/generations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body: JSON.stringify(body),
        });

      let res = await post();
      // gpt-image-2 rejects background:'transparent' outright ("Transparent
      // background is not supported for this model"). Rather than encoding
      // which models support it — a fact that will keep changing — drop the
      // parameter and retry once. A rejected request costs nothing, and this
      // way the candidate list never has to be kept in sync with the API.
      let droppedTransparency = false;
      if (!res.ok && transparent) {
        const text = await res.clone().text();
        if (/background/i.test(text) && /not supported|invalid_value/i.test(text)) {
          delete body.background;
          droppedTransparency = true;
          res = await post();
        }
      }

      if (!res.ok) throw new Error(`${model} ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const json = (await res.json()) as { data: Array<{ b64_json?: string }>; usage?: unknown };
      const b64 = json.data?.[0]?.b64_json;
      if (!b64) throw new Error(`${model}: no b64_json in response`);
      return {
        png: Buffer.from(b64, 'base64'),
        ms: Date.now() - started,
        usage: droppedTransparency ? { ...(json.usage as object), note: 'transparency unsupported — retried opaque' } : json.usage,
      };
    },
  };
}

export const CANDIDATES: Candidate[] = [
  openaiCandidate({
    id: 'gpt-image-1',
    model: 'gpt-image-1',
    label: 'gpt-image-1 (today)',
    rationale: 'The control. What the app ships right now — shuts down 2026-10-23.',
  }),
  openaiCandidate({
    id: 'gpt-image-2',
    model: 'gpt-image-2',
    label: 'gpt-image-2',
    rationale: 'The named successor in the deprecation notice; the default migration target.',
  }),
  openaiCandidate({
    id: 'gpt-image-2-low',
    model: 'gpt-image-2',
    quality: 'low',
    label: 'gpt-image-2 · quality=low',
    rationale:
      "Latency insurance. gpt-image-2's median sits near the app's 58s client abort, so check whether low is fast enough AND good enough for linework.",
  }),
  openaiCandidate({
    id: 'gpt-image-1.5',
    model: 'gpt-image-1.5',
    label: 'gpt-image-1.5',
    rationale: 'Cheaper tier, still current. Worth knowing if it holds line quality.',
  }),
];

export const byId = (id: string) => CANDIDATES.find((c) => c.id === id);
