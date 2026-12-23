import { test, expect, createAccount } from './fixtures';

test.use({ viewport: { width: 390, height: 844 } });

test('mobile header shows ⋯ overflow menu with expected items', async ({ freshPage: page }) => {
  await createAccount(page);
  const overflow = page.getByRole('button', { name: 'more' });
  await expect(overflow).toBeVisible();
  await overflow.click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  // Measurements + capture left the bottom nav (4-tab IA); the overflow menu
  // is their only mobile home, alongside the file actions.
  for (const item of [
    'settings',
    'arm measurements',
    'capture photo',
    'export json',
    'import json',
    'reference sheet',
    'sign out',
  ]) {
    await expect(menu.getByRole('menuitem', { name: item })).toBeVisible();
  }
});

test('overflow → settings: the sheet handoff keeps settings open (back-close race)', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  // Tapping a row closes the overflow sheet and opens the next sheet in the
  // SAME React commit. The closing sheet's back-sentinel cleanup must not pop
  // the opening sheet's sentinel (useBackClose handoff) — this used to
  // open-then-instantly-dismiss settings, and this row is the ONLY mobile
  // path to settings.
  await page.getByRole('button', { name: 'more' }).click();
  await page.getByRole('menuitem', { name: 'settings' }).click();
  const settings = page.getByRole('dialog', { name: 'settings' });
  await expect(settings).toBeVisible();
  // The buggy dismissal arrived via a QUEUED history traversal — give it time
  // to land before asserting the sheet survived.
  await page.waitForTimeout(500);
  await expect(settings).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'more actions' })).toBeHidden();

  // Back-gesture contract still holds on the adopted sentinel: one back
  // closes settings, the app stays put underneath.
  await page.goBack();
  await expect(settings).toBeHidden();
  await expect(page.getByRole('button', { name: 'more' })).toBeVisible();

  // Same handoff for overflow → drafts.
  await page.getByRole('button', { name: 'more' }).click();
  await page.getByRole('menuitem', { name: 'drafts' }).click();
  const drafts = page.getByRole('dialog', { name: 'drafts' });
  await expect(drafts).toBeVisible();
  await page.waitForTimeout(500);
  await expect(drafts).toBeVisible();
});

test('mobile bottom nav has the 4 destinations; clicking each toggles aria-current', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const nav = page.getByRole('navigation', { name: 'primary' });
  await expect(nav).toBeVisible();
  // The 4-destination IA: studio (home), pieces (merged flash+library),
  // discover, sessions. Measure/capture moved to the overflow menu.
  const labels = ['studio', 'pieces', 'discover', 'sessions'];
  for (const label of labels) {
    await expect(nav.getByRole('button', { name: label })).toBeVisible();
  }
  for (const label of ['pieces', 'discover', 'sessions', 'studio']) {
    await nav.getByRole('button', { name: label }).click();
    await expect(nav.getByRole('button', { name: label })).toHaveAttribute(
      'aria-current',
      'page',
    );
  }
});

test('mobile create sheet: lane pill + sticky generate visible without scrolling', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page.getByRole('navigation', { name: 'primary' })
    .getByRole('button', { name: 'pieces' })
    .click();
  // Empty state shows the floating "new piece" pill (the sheet trigger).
  await page.getByRole('button', { name: /new piece/i }).click();

  // The create sheet opens on the form lane (keyless server). The lane pill
  // and the sticky generate button are both visible WITHOUT scrolling — the
  // slimmed form fits 844px until "advanced" is opened.
  await expect(page.getByRole('tablist', { name: 'create with' })).toBeVisible();
  const generate = page.getByRole('button', { name: /generate 6/ });
  await expect(generate).toBeVisible();
  // Poll: the BottomSheet slides up (~220ms) and boundingBox doesn't wait for
  // animations — measure once the sheet has settled.
  await expect
    .poll(async () => {
      const box = await generate.boundingBox();
      return box ? box.y + box.height : Number.POSITIVE_INFINITY;
    })
    .toBeLessThanOrEqual(844);

  // Opening "advanced" overflows the form — the inner scroller takes over.
  await page.getByRole('button', { name: 'advanced' }).click();
  const scrollable = page.locator('div.overflow-y-auto.overscroll-contain').first();
  await expect(scrollable).toBeVisible();
  const metrics = await scrollable.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  await scrollable.evaluate((el) => el.scrollTo({ top: 200 }));
  const scrollTop = await scrollable.evaluate((el) => el.scrollTop);
  expect(scrollTop).toBeGreaterThan(0);

  // The generate button stays pinned (sticky footer) even while scrolled.
  await expect(generate).toBeVisible();
});

// Two DIFFERENT 1×1 PNGs (red / blue) — the upload path dedups by content
// hash, so the second upload must be a distinct image to actually add a tile.
const PNG_RED = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);
const PNG_BLUE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC',
  'base64',
);

test('mobile: header upload chip adds a tile once the library is non-empty', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page
    .getByRole('navigation', { name: 'primary' })
    .getByRole('button', { name: 'pieces' })
    .click();

  // Seed the library through the empty-state upload card.
  await page
    .getByTestId('upload-empty')
    .locator('input[type=file]')
    .setInputFiles({ name: 'one.png', mimeType: 'image/png', buffer: PNG_RED });
  await expect(page.getByText(/pieces · 1/)).toBeVisible({ timeout: 15_000 });

  // Non-empty library: the empty-state card is gone — the header chip is the
  // always-reachable mobile upload path (it used to not exist, leaving phone
  // users with no way to upload once they had a single piece).
  await expect(page.getByTestId('upload-empty')).toBeHidden();
  const headerUpload = page.getByTestId('upload-chip');
  await expect(headerUpload).toBeVisible();
  await headerUpload
    .locator('input[type=file]')
    .setInputFiles({ name: 'two.png', mimeType: 'image/png', buffer: PNG_BLUE });
  await expect(page.getByText(/pieces · 2/)).toBeVisible({ timeout: 15_000 });
});
