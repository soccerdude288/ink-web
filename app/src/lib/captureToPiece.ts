// Convert a saved capture photo into a linework library piece and place it on
// the active draft — the one-tap path behind the capture action sheet's "make
// it a piece on your arm".
//
// This deliberately reuses the EXISTING photo→linework pipeline exactly as
// Pieces/CreatePanel drives it in photo mode: same provider client
// (getProvider().generateFlash with mode:'photo', the source photo as
// references[0], variants:1), same prompt builder, same tile-creation fields,
// same blob upload via putFlashBlob, same placement via placeTileOnArm. No
// new generation surface — a capture just skips the form.

import { getBlob } from './blobs';
import { getProvider } from './ai';
import { buildLineworkPrompt } from './ai/prompt';
import { sizePresetByKey } from './ai/flashOptions';
import type { FlashGenRequest } from './ai/types';
import { putFlashBlob } from './storage/flashStore';
import { useLibraryStore, type LibraryTile } from '../stores/libraryStore';
import { useSettingsStore } from '../stores/settingsStore';
import { placeTileOnArm } from '../components/PieceSheet';
import { PALETTE } from '../screens/Pieces/CreatePanel';
import { toast } from '../stores/toastStore';
import { genJobs, isCancelRequested, useGenJobsStore } from '../stores/genJobsStore';
import { navigate } from './router';

// CreatePanel's photo-mode defaults, mirrored. Style drives line character;
// strength matches STRENGTH_DEFAULT (leans high so the linework stays faithful
// to the source photo's shapes). The size is the square 10×10cm preset — a
// capture has no size intent yet, and square distorts an unknown aspect least;
// the user resizes on the arm anyway.
const STYLE = 'Fine line';
const STRENGTH = 0.85;
const SIZE_KEY = 'square';

/**
 * getBlob(blobKey) → photo→linework generation → save as a library tile →
 * place on the active draft → jump to the studio.
 *
 * Progress/failure surface as toasts here (both the mobile sheet and the
 * desktop button row call this, so the feedback lives with the work). Returns
 * true on success so callers can keep their sheet open for a retry on failure.
 */
export async function convertCaptureToPiece(blobKey: string): Promise<boolean> {
  // Registered as a background job (stores/genJobsStore.ts): a 10-30s paid
  // conversion keeps a visible, cancellable presence on the RunChip even if
  // the user wanders off the capture screen mid-run.
  const running = useGenJobsStore
    .getState()
    .jobs.find((j) => j.kind === 'capture' && j.status === 'running');
  if (running) return false;
  const controller = new AbortController();
  const jobId = genJobs.start({
    kind: 'capture',
    label: 'converting photo to linework',
    total: 1,
    meta: { route: 'capture' },
    controller,
  });
  toast.info('converting to linework…');
  try {
    const source = await getBlob(blobKey);
    if (!source) {
      throw new Error('could not load the photo — it may still be uploading');
    }

    const preset = sizePresetByKey(SIZE_KEY);
    const constraints: FlashGenRequest['constraints'] = {
      widthCm: preset.widthCm,
      heightCm: preset.heightCm,
      orientation: preset.orientation,
      fill: 'outline+greywash',
      background: 'transparent',
      composition: 'centered',
      tone: 'neutral',
      subject: 'auto',
    };
    const fullPrompt = buildLineworkPrompt({ text: '', style: STYLE, constraints });

    // Provider = the server's health default: the ServerProvider POSTs no
    // provider override, so /api/generate picks its configured default.
    const out = await getProvider().generateFlash(
      {
        prompt: fullPrompt,
        style: STYLE,
        motifs: [],
        constraints,
        references: [source],
        variants: 1,
        mode: 'photo',
        strength: STRENGTH,
        seed: undefined,
      },
      { signal: controller.signal },
    );
    const r = out[0];
    // Zero images back reads as "nothing happened" without this (same guard as
    // CreatePanel.runGenerate).
    if (!r) throw new Error('no images came back — try again');

    // Upload first so the tile is resolvable on any device before it exists.
    await putFlashBlob(r.id, r.imageBlob);
    const displayName = useSettingsStore.getState().displayName;
    const tile: LibraryTile = {
      id: r.id,
      imageBlobId: r.id,
      widthCm: r.widthCm,
      heightCm: r.heightCm,
      swatch: PALETTE[0],
      // Tag photo-derived tiles so it's clear where they came from — same
      // label CreatePanel stamps when photo mode runs without extra direction.
      prompt: 'photo → linework',
      fullPrompt,
      style: STYLE,
      motifs: [],
      orientation: constraints.orientation,
      fill: constraints.fill,
      composition: 'centered',
      tone: 'neutral',
      subject: 'auto',
      mode: 'photo',
      strength: STRENGTH,
      seed: undefined,
      provider: r.provider,
      authorName: displayName.trim() || undefined,
      favorited: false,
      createdAt: r.createdAt,
    };
    useLibraryStore.getState().addTile(tile);

    // Place on the ACTIVE draft — designStore IS the active draft's view, so
    // the shared placement helper needs no draft awareness here.
    placeTileOnArm(tile);
    // finish() before navigate: if the user is still on capture the chip
    // auto-dismisses (the navigation IS the payoff); if they wandered off, the
    // "1 ready →" chip brings them back.
    genJobs.progress(jobId, { done: 1 });
    genJobs.finish(jobId, { label: '1 ready' });
    navigate('studio');
    return true;
  } catch (err) {
    if (isCancelRequested(jobId)) return false; // user stopped it — not an error
    const message = err instanceof Error ? err.message : String(err);
    genJobs.fail(jobId, message);
    toast.error(message);
    return false;
  }
}
