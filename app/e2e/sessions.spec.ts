import { test, expect, createAccount } from './fixtures';

// The session planner moved from ephemeral component state (lost on reload) to
// a persisted, synced store. These cover the two behaviors that regressed
// before: edits survive a reload, and removing a sitting is confirmed first.

async function gotoSessions(page: import('@playwright/test').Page) {
  await createAccount(page);
  await page.getByRole('button', { name: 'sessions', exact: true }).first().click();
  await expect(page.getByLabel('session 1 phase')).toBeVisible({ timeout: 15_000 });
}

test('session plan edits persist across reload', async ({ freshPage: page }) => {
  await gotoSessions(page);

  await page.getByLabel('session 1 phase').fill('my custom phase');
  await page.getByRole('button', { name: /new session/i }).click();
  // Let the persist write + stateSync debounce settle before reloading.
  await page.waitForTimeout(800);

  await page.reload();
  await expect(page.getByLabel('session 1 phase')).toHaveValue('my custom phase', {
    timeout: 15_000,
  });
});

test('removing a session asks for confirmation first', async ({ freshPage: page }) => {
  await gotoSessions(page);

  const before = await page.locator('article').count();
  await page.getByRole('button', { name: 'remove session 1' }).click();

  // Confirmation dialog (not a window.confirm) gates the destructive action.
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await page.getByTestId('confirm-ok').click();

  await expect(page.locator('article')).toHaveCount(before - 1);
});
