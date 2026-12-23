import { test, expect, signIn, nextLabel, generateSixPieces } from './fixtures';

// Realtime cross-device sync: two separate browser contexts (isolated cookies +
// localStorage, so the ONLY data path between them is the server) signed into
// the SAME account. A change made on one device should appear on the other via
// the conditional-GET poll — no reload, no re-navigation.

test('a generation on one device shows up on another within seconds', async ({
  browser,
}) => {
  const label = nextLabel();
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();

  try {
    await signIn(a, label);
    await signIn(b, label);

    // Device B parks on the pieces screen with an empty library and just waits.
    await b.getByRole('button', { name: 'pieces', exact: true }).first().click();
    await expect(b.getByText(/pieces · 0/)).toBeVisible({ timeout: 15_000 });

    // Device A generates six pieces, which push to the server.
    await generateSixPieces(a);

    // Device B converges purely through the realtime poll — it never reloaded
    // or re-navigated after A generated.
    await expect(b.getByText(/pieces · 6/)).toBeVisible({ timeout: 15_000 });
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
