import { test, expect, createAccount, generateSixPieces } from './fixtures';

// The layers strip on the studio canvas has a quick per-layer delete that goes
// through the same undoable path as the Inspector button / Backspace shortcut
// (it surfaces the in-canvas undo toast).

test('layers strip quick-delete removes a layer and shows the undo toast', async ({
  freshPage: page,
}) => {
  await createAccount(page);

  // Place a generated flash piece so there's a layer to delete.
  await generateSixPieces(page);
  await page.getByRole('button', { name: 'place', exact: true }).first().click();

  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });

  // Target the trash buttons specifically. (getByRole name:'delete layer' would
  // also match the outer pill, whose accessible name is composed from its
  // descendants and so contains the substring "delete layer".)
  const deletes = page.locator('button[aria-label="delete layer"]');
  const before = await deletes.count();
  expect(before).toBeGreaterThan(0);

  await deletes.first().click();

  // The in-canvas undo toast appears and one layer is gone.
  await expect(page.getByTestId('undo-toast')).toBeVisible();
  await expect(deletes).toHaveCount(before - 1);

  // Undo restores it.
  await page.getByTestId('undo-toast').getByRole('button', { name: /undo/i }).click();
  await expect(deletes).toHaveCount(before);
});
