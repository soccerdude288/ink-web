import { test, expect, createAccount, seedLayer } from './fixtures';

// Covers the studio interaction fixes:
//   - on-canvas zoom controls that work regardless of selection
//   - reliable deselect (on-canvas ✕ button + Escape)
//   - the crop affordance for image-backed layers + crop persisting in state
//
// The design store is exposed at window.__designStore (same hook the other
// studio specs use). Fresh accounts start blank, so gotoStudio seeds one
// layer; addLayer() selects the new layer, so the deselect affordance is
// present right after seeding.

// Shape of the design store exposed on window for the studio specs.
type DesignStoreHandle = {
  __designStore: {
    getState: () => {
      selectedId: string | null;
      layers: Array<{ id: string; imageCrop?: unknown }>;
      select: (id: string | null) => void;
      updateLayer: (id: string, patch: Record<string, unknown>) => void;
    };
  };
};

async function gotoStudio(page: import('@playwright/test').Page) {
  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await seedLayer(page, { name: 'crop target', y: 20, widthCm: 12, heightCm: 12 });
  await page.waitForTimeout(400);
}

test('zoom controls are always present on the studio canvas', async ({ freshPage: page }) => {
  await gotoStudio(page);
  await expect(page.getByTestId('zoom-in')).toBeVisible();
  await expect(page.getByTestId('zoom-out')).toBeVisible();
  // Clicking them dolly the camera without throwing.
  await page.getByTestId('zoom-in').click();
  await page.getByTestId('zoom-out').click();
  await expect(page.locator('canvas').first()).toBeVisible();
});

test('a selected piece can be deselected via the on-canvas button', async ({ freshPage: page }) => {
  await gotoStudio(page);
  // seedLayer → addLayer selects the new layer.
  expect(
    await page.evaluate(() => !!(window as unknown as DesignStoreHandle).__designStore.getState().selectedId),
  ).toBe(true);

  const btn = page.getByTestId('deselect-piece');
  await expect(btn).toBeVisible();
  await btn.click();

  await expect
    .poll(() => page.evaluate(() => (window as unknown as DesignStoreHandle).__designStore.getState().selectedId))
    .toBeNull();
  // The button is only rendered while something is selected.
  await expect(page.getByTestId('deselect-piece')).toHaveCount(0);
});

test('Escape deselects the selected piece', async ({ freshPage: page }) => {
  await gotoStudio(page);
  await page.evaluate(() => {
    const s = (window as unknown as DesignStoreHandle).__designStore.getState();
    s.select(s.layers[0].id);
  });
  await page.keyboard.press('Escape');
  await expect
    .poll(() => page.evaluate(() => (window as unknown as DesignStoreHandle).__designStore.getState().selectedId))
    .toBeNull();
});

test('crop control appears for image layers and a crop persists in state', async ({
  freshPage: page,
}) => {
  await gotoStudio(page);
  // Bare sample layers have no image, so the crop affordance is hidden; give
  // the selected layer an image id to reveal it (desktop inspector is always
  // mounted at this viewport).
  await page.evaluate(() => {
    const s = (window as unknown as DesignStoreHandle).__designStore.getState();
    const id = s.layers[0].id;
    s.select(id);
    s.updateLayer(id, { imageBlobId: 'nonexistent-blob' });
  });
  await expect(page.getByTestId('open-crop')).toBeVisible();

  // Applying a crop (here via the store, since loading a real blob isn't
  // deterministic in e2e) must not crash the painter.
  await page.evaluate(() => {
    const s = (window as unknown as DesignStoreHandle).__designStore.getState();
    s.updateLayer(s.layers[0].id, { imageCrop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } });
  });
  await page.waitForTimeout(300);

  expect(
    await page.evaluate(() => (window as unknown as DesignStoreHandle).__designStore.getState().layers[0].imageCrop),
  ).toEqual({ x: 0.1, y: 0.1, w: 0.5, h: 0.5 });
  await expect(page.locator('canvas').first()).toBeVisible();
});
