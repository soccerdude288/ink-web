import { test, expect, createAccount, openCreateForm } from './fixtures';

// genJobsStore (src/stores/genJobsStore.ts): flash generation as a global
// background job. The run must survive route changes (App.tsx unmounts each
// screen per route), show a persistent RunChip on every screen, gate the
// generate CTA against double-spend, and stop when cancelled from the chip.
//
// The e2e server's placeholder provider answers /api/generate instantly, so
// to OBSERVE a mid-flight run these tests hold the first /api/generate
// response at the network layer (page.route + an explicit release) — the run
// is then deterministically "in progress" for as long as an assertion needs.

/** Hold the FIRST /api/generate call until release() — later calls pass. */
async function gateFirstGenerate(page: import('@playwright/test').Page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  await page.route('**/api/generate', async (route) => {
    calls++;
    if (calls === 1) await gate;
    // The page may have aborted the request while we held it (cancel path) —
    // continuing a detached route throws; that's fine.
    await route.continue().catch(() => {});
  });
  return { release };
}

test('flash run is a background job: chip follows navigation, CTA stays gated, cancel stops the run', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await openCreateForm(page);
  const { release } = await gateFirstGenerate(page);

  // Generate gates on an empty prompt now (honest-generate) — fill it first.
  await page.getByPlaceholder(/describe your tattoo/i).fill('fine line');
  await page.getByRole('button', { name: /generate 6/ }).click();

  // The CTA flips to store-driven run state immediately (no re-arm window).
  // Scoped to main: the RunChip (outside main) shares the same wording.
  const runningCta = page.getByRole('main').getByRole('button', { name: /generating 1\/6/i });
  await expect(runningCta).toBeVisible();
  await expect(runningCta).toBeDisabled();

  // Navigate to studio mid-run — the RunChip carries the run there.
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('run-chip')).toBeVisible();
  await expect(page.getByTestId('run-chip')).toContainText('generating 1/6');

  // Back to pieces: the screen remounted, the job did not — banner + gated
  // CTA come from the store, not component state.
  await page.getByRole('button', { name: 'pieces', exact: true }).first().click();
  await expect(page.getByText(/generating 6 variants/)).toBeVisible();
  await page.getByRole('button', { name: /new piece/i }).first().click();
  // The screen remounted, so the panel may reopen on the chat lane — pin form.
  await page.getByRole('tab', { name: 'form', exact: true }).click();
  const gatedCta = page.getByRole('main').getByRole('button', { name: /generating 1\/6/i });
  await expect(gatedCta).toBeVisible();
  await expect(gatedCta).toBeDisabled();

  // Cancel from the chip: the run stops and the CTA re-arms (the remounted
  // form's prompt is empty again, so re-fill to clear the empty-prompt gate).
  await page.getByTestId('run-chip-cancel').click();
  await expect(page.getByTestId('run-chip')).toHaveCount(0);
  await page.getByPlaceholder(/describe your tattoo/i).fill('fine line');
  const idleCta = page.getByRole('button', { name: /generate 6/ });
  await expect(idleCta).toBeVisible();
  await expect(idleCta).toBeEnabled();
  // Nothing had landed before the stop — the library is still empty (partial
  // results, when they exist, are durable tiles and would show here).
  await expect(page.getByTestId('flash-empty')).toBeVisible();

  release();
  await page.unroute('**/api/generate');
});

test('a run that completes off-surface morphs the chip to "N ready"; tapping opens pieces and dismisses it', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await openCreateForm(page);
  const { release } = await gateFirstGenerate(page);

  await page.getByPlaceholder(/describe your tattoo/i).fill('fine line');
  await page.getByRole('button', { name: /generate 6/ }).click();
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.getByTestId('run-chip')).toContainText('generating', { timeout: 15_000 });

  // Let the held call through — the placeholder provider returns all six
  // variants at once, so the job completes while we're on studio.
  release();
  await expect(page.getByTestId('run-chip')).toContainText('6 ready', { timeout: 30_000 });

  // Tapping the ready chip opens the owning surface and retires the chip.
  await page.getByTestId('run-chip').click();
  await expect(page.getByText(/pieces · 6/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('run-chip')).toHaveCount(0);

  await page.unroute('**/api/generate');
});
