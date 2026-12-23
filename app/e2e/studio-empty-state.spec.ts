import { test, expect, createAccount } from './fixtures';

// Blank-slate studio: fresh accounts have ZERO layers (SAMPLE_LAYERS are gone),
// so the studio's first-run empty-state card is the front door. Its
// CTA opens the IN-STUDIO add flow (the desktop
// centered modal hosting the create panel) instead of hash-navigating to
// Pieces — generate, then place straight from the modal's "your pieces" grid,
// all without leaving the studio. Deleting the last layer brings the card back.

test('fresh account: empty-state card → in-studio create → place → FAB → delete → card returns', async ({
  freshPage: page,
}) => {
  await createAccount(page);

  // Fresh account lands on the studio with the empty-state card visible.
  const emptyCard = page.getByTestId('studio-empty-state');
  await expect(emptyCard).toBeVisible();

  // Its CTA opens the in-studio add modal on the create tab — no navigation.
  await page.getByTestId('add-first-piece').click();
  await expect(page.getByRole('tablist', { name: 'create with' })).toBeVisible({
    timeout: 15_000,
  });
  expect(new URL(page.url()).hash).not.toContain('pieces');

  // Generate on the form lane (keyless server default; click it explicitly).
  await page.getByRole('tab', { name: 'form', exact: true }).click();
  // Generate gates on an empty prompt now.
  await page.getByPlaceholder(/describe your tattoo/i).fill('fine line');
  await page.getByRole('button', { name: /generate 6/ }).click();

  // The run lands in the library; the modal's "your pieces" grid shows the
  // fresh tiles first. Place the first one — still zero navigations.
  await page.getByTestId('add-tab-pieces').click();
  await expect(page.getByTestId(/^add-piece-tile-/).first()).toBeVisible({
    timeout: 30_000,
  });
  await page.getByTestId(/^add-piece-tile-/).first().click();

  // The modal closes, the piece is on the arm: the empty state is gone and
  // the desktop add-piece FAB has taken over as the add entry.
  await expect(page.getByRole('tablist', { name: 'create with' })).toBeHidden();
  await expect(page.getByTestId('studio-empty-state')).toHaveCount(0);
  await expect(page.getByTestId('studio-add-piece')).toBeVisible();
  expect(new URL(page.url()).hash).not.toContain('pieces');

  // Delete the placed layer → the surface is blank again → the card returns
  // and the FAB steps aside.
  await page.locator('button[aria-label="delete layer"]').first().click();
  await expect(page.getByTestId('studio-empty-state')).toBeVisible();
  await expect(page.getByTestId('studio-add-piece')).toHaveCount(0);
});

test('the FAB opens the in-studio add modal', async ({ freshPage: page }) => {
  await createAccount(page);

  // Seed one layer directly so the FAB renders, then use it.
  await page.evaluate(() => {
    const store = (
      window as unknown as {
        __designStore?: { getState: () => { addLayer: (l?: object) => string } };
      }
    ).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    store.getState().addLayer({ name: 'seed', y: 15, widthCm: 10, heightCm: 10 });
  });
  const fab = page.getByTestId('studio-add-piece');
  await expect(fab).toBeVisible();
  await fab.click();
  // The add modal opens in place (empty library → the grid pane shows its
  // create pointer); the create pane is one pill away — the studio never
  // navigates away.
  await expect(page.getByRole('dialog', { name: 'add a piece' })).toBeVisible({
    timeout: 15_000,
  });
  await page.getByTestId('add-tab-create').click();
  await expect(page.getByRole('tablist', { name: 'create with' })).toBeVisible();
  expect(new URL(page.url()).hash).not.toContain('pieces');
});
