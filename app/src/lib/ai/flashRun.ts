// Store-driven flash generation runner — CreatePanel's old serial variant
// loop, lifted out of component state so a run survives route changes (the
// component's screen unmounts on every bottom-nav tap). The run reports to
// genJobsStore (progress banner + RunChip + double-spend gate) and checks
// cancelRequested between variants, threading its AbortController into the
// in-flight /api/generate fetch so "stop" actually stops the network call.
//
// Everything the loop writes (putFlashBlob + libraryStore.addTile) was
// already durable, so partial results survive a cancel by construction.

import { getProvider } from '.';
import { buildPrompt } from './prompt';
import type { FlashConstraints, FlashGenRequest } from './types';
import { putFlashBlob } from '../storage/flashStore';
import { useLibraryStore } from '../../stores/libraryStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { toast } from '../../stores/toastStore';
import { genJobs, isCancelRequested, useGenJobsStore } from '../../stores/genJobsStore';
import { humanize } from '../errorMap';
import { navigate } from '../router';

// The one shared swatch palette (same literal every surface uses).
export const PALETTE = ['#e7563a', '#6e8fd9', '#4ea672', '#d4a24a', '#b06ad9', '#3aa8c8'];

export type StartFlashRunInput = {
  mode: 'text' | 'photo';
  userPrompt: string;
  fullPrompt: string;
  style: string;
  motifs: string[];
  constraints: FlashConstraints;
  /** Photo mode: [source photo]. Text mode: vibe references. */
  references: Blob[];
  /** Already resolved by the caller (photo mode is always 1). */
  variants: number;
  strength?: number;
};

/**
 * Kick off a flash run as a background job. Returns the job id — or the
 * ALREADY-RUNNING flash job's id if one exists (the double-spend gate lives
 * here at the source, not just in the button's disabled flag).
 */
export function startFlashRun(input: StartFlashRunInput): string {
  const running = useGenJobsStore
    .getState()
    .jobs.find((j) => j.kind === 'flash' && j.status === 'running');
  if (running) return running.id;

  const count = Math.max(1, input.variants);
  const controller = new AbortController();
  const id = genJobs.start({
    kind: 'flash',
    // Variants are generated one at a time (see the top-up loop below), so a
    // six-variant run is minutes, not "under a minute". Don't promise a time
    // the slowest provider can't keep.
    label: `generating ${count} variant${count === 1 ? '' : 's'}${
      count > 1 ? ' — one at a time, this takes a few minutes' : ''
    }`,
    total: count,
    meta: { route: 'pieces' },
    controller,
  });
  void run(id, controller, input, count);
  return id;
}

async function run(
  jobId: string,
  controller: AbortController,
  input: StartFlashRunInput,
  count: number,
): Promise<void> {
  const isPhoto = input.mode === 'photo';
  const req: FlashGenRequest = {
    prompt: input.fullPrompt,
    style: input.style,
    motifs: input.motifs,
    constraints: input.constraints,
    references: input.references,
    variants: count,
    mode: input.mode,
    strength: isPhoto ? input.strength : undefined,
    // The seed input died with the old Flash form; requests are always
    // unseeded now (gpt-image-1 ignored it anyway; fal gets random).
    seed: undefined,
  };
  // Tag photo-derived tiles so it's clear where they came from.
  const tilePrompt = isPhoto ? input.userPrompt.trim() || 'photo → linework' : input.userPrompt;

  let saved = 0;
  try {
    const provider = getProvider();
    const displayName = useSettingsStore.getState().displayName;
    const addTile = useLibraryStore.getState().addTile;

    // gpt-image-1 is capped server-side to OPENAI_MAX_VARIANTS (default 1)
    // per request, so asking for N quietly returned ONE image while the grid
    // showed N skeletons. Top up instead: ask for what's still missing, and
    // stop as soon as a call comes back empty (filtered/exhausted) so this
    // can't spin. A provider that honours the full count still finishes in a
    // single pass. Each image is saved and counted off the skeletons AS IT
    // LANDS. Mirrors generateFromSpec in lib/ai/assistantClient.ts.
    let firstError: string | null = null;
    let sawAny = false;

    while (saved < count && !isCancelRequested(jobId)) {
      // Per-variant prompt: without this, N variants are byte-identical
      // requests and come back near-identical (there is no seed to vary).
      const perVariantPrompt =
        isPhoto || count === 1
          ? input.fullPrompt
          : buildPrompt({
              text: input.userPrompt,
              style: input.style,
              motifs: input.motifs,
              constraints: input.constraints,
              variant: { index: saved, total: count },
            });
      const out = await provider.generateFlash(
        { ...req, prompt: perVariantPrompt, variants: count - saved },
        { signal: controller.signal },
      );
      if (out.length === 0) break;
      sawAny = true;

      for (const r of out) {
        if (saved >= count) break;
        const i = saved;
        try {
          await putFlashBlob(r.id, r.imageBlob);
          addTile({
            id: r.id,
            imageBlobId: r.id,
            widthCm: r.widthCm,
            heightCm: r.heightCm,
            swatch: PALETTE[i % PALETTE.length],
            prompt: tilePrompt,
            fullPrompt: input.fullPrompt,
            style: input.style,
            motifs: input.motifs,
            orientation: input.constraints.orientation,
            fill: input.constraints.fill,
            composition: input.constraints.composition,
            tone: input.constraints.tone,
            subject: input.constraints.subject,
            // Generation inputs, so the tile is a complete, reproducible
            // recipe. strength only applies to photo→linework.
            mode: input.mode,
            strength: isPhoto ? input.strength : undefined,
            seed: undefined,
            provider: r.provider,
            authorName: displayName.trim() || undefined,
            favorited: false,
            createdAt: r.createdAt,
          });
          saved++;
          // Retire one skeleton per landed image; the banner keeps counting
          // so a slow run still reads as progress.
          if (saved < count) {
            genJobs.progress(jobId, {
              done: saved,
              label: `generated ${saved} of ${count} — still working`,
            });
          }
        } catch (err) {
          firstError ??= err instanceof Error ? err.message : String(err);
          // A failed save still consumed its slot; without this the loop
          // would re-request forever trying to reach `count`.
          saved++;
        }
      }
    }

    if (isCancelRequested(jobId)) {
      // Partial results are already in the library — say so.
      if (saved > 0) toast.info(`stopped — kept ${saved} of ${count}`);
      return;
    }

    // A provider can resolve with zero images (empty/filtered response). Treat
    // that as an error rather than ending in idle with no tiles and no
    // message, which reads as "I clicked generate and nothing happened".
    if (!sawAny) {
      genJobs.fail(jobId, 'no images came back — try again');
      toast.error('no images came back — try again');
      return;
    }

    if (firstError) {
      // humanize: provider/network errors surface as plain copy, not raw
      // server strings (lib/errorMap).
      genJobs.fail(jobId, `partial save: ${humanize(firstError)}`);
      toast.error(`partial save: ${humanize(firstError)}`);
    } else {
      genJobs.progress(jobId, { done: saved });
      genJobs.finish(jobId, { label: `${saved} ready` });
      // A slow run usually finishes while the user is elsewhere (the create
      // sheet closes on mobile the moment generate is tapped) — announce it
      // and offer a jump to the results. Newest tiles render first, so the
      // first card in the grid is this run.
      toast.action(
        'success',
        saved === 1 ? 'your piece is ready' : `${saved} variants ready`,
        'view',
        () => {
          navigate('pieces');
          requestAnimationFrame(() => {
            document
              .querySelector('[data-testid="zoom-flash"]')
              ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
        },
      );
    }
  } catch (err) {
    // An aborted fetch rejects — if the user asked for the stop, that's a
    // clean cancel, not a failure.
    if (isCancelRequested(jobId)) {
      if (saved > 0) toast.info(`stopped — kept ${saved} of ${count}`);
      return;
    }
    const message = humanize(err instanceof Error ? err.message : String(err));
    genJobs.fail(jobId, message);
    toast.error(message);
  }
}
