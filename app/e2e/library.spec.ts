import {
  test,
  expect,
  createAccount,
  generateSixPieces,
  openPieceSheet,
} from './fixtures';

// Curation surface of the merged pieces screen. The test server is keyless →
// placeholder provider returns 6 variants instantly, so we wait on the
// "pieces · 6" header before asserting on the grid.

test('pieces: tiles show, create + filter a collection, favorites filter', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await generateSixPieces(page);

  // Tiles appear in the grid.
  const grid = page.getByTestId('libraryGrid');
  await expect(grid).toBeVisible();
  const cards = page.getByTestId('libraryCard');
  await expect(cards.first()).toBeVisible({ timeout: 15_000 });
  expect(await cards.count()).toBe(6);

  // Create a collection (type a name, submit the form in the sidebar).
  await page.getByTestId('newCollectionInput').fill('back centerpiece');
  await page.getByTestId('newCollectionSubmit').click();
  const collectionBtn = page
    .getByTestId('libraryCollection')
    .filter({ hasText: 'back centerpiece' });
  await expect(collectionBtn).toBeVisible();

  // Select the (empty) collection → grid narrows to nothing.
  await collectionBtn.click();
  await expect(cards).toHaveCount(0);

  // Back to "all pieces" so we can assign a tile.
  await page.getByRole('button', { name: 'all pieces' }).click();
  await expect(cards).toHaveCount(6);

  // Assign the first tile to the collection via its sheet's collection menu.
  const sheet = await openPieceSheet(page);
  await sheet.getByTestId('assignToggle').click();
  await sheet
    .getByTestId('assignMenu')
    .getByRole('menuitem', { name: 'back centerpiece' })
    .click();
  await sheet.getByTestId('lightbox-close').click();
  await expect(sheet).toBeHidden();

  // Filter to the collection → grid narrows to exactly the one assigned tile.
  await collectionBtn.click();
  await expect(cards).toHaveCount(1);

  // Back to all pieces, favorite the first (via its sheet), then toggle the
  // Favorites filter chip.
  await page.getByRole('button', { name: 'all pieces' }).click();
  await expect(cards).toHaveCount(6);
  const sheet2 = await openPieceSheet(page);
  await sheet2.getByRole('button', { name: 'toggle favorite' }).click();
  await sheet2.getByTestId('lightbox-close').click();
  await expect(sheet2).toBeHidden();
  await page.getByTestId('filterFavorites').click();
  await expect(cards).toHaveCount(1);
});
