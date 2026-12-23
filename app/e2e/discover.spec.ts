import {
  test,
  expect,
  createAccount,
  generateSixPieces,
  openPieceSheet,
} from './fixtures';

test('discover is opt-in: empty until a piece is shared, then shows it marked "yours"', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  // Seed the library on the pieces screen.
  await generateSixPieces(page);

  // Nothing shared yet → discover is empty (hermetic per-run server, so no other
  // accounts contribute either).
  await page.waitForTimeout(700);
  await page.getByRole('button', { name: 'discover', exact: true }).first().click();
  await expect(page.locator('h1', { hasText: 'discover' })).toBeVisible();
  await expect(page.getByText(/no pieces shared yet/i)).toBeVisible({ timeout: 15_000 });

  // Opt in: share the first generated tile — via its PieceSheet.
  await page.getByRole('button', { name: 'pieces', exact: true }).first().click();
  const sheet = await openPieceSheet(page);
  await sheet.getByRole('button', { name: 'share', exact: true }).click();
  await expect(page.getByText('shared to discover', { exact: true })).toBeVisible();
  await sheet.getByTestId('lightbox-close').click();
  await expect(sheet).toBeHidden();

  // Flush sync, then the shared piece appears in discover, marked "yours".
  await page.waitForTimeout(700);
  await page.getByRole('button', { name: 'discover', exact: true }).first().click();
  await expect(page.getByText(/\d+ of \d+/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('yours').first()).toBeVisible();

  // Unshare from the discover card → it drops out of the feed.
  await page.getByRole('button', { name: 'unshare' }).first().click();
  await expect(page.getByText(/no pieces shared yet/i)).toBeVisible({ timeout: 15_000 });
});
