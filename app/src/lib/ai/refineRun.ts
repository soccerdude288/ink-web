// Store-driven refine runner — RefineThreadModal's old send loop, lifted out
// of component state so a run survives the modal closing (the modal is an
// app-root overlay the user dismisses constantly; a 20–60s generation must
// not die, or silently swallow its failure, with it). Mirrors flashRun.ts:
// the run reports to genJobsStore (RunChip + cancel), records its pending /
// error state per-thread in refineUiStore (so reopening the modal shows
// current progress, and a failure that lands while it's closed surfaces on
// reopen), and threads its AbortController into the in-flight request so
// "stop" actually stops the network call.

import { generateRefinement } from './refine';
import { PALETTE } from './flashRun';
import { useRefineStore, type RefineTurn } from '../../stores/refineStore';
import { useLibraryStore } from '../../stores/libraryStore';
import { useRefineUiStore } from '../../stores/refineUiStore';
import { genJobs, isCancelRequested, useGenJobsStore } from '../../stores/genJobsStore';
import { toast } from '../../stores/toastStore';
import { humanize } from '../errorMap';

export type StartRefineRunInput = {
  threadId: string;
  /** The turn the refinement branches from (its image is the edit source). */
  source: RefineTurn;
  instruction: string;
};

/**
 * Kick off one refinement as a background job. Returns the job id, or null
 * when nothing started (blank instruction, or a refine run already in flight
 * — one at a time, same double-spend gate as flash/sleeve runs).
 */
export function startRefineRun(input: StartRefineRunInput): string | null {
  const text = input.instruction.trim();
  if (!text) return null;

  const running = useGenJobsStore
    .getState()
    .jobs.find((j) => j.kind === 'refine' && j.status === 'running');
  if (running) {
    toast.info('a refinement is already running — one at a time');
    return null;
  }

  const controller = new AbortController();
  const jobId = genJobs.start({
    kind: 'refine',
    label: `refining — “${text.length > 40 ? `${text.slice(0, 39)}…` : text}”`,
    total: 1,
    // Refine threads are seeded from library tiles, so pieces is the closest
    // owning surface for the chip's error/ready taps.
    meta: { route: 'pieces' },
    controller,
  });
  const ui = useRefineUiStore.getState();
  ui.setInflight(input.threadId, { jobId, instruction: text, sourceTurnId: input.source.id });
  ui.setError(input.threadId, null);
  void run(jobId, controller, input.threadId, input.source, text);
  return jobId;
}

async function run(
  jobId: string,
  controller: AbortController,
  threadId: string,
  source: RefineTurn,
  text: string,
): Promise<void> {
  // The seed tile's own recipe, read at run time (not closed over from the
  // modal — it may have unmounted). Undefined when the tile has since been
  // deleted; generateRefinement falls back to neutral defaults.
  const thread = useRefineStore.getState().threads.find((t) => t.id === threadId);
  const seedTile = thread
    ? useLibraryStore.getState().tiles.find((t) => t.id === thread.seedTileId)
    : undefined;

  try {
    const res = await generateRefinement(
      {
        sourceBlobId: source.imageBlobId,
        instruction: text,
        style: source.style,
        widthCm: source.widthCm,
        heightCm: source.heightCm,
        fill: seedTile?.fill,
        composition: seedTile?.composition,
        tone: seedTile?.tone,
        subject: seedTile?.subject,
      },
      { signal: controller.signal },
    );

    // Thread deleted mid-run? controller.signal only guards the provider
    // fetch, so a delete (⋯ menu, or the seed tile going away) that lands
    // after the response resolves would otherwise record a turn onto the
    // removed thread — a persisted, synced orphan that permanently re-pins
    // its blob in scheduleBlobGc's keep set. Drop the result instead:
    // nothing references the uploaded blob, so GC collects it. Settle the
    // job and UI handle here too: deleteRefineThread cancels the job, but a
    // remote delete adopted by stateSync removes the thread via raw setState
    // — without this the chip would spin forever and the one-run-at-a-time
    // gate would block every future refinement.
    if (!useRefineStore.getState().threads.some((t) => t.id === threadId)) {
      useRefineUiStore.getState().setInflight(threadId, null);
      if (!isCancelRequested(jobId)) genJobs.cancel(jobId);
      return;
    }

    // The blob is already uploaded — record the turn even if a cancel landed
    // in the tiny window after the request resolved (the image is paid for
    // and durable; dropping it would just orphan the blob). finish() has a
    // running-only guard, so a cancelled job stays cancelled either way.
    const turnCount = useRefineStore
      .getState()
      .turns.filter((t) => t.threadId === threadId).length;
    useRefineStore.getState().addTurn({
      id: res.id,
      threadId,
      parentId: source.id,
      instruction: text,
      imageBlobId: res.imageBlobId,
      widthCm: res.widthCm,
      heightCm: res.heightCm,
      swatch: PALETTE[turnCount % PALETTE.length],
      style: source.style,
      provider: res.provider,
      createdAt: res.createdAt,
    });
    useRefineUiStore.getState().setInflight(threadId, null);
    if (isCancelRequested(jobId)) return; // stopped at the wire — keep quiet
    genJobs.finish(jobId, { label: 'refinement ready' });
    // The modal is the owning surface, and it's not a route — when it's open
    // the new turn just appeared in front of the user; when it's closed,
    // offer the jump back into the conversation.
    if (useRefineUiStore.getState().openThreadId !== threadId) {
      toast.action('success', 'refinement ready', 'view', () => {
        useRefineUiStore.getState().open(threadId);
      });
    }
  } catch (err) {
    const ui = useRefineUiStore.getState();
    ui.setInflight(threadId, null);
    // A delete mid-run removes the thread AND forgets its UI state — writing
    // a draft or error for it here would resurrect a per-thread entry for a
    // conversation that no longer exists.
    const alive = useRefineStore.getState().threads.some((t) => t.id === threadId);
    // Don't lose what the user asked for — a failed (or stopped) refinement
    // puts the instruction back in the composer draft so they can retry
    // without retyping. Never clobbers anything they typed since.
    if (alive && !(ui.drafts[threadId] ?? '').trim()) ui.setDraft(threadId, text);
    // An aborted fetch rejects — if the user asked for the stop, that's a
    // clean cancel, not a failure.
    if (isCancelRequested(jobId)) return;
    const message = humanize(err instanceof Error ? err.message : String(err));
    genJobs.fail(jobId, message);
    // Per-thread error state: surfaces inside the modal on reopen even if
    // the failure landed while it was closed (the chip shows it meanwhile).
    if (alive) ui.setError(threadId, message);
  }
}
