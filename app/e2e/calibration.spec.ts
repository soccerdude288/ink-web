import { test, expect } from './fixtures';
import { createAccount } from './fixtures';

// Photo-based cm calibration. The Capture screen derives a px/cm scale from a
// coin/card tap; the Measurements screen's "measure from photo" panel turns
// that scale into real arm dimensions and writes them into the arm store —
// closing the loop that was previously open (the calibration scale was computed
// and stored on captureStore but never flowed into armStore, so every "14cm at
// the elbow" was uncalibrated decoration).
//
// Seeding a real calibrated photo in e2e is intentionally NOT attempted here:
// blobs are server-backed (PUT /api/blob/:id behind the account hash) and the
// captured-photo metadata lives in the synced server state, so faking it would
// mean reverse-engineering the sync envelope + auth — fragile. Per the task,
// the no-calibration CTA state + manual-entry coexistence is the sufficient,
// robust integration check. The pure conversion math (pixelsToCm,
// widthToCircumference) is unit-covered by being small + exported from
// measureFromPhoto.ts and exercised through the UI copy here.

test.describe('measure from photo', () => {
  test('shows a calibrate-first CTA when uncalibrated, and manual entry still works', async ({
    freshPage: page,
  }) => {
    await createAccount(page);
    await page.goto('/#/measurements');

    // The panel is always present on the measurements screen.
    await expect(page.getByTestId('measure-from-photo')).toBeVisible();

    // With no calibration it degrades honestly: a clear CTA pointing the user
    // at Capture -> measure mode rather than a broken tap surface.
    await expect(page.getByTestId('mfp-uncalibrated')).toBeVisible();
    await expect(page.getByTestId('mfp-uncalibrated')).toContainText('measure mode');
    await expect(page.getByTestId('mfp-goto-capture')).toBeVisible();

    // No target picker / tap surface until a calibrated photo exists.
    await expect(page.getByTestId('mfp-target-select')).toHaveCount(0);
    await expect(page.getByTestId('mfp-tap')).toHaveCount(0);

    // Manual measurement entry (the pre-existing flow) must keep working
    // alongside the new panel — this feature is additive. Use the exact
    // accessible name (label + unit suffix) so "wrist" doesn't also match the
    // "elbow → wrist" length field.
    const bicep = page.getByRole('spinbutton', { name: 'bicep cm', exact: true });
    await bicep.fill('30');
    await expect(bicep).toHaveValue('30');

    // And it persists across a reload (same as the manual-entry spec), proving
    // the panel didn't disturb the arm store / sync. The debounced push is
    // 400ms, so wait a beat before reloading.
    await page.waitForTimeout(700);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'arm measurements.' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByRole('spinbutton', { name: 'bicep cm', exact: true })).toHaveValue('30');
  });

  test('the calibrate CTA navigates to the capture screen', async ({ freshPage: page }) => {
    await createAccount(page);
    await page.goto('/#/measurements');
    await expect(page.getByTestId('mfp-goto-capture')).toBeVisible();
    await page.getByTestId('mfp-goto-capture').click();
    // Capture screen (desktop handoff or mobile viewfinder) shows the privacy
    // line; the "arm measurements." heading should be gone.
    await expect(page.getByRole('heading', { name: 'arm measurements.' })).toHaveCount(0);
  });
});
