import { test, expect, createAccount } from './fixtures';

// Measurements left the primary nav (4-tab IA) — the screen lives at
// #/measurements (desktop doorway is the units chip; mobile the overflow menu).

test('shoulder circumference edit persists through nav + reload', async ({ freshPage: page }) => {
  await createAccount(page);
  await page.goto('/#/measurements');
  await expect(page.getByRole('heading', { name: 'arm measurements.' })).toBeVisible();

  // Find the shoulder input (first field under the "circumference" section).
  const shoulder = page.getByLabel('shoulder', { exact: false }).first();
  // It's a number input — Vite/React-controlled. Replace the value.
  const next = '42.5';
  await shoulder.click();
  await shoulder.fill(next);
  await shoulder.blur();
  await expect(shoulder).toHaveValue(next);

  // Navigate away then back, value should still be 42.5 (from in-memory store).
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });

  await page.goto('/#/measurements');
  await expect(page.getByRole('heading', { name: 'arm measurements.' })).toBeVisible();
  await expect(shoulder).toHaveValue(next);

  // Reload the page — value should come back from the server via pullAndApply.
  // The debounced push is 400ms, so wait a beat before reloading.
  await page.waitForTimeout(700);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'arm measurements.' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(shoulder).toHaveValue(next);
});

test('side toggle reflects in pill-group aria state', async ({ freshPage: page }) => {
  await createAccount(page);
  await page.goto('/#/measurements');
  const rightArm = page.getByRole('button', { name: 'right arm' });
  await rightArm.click();
  await expect(rightArm).toHaveAttribute('aria-pressed', 'true');
});
