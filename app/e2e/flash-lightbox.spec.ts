import { test, expect, createAccount, generateSixPieces } from './fixtures';

// Tiles are small and the art is transparent linework on a dark grid, so
// darker pieces are hard to see. Tapping a tile's art opens the PieceSheet —
// which kept the lightbox contract: full-size preview on a switchable backdrop
// (dark / grey / paper / skin) with the same testids.

test('tapping a piece opens its backdrop-switchable detail sheet', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await generateSixPieces(page);

  // The zoom overlay only renders once a tile's image has resolved.
  const zoom = page.getByTestId('zoom-flash').first();
  await expect(zoom).toBeVisible({ timeout: 15_000 });
  await zoom.click();

  const lightbox = page.getByTestId('flash-lightbox');
  await expect(lightbox).toBeVisible();
  await expect(lightbox.getByRole('img')).toBeVisible();

  // Switch the backdrop (e.g. preview on skin), then close.
  await page.getByTestId('lightbox-bd-skin').click();
  await page.getByTestId('lightbox-close').click();
  await expect(lightbox).toBeHidden();
});

test('back gesture closes the piece sheet and stays on pieces', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await generateSixPieces(page);

  const zoom = page.getByTestId('zoom-flash').first();
  await expect(zoom).toBeVisible({ timeout: 15_000 });
  await zoom.click();
  const sheet = page.getByTestId('flash-lightbox');
  await expect(sheet).toBeVisible();

  // Browser back (the iOS edge-swipe) pops the sheet's useBackClose history
  // sentinel: the sheet closes and the app must NOT navigate underneath it —
  // this used to land on #/studio with the sheet still open on top.
  await page.goBack();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/#\/pieces$/);
  await expect(page.getByText(/pieces · 6/)).toBeVisible();

  // Closing via ✕ pops the sentinel back off (deferred), so a later back
  // performs a REAL navigation instead of needing two presses.
  await page.getByTestId('zoom-flash').first().click();
  await expect(sheet).toBeVisible();
  await page.getByTestId('lightbox-close').click();
  await expect(sheet).toBeHidden();
  // The sentinel pop is a queued history traversal — let it land.
  await page.waitForTimeout(300);
  await page.goBack();
  // One back now leaves pieces (back to the studio the account landed on).
  await expect(page.getByTestId('surface-switch')).toBeVisible({ timeout: 15_000 });
});
