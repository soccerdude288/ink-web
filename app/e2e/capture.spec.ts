import { test, expect, createAccount } from './fixtures';

// Desktop viewport (already the default 1440×900 per playwright.config.ts).
test('desktop upload + 2-tap calibration yields a px/cm scale', async ({ freshPage: page }) => {
  await createAccount(page);
  // Capture left the primary nav (4-tab IA) — reach it by route.
  await page.goto('/#/capture');

  // Mode defaults to 'measure'; ensure the pill is pressed (scope to the
  // upload-mode radiogroup so we don't collide with the nav "measure" button).
  const modeGroup = page.getByRole('radiogroup', { name: 'upload mode' });
  await expect(modeGroup.getByRole('button', { name: 'measure' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  // Upload via the drop-zone's hidden <input type=file>. We use a known-good
  // 1×1 PNG byte stream — Chrome's File.type is inferred from sniffed bytes,
  // and the Capture handler filters on f.type.startsWith('image/').
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  const fileInput = page.locator('label input[type=file]').first();
  await fileInput.setInputFiles({
    name: 'arm.png',
    mimeType: 'image/png',
    buffer: png,
  });

  // CalibrationOverlay should open automatically for 'measure' mode.
  await expect(page.getByText('tap one edge of the coin')).toBeVisible({ timeout: 10_000 });

  // The overlay is the only div with class `absolute inset-0 z-30 touch-none select-none`.
  const overlay = page.locator('div.absolute.inset-0.z-30.touch-none').first();
  const box = await overlay.boundingBox();
  expect(box).not.toBeNull();
  if (!box) return;

  // Dispatch two pointerdown events on the overlay container to place p1, p2.
  // We use page.mouse — Playwright's pointer events route through the element
  // under the cursor.
  const p1 = { x: box.x + box.width * 0.4, y: box.y + box.height * 0.5 };
  const p2 = { x: box.x + box.width * 0.6, y: box.y + box.height * 0.5 };
  await page.mouse.move(p1.x, p1.y);
  await page.mouse.down();
  await page.mouse.up();
  await page.mouse.move(p2.x, p2.y);
  await page.mouse.down();
  await page.mouse.up();

  // After both points: instruction flips to "drag handles to refine · then confirm".
  await expect(page.getByText('drag handles to refine · then confirm')).toBeVisible();

  await page.getByRole('button', { name: /^confirm$/i }).click();

  // Success card with "scale set · N px/cm".
  await expect(page.getByText(/scale set ·/i)).toBeVisible();
  // The scale renders in two places now (capture thumb chip + success card)
  // since calibration patches the existing capture instead of double-adding.
  await expect(page.getByText(/\d+(\.\d+)? px\/cm/i).first()).toBeVisible();
});
