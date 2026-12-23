import { test, expect, signIn, signOut, nextLabel, generateSixPieces } from './fixtures';

test('second account starts with empty library + sign-out/in preserves data', async ({
  freshPage: page,
}) => {
  const accountA = nextLabel();
  const accountB = nextLabel();

  // Account A — generate some pieces.
  await signIn(page, accountA);
  await generateSixPieces(page);

  // Sign out → sign-in screen.
  await page.waitForTimeout(700);
  await signOut(page);

  // Account B — fresh, empty library.
  await signIn(page, accountB);
  await page.goto('/#/library');
  await expect(page.getByText('pieces · 0')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('flash-empty')).toBeVisible();
  await expect(page.getByText('no pieces yet.')).toBeVisible();

  // Sign back in as account A — data should still be there.
  await signOut(page);
  await signIn(page, accountA);
  await page.goto('/#/library');
  await expect(page.getByText(/pieces · 6/)).toBeVisible({ timeout: 15_000 });
});
