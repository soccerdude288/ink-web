import { test, expect, createAccount } from './fixtures';

test('studio renders the 3D arm workspace without console errors', async ({ freshPage: page }) => {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      // Vite + React occasionally surface dev-time warnings/HMR noise that we
      // don't want to assert against. Filter only obviously-app errors.
      if (
        text.includes('Failed to load resource') ||
        text.includes('favicon') ||
        text.includes('hot-update')
      ) {
        return;
      }
      errors.push(text);
    }
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));

  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();

  // The studio workspace is now the interactive 3D arm. Assert on the
  // top-strip chrome (eyebrow + view chips) that lives inside Arm3D — this
  // is stable across seed-value changes and proves the 3D Canvas mounted.
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'front', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'side', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'back', exact: true })).toBeVisible();
  // Wearer's-eye view chip.
  await expect(page.getByRole('button', { name: 'pov', exact: true })).toBeVisible();
  // The WebGL canvas itself.
  await expect(page.locator('canvas').first()).toBeVisible();

  // Give react-three a tick to boot.
  await page.waitForTimeout(800);

  // Switching to POV (a high look-down-the-arm camera pose) and back must not
  // throw — exercises the pose lerp + the exit-recenter path.
  await page.getByRole('button', { name: 'pov', exact: true }).click();
  await page.waitForTimeout(1200);
  await page.getByRole('button', { name: 'front', exact: true }).click();
  await page.waitForTimeout(800);

  // No app-level console errors fired.
  expect(errors, errors.join('\n')).toEqual([]);
});
