import {
  test,
  expect,
  createAccount,
  generateSixPieces,
  openPieceSheet,
} from './fixtures';

// Conversational refine: open a thread from a generated tile, send an
// instruction, and get a new turn whose image is the placeholder linework
// (photo-mode edit of the tile's image). Runs entirely on the deterministic
// placeholder provider — no OpenAI/fal keys in the e2e env. The entry point is
// the PieceSheet's "refine" button (the sheet closes itself before the refine
// modal opens — they never stack).

test('refine a generated tile: open thread, send instruction, new turn appears + persists', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await generateSixPieces(page);

  // Open the refine conversation from the first tile's sheet.
  const sheet = await openPieceSheet(page);
  await sheet.getByRole('button', { name: 'refine', exact: true }).click();
  const modal = page.getByTestId('refine-modal');
  await expect(modal).toBeVisible();
  // The seed image is labelled "original".
  await expect(modal.getByText('original')).toBeVisible();

  // Send a refinement instruction.
  const instruction = 'make the leaves bolder';
  await page.getByTestId('refine-composer').fill(instruction);
  await page.getByTestId('refine-send').click();

  // The instruction shows as a chat bubble and a new (refined) turn is added.
  // The new turn exposes a "retry" affordance that the root turn does not.
  await expect(modal.getByText(instruction)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'retry' })).toBeVisible({ timeout: 30_000 });
  // Two images now: original + refined (each <img> mounts once its blob loads).
  await expect(modal.locator('img')).toHaveCount(2, { timeout: 15_000 });

  // Close the modal, let the debounced sync flush, reload, and re-open the same
  // tile's thread — the refinement turn persists (synced through server state).
  await page.getByRole('button', { name: 'close refine' }).click();
  await expect(modal).toBeHidden();
  await page.waitForTimeout(800);
  await page.reload();
  await expect(page.getByText(/pieces · 6/)).toBeVisible({ timeout: 15_000 });

  // The refine button now carries the resume hint ("refine · 1").
  const sheet2 = await openPieceSheet(page);
  await sheet2.getByRole('button', { name: /^refine/ }).click();
  await expect(page.getByTestId('refine-modal')).toBeVisible();
  await expect(page.getByTestId('refine-modal').getByText(instruction)).toBeVisible({
    timeout: 15_000,
  });
});

test('place a refined turn into the studio', async ({ freshPage: page }) => {
  await createAccount(page);
  await generateSixPieces(page);

  const sheet = await openPieceSheet(page);
  await sheet.getByRole('button', { name: 'refine', exact: true }).click();
  const modal = page.getByTestId('refine-modal');
  await expect(modal).toBeVisible();

  await page.getByTestId('refine-composer').fill('add a thin border');
  await page.getByTestId('refine-send').click();
  await expect(page.getByRole('button', { name: 'retry' })).toBeVisible({ timeout: 30_000 });

  // The refined turn's "place" button drops it onto the studio canvas. There are
  // two place buttons (original + refined); the last one is the refined turn.
  await modal.getByRole('button', { name: /^place/ }).last().click();
  await expect(page.getByText('placed on your arm')).toBeVisible();

  await page.getByRole('button', { name: 'close refine' }).click();
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });
  // The refined turn's layer is named from its instruction (layerNameForTile
  // takes the first words of the prompt — "add a thin border" → "add a thin").
  await expect(page.getByText(/add a thin/i).first()).toBeVisible();
});

test('refine result opens the lightbox viewport-sized', async ({ freshPage: page }) => {
  await createAccount(page);
  await generateSixPieces(page);

  const sheet = await openPieceSheet(page);
  await sheet.getByRole('button', { name: /^refine/ }).click();
  const modal = page.getByTestId('refine-modal');
  await expect(modal).toBeVisible();

  // Tap the seed image → full-screen ImageLightbox with backdrop swatches.
  await modal.getByTestId('zoom-refine').first().click();
  const lightbox = page.getByTestId('flash-lightbox');
  await expect(lightbox).toBeVisible();
  await expect(lightbox.getByTestId('lightbox-bd-skin')).toBeVisible();

  // Escape closes ONLY the lightbox (capture-phase handler) — the refine
  // conversation underneath stays open.
  await page.keyboard.press('Escape');
  await expect(lightbox).toBeHidden();
  await expect(modal).toBeVisible();
});

test('refine runs as a background job: chip after close, draft + progress survive reopen, cancel works', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await generateSixPieces(page);

  // Hold the refine's /api/generate at the network layer so the run is
  // deterministically in-flight for as long as the assertions need.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/api/generate', async (route) => {
    await gate;
    // The page may abort the held request (cancel path) — continuing a
    // detached route throws; that's fine.
    await route.continue().catch(() => {});
  });

  const sheet = await openPieceSheet(page);
  await sheet.getByRole('button', { name: /^refine/ }).click();
  const modal = page.getByTestId('refine-modal');
  await expect(modal).toBeVisible();

  await page.getByTestId('refine-composer').fill('make it bolder');
  await page.getByTestId('refine-send').click();

  // Pending card: instruction bubble + skeleton + a ≥44px stop button. The
  // composer stays enabled for drafting the NEXT instruction.
  await expect(modal.getByText('make it bolder')).toBeVisible();
  await expect(page.getByTestId('refine-cancel')).toBeVisible();
  await expect(page.getByTestId('refine-composer')).toBeEnabled();
  await page.getByTestId('refine-composer').fill('now add stars');

  // Closing mid-run does NOT abort the run — it's a background job, visible
  // (and cancellable) as the RunChip.
  await page.getByRole('button', { name: 'close refine' }).click();
  await expect(modal).toBeHidden();
  await expect(page.getByTestId('run-chip')).toBeVisible();
  await expect(page.getByTestId('run-chip')).toContainText('generating');

  // Reopen: current progress (the pending card) is still there, and the
  // typed draft survived in the composer (store-backed, not component state).
  const sheet2 = await openPieceSheet(page);
  await sheet2.getByRole('button', { name: /^refine/ }).click();
  await expect(page.getByTestId('refine-modal')).toBeVisible();
  await expect(page.getByTestId('refine-cancel')).toBeVisible();
  await expect(page.getByTestId('refine-composer')).toHaveValue('now add stars');

  // Cancel from the pending card (same job the RunChip cancels): the pending
  // card clears and the un-sent instruction lands back in the composer only
  // if it was empty — here the newer draft wins and is preserved.
  await page.getByTestId('refine-cancel').click();
  await expect(page.getByTestId('refine-cancel')).toHaveCount(0);
  await expect(page.getByTestId('refine-composer')).toHaveValue('now add stars');
  // No new turn was added — only the original image (no retry chip).
  await expect(page.getByRole('button', { name: 'retry' })).toHaveCount(0);

  release();
  await page.unroute('**/api/generate');
});

test('delete conversation removes the thread; reopening starts fresh', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await generateSixPieces(page);

  const sheet = await openPieceSheet(page);
  await sheet.getByRole('button', { name: /^refine/ }).click();
  const modal = page.getByTestId('refine-modal');
  await expect(modal).toBeVisible();
  await page.getByTestId('refine-composer').fill('make the lines thicker');
  await page.getByTestId('refine-send').click();
  await expect(page.getByRole('button', { name: 'retry' })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'close refine' }).click();

  // The sheet button now shows the resume hint with the round count.
  const sheet2 = await openPieceSheet(page);
  const refineBtn = sheet2.getByRole('button', { name: /^refine/ });
  await expect(refineBtn).toHaveText(/refine · 1/);
  await refineBtn.click();

  // ⋯ menu → delete conversation → confirm (ConfirmHost).
  await page.getByTestId('refine-menu').click();
  await page.getByTestId('refine-delete-thread').click();
  await page.getByTestId('confirm-ok').click();
  await expect(page.getByTestId('refine-modal')).toBeHidden();

  // Reopening refine from the same tile starts a FRESH thread: plain button
  // label, only the original image, no old instruction bubble.
  const sheet3 = await openPieceSheet(page);
  await sheet3.getByRole('button', { name: 'refine', exact: true }).click();
  const modal2 = page.getByTestId('refine-modal');
  await expect(modal2).toBeVisible();
  await expect(modal2.getByText('original')).toBeVisible();
  await expect(modal2.getByText('make the lines thicker')).toHaveCount(0);
});
