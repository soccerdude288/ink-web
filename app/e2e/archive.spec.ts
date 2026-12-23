import {
  test,
  expect,
  createAccount,
  generateSixPieces,
  openPieceSheet,
} from './fixtures';

// Archiving a piece hides it from every tile view (pieces grid, Discover)
// except the archive section, and is undoable. Per-piece actions live in the
// PieceSheet now (tap the art → sheet → named buttons). Runs on the
// deterministic placeholder provider (no keys in the e2e env).

test('archive from the pieces grid hides the tile and can be undone', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await generateSixPieces(page);

  // Archive one tile via its sheet → it leaves the grid (6 → 5) and an undo
  // toast appears. The sheet closes itself on archive.
  const sheet = await openPieceSheet(page);
  await sheet.getByRole('button', { name: 'archive', exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByText(/pieces · 5/)).toBeVisible();
  const undo = page.getByRole('button', { name: 'undo' });
  await expect(undo).toBeVisible();

  // Undo restores it (5 → 6).
  await undo.click();
  await expect(page.getByText(/pieces · 6/)).toBeVisible();
});

test('archived tiles live in the archive section and can be restored', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await generateSixPieces(page);

  const cards = page.getByTestId('libraryCard');
  await expect(cards).toHaveCount(6);

  // Archive the first card (via its sheet) → it disappears from the default view.
  const sheet = await openPieceSheet(page);
  await sheet.getByRole('button', { name: 'archive', exact: true }).click();
  await expect(cards).toHaveCount(5);

  // The archive section is reachable via the "archived" chip (count 1).
  const archivedChip = page.getByTestId('filterArchived');
  await expect(archivedChip).toContainText('1');
  await archivedChip.click();

  // Archive view shows only the archived tile, with a restore control.
  await expect(cards).toHaveCount(1);
  await expect(page.getByText(/archive · 1/)).toBeVisible();
  await cards.first().getByRole('button', { name: 'restore from archive' }).click();
  await expect(page.getByText('restored to library')).toBeVisible();

  // Leave the (now empty) archive view → all six are back.
  await archivedChip.click();
  await expect(cards).toHaveCount(6);
});

test('an archived shared tile is dropped from the discover feed', async ({ freshPage: page }) => {
  await createAccount(page);
  await generateSixPieces(page);

  // Share the first tile to discover, then archive that same tile — both via
  // its sheet (share keeps the sheet open; archive closes it).
  const sheet = await openPieceSheet(page);
  await sheet.getByRole('button', { name: 'share', exact: true }).click();
  await expect(page.getByText('shared to discover', { exact: true })).toBeVisible();
  await sheet.getByRole('button', { name: 'archive', exact: true }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByText(/pieces · 5/)).toBeVisible();

  // Let the debounced state sync flush, then discover must NOT surface the
  // archived (even though shared) piece.
  await page.waitForTimeout(700);
  await page.getByRole('button', { name: 'discover', exact: true }).first().click();
  await expect(page.locator('h1', { hasText: 'discover' })).toBeVisible();
  await expect(page.getByText(/no pieces shared yet/i)).toBeVisible({ timeout: 15_000 });
});
