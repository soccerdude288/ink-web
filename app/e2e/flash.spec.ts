import {
  test,
  expect,
  createAccount,
  openCreateForm,
  generateSixPieces,
} from './fixtures';

test('placeholder is the default provider for the test server', async ({ freshPage: page }) => {
  const r = await page.request.get('/api/health');
  expect(r.ok()).toBe(true);
  const body = await r.json();
  expect(body.defaultProvider).toBe('placeholder');
});

test('generate flash + pieces grid persists across nav + reload', async ({ freshPage: page }) => {
  await createAccount(page);
  await openCreateForm(page);

  // Empty account → the pieces empty state shows before anything is generated.
  await expect(page.getByTestId('flash-empty')).toBeVisible();
  // Generate is disabled until the prompt has content (empty-prompt gate).
  await page.getByPlaceholder(/describe your tattoo/i).fill('fine line');
  await page.getByRole('button', { name: /generate 6/ }).click();
  // Placeholder returns 6 variants instantly; wait for the header count.
  await expect(page.getByText(/pieces · 6/)).toBeVisible({ timeout: 30_000 });

  // Navigate away and back → tiles still there.
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'pieces', exact: true }).first().click();
  await expect(page.getByText(/pieces · 6/)).toBeVisible();

  // Reload → the grid still has the tiles (from server state).
  // Wait a beat so the debounced push has flushed.
  await page.waitForTimeout(700);
  await page.reload();
  await expect(page.getByText(/pieces · 6/)).toBeVisible({ timeout: 15_000 });
});

test('place flash tile creates a layer in studio', async ({ freshPage: page }) => {
  await createAccount(page);
  await generateSixPieces(page);

  // Click the first "place" pill — there's one per card.
  await page.getByRole('button', { name: 'place', exact: true }).first().click();
  // Go to studio. Layer should appear in the LayersStrip named via
  // layerNameForTile — the fixture's "fine line" prompt derives the same name
  // the old empty-prompt style fallback produced, with no cm suffix baked in.
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/fine line/i).first()).toBeVisible();
});

test('reference image attaches and counter updates', async ({ freshPage: page }) => {
  await createAccount(page);
  await openCreateForm(page);

  // References moved behind the "advanced" disclosure in the slimmed form.
  await page.getByRole('button', { name: 'advanced' }).click();

  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );

  await expect(page.getByText('0/6 · attached to next generation')).toBeVisible();
  // Target the add-reference input specifically — the pieces screen also has a
  // multi-file upload input in the grid header.
  const refInput = page.locator('label[aria-label="add reference image"] input[type=file]');
  await refInput.setInputFiles({
    name: 'ref1.png',
    mimeType: 'image/png',
    buffer: pngBytes,
  });
  await expect(page.getByText('1/6 · attached to next generation')).toBeVisible();

  const thumb = page.locator('img[alt="reference 1"]').first();
  await thumb.hover();
  await page.getByRole('button', { name: 'remove reference 1' }).click();
  await expect(page.getByText('0/6 · attached to next generation')).toBeVisible();
});
