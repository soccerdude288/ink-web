import { test, expect, signIn } from './fixtures';

test.describe('auth gate', () => {
  test('signed-out visit shows the Google sign-in screen', async ({ freshPage: page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'design your tattoo sleeve.' })).toBeVisible();
    await expect(page.getByRole('button', { name: /continue with google/i })).toBeVisible();
    // Dev login is exposed in the e2e environment (INK_DEV_AUTH=1).
    await expect(page.getByRole('button', { name: /dev login/i })).toBeVisible();
    // The marketing hero: product screenshot + the four-step how-it-works line.
    await expect(page.getByRole('img', { name: /tattoo flash/i })).toBeVisible();
    await expect(page.getByText('measure → generate → place → plan')).toBeVisible();
  });

  test('dev login lands in the app', async ({ freshPage: page }) => {
    await signIn(page);
    // signIn itself waits for the studio landing marker; double-check the
    // surface switch is interactive as the "we are inside the app" proof.
    await expect(page.getByTestId('surface-arm')).toBeVisible();
  });

  test('session persists across a reload (cookie-backed)', async ({ freshPage: page }) => {
    await signIn(page);
    await page.reload();
    // Straight back into the app — no sign-in screen — because the session
    // cookie survives the reload.
    await expect(page.getByTestId('surface-switch')).toBeVisible({ timeout: 15_000 });
  });

  test('sign out from settings returns to the sign-in screen', async ({ freshPage: page }) => {
    await signIn(page);
    await page.getByRole('button', { name: 'settings' }).click();
    await page.getByRole('dialog').getByRole('button', { name: /sign out/i }).click();
    // Sign-out is confirm-guarded now (one stray tap must not dump the session).
    await page.getByTestId('confirm-ok').click();
    await expect(page.getByRole('button', { name: /continue with google/i })).toBeVisible({
      timeout: 15_000,
    });
    // And the session is really gone: a reload stays on the sign-in screen.
    await page.reload();
    await expect(page.getByRole('button', { name: /continue with google/i })).toBeVisible();
  });
});
