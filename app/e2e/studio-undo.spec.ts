import { test, expect, createAccount, generateSixPieces } from './fixtures';

// The studio 3D canvas has on-canvas undo/redo buttons (Studio3DControls) that
// drive the designStore history stack — the same stack ⌘Z uses on desktop, but
// reachable on a phone with no keyboard. We exercise them through a deterministic
// history step (a layer delete) rather than a simulated 3D drag.

test('on-canvas undo reverts an edit and redo re-applies it', async ({
  freshPage: page,
}) => {
  await createAccount(page);

  // Place a generated piece so the studio has editable layers.
  await generateSixPieces(page);
  await page.getByRole('button', { name: 'place', exact: true }).first().click();

  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });

  const deletes = page.locator('button[aria-label="delete layer"]');
  const before = await deletes.count();
  expect(before).toBeGreaterThan(0);

  // An edit that pushes a single undo step.
  await deletes.first().click();
  await expect(deletes).toHaveCount(before - 1);

  // The on-canvas undo button steps it back.
  await page.getByTestId('undo-action').click();
  await expect(deletes).toHaveCount(before);

  // Redo (only present once there's something to redo) re-applies it.
  await page.getByTestId('redo-action').click();
  await expect(deletes).toHaveCount(before - 1);
});
