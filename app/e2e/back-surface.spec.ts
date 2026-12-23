import { test, expect, createAccount, seedLayer } from './fixtures';

// Back surface: Studio can switch between the arm cylinder and the back panel.
// Each surface mounts its own 3D Canvas and scopes layers to its region.
//
// These assertions are deliberately UI-level + store-level (WebGL pixels
// aren't queryable): the segmented control exists, clicking 'back' mounts a
// canvas without a page error, and the design store filters layers per region.

test('studio surface toggle switches arm ↔ back without crashing', async ({
  freshPage: page,
}) => {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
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

  // Arm surface boots first (default region).
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);

  // The arm|back segmented control is present.
  const toggle = page.getByTestId('surface-switch');
  await expect(toggle).toBeVisible();
  const armBtn = page.getByTestId('surface-arm');
  const backBtn = page.getByTestId('surface-back');
  await expect(armBtn).toBeVisible();
  await expect(backBtn).toBeVisible();
  // Defaults to arm.
  await expect(armBtn).toHaveAttribute('aria-pressed', 'true');

  // Switch to the back surface — the back panel canvas mounts.
  await backBtn.click();
  await expect(backBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);

  // Switch back to the arm — still healthy.
  await armBtn.click();
  await expect(armBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('canvas').first()).toBeVisible();
  await page.waitForTimeout(300);

  // No app-level console errors / page errors fired across the switches.
  expect(errors, errors.join('\n')).toEqual([]);
});

test('addLayer stamps the active region and surfaces filter by it', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(300);

  // Fresh accounts start blank — seed one arm piece (activeRegion defaults to
  // 'arm', so no explicit region: the addLayer stamping is what's under test).
  await seedLayer(page, { name: 'seed · arm', y: 12, widthCm: 10, heightCm: 10 });

  // The seeded layer lands on the arm (region stamped from the active region).
  const seeded = await page.evaluate(() => {
    const store = (window as unknown as {
      __designStore?: {
        getState: () => {
          layers: Array<{ id: string; region?: string }>;
          activeRegion: string;
        };
      };
    }).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    const s = store.getState();
    return {
      activeRegion: s.activeRegion,
      armCount: s.layers.filter((l) => (l.region ?? 'arm') === 'arm').length,
      backCount: s.layers.filter((l) => l.region === 'back').length,
    };
  });
  expect(seeded.activeRegion).toBe('arm');
  expect(seeded.armCount).toBeGreaterThan(0);
  expect(seeded.backCount).toBe(0);

  // Switch the active region to 'back' and add a layer — it must land on back.
  const placed = await page.evaluate(() => {
    const store = (window as unknown as {
      __designStore?: {
        getState: () => {
          setActiveRegion: (r: 'arm' | 'back') => void;
          addLayer: (l?: { name?: string }) => string;
          layers: Array<{ id: string; region?: string; name: string }>;
          activeRegion: string;
        };
      };
    }).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    store.getState().setActiveRegion('back');
    const id = store.getState().addLayer({ name: 'alpine lake · back' });
    const layer = store.getState().layers.find((l) => l.id === id);
    return {
      activeRegion: store.getState().activeRegion,
      region: layer?.region ?? null,
      name: layer?.name ?? null,
    };
  });
  expect(placed.activeRegion).toBe('back');
  expect(placed.region).toBe('back');
  expect(placed.name).toBe('alpine lake · back');

  // The back surface is already mounted (we set region to back). Now flip to
  // the arm view via the toggle and confirm the back layer is filtered out of
  // the arm preview, while the back view includes it. We assert on the store
  // filter directly (the same predicate the wrappers use) for robustness.
  const filtered = await page.evaluate(() => {
    const store = (window as unknown as {
      __designStore?: {
        getState: () => { layers: Array<{ id: string; region?: string }> };
      };
    }).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    const layers = store.getState().layers;
    return {
      armVisible: layers.filter((l) => (l.region ?? 'arm') === 'arm').length,
      backVisible: layers.filter((l) => (l.region ?? 'arm') === 'back').length,
    };
  });
  expect(filtered.backVisible).toBe(1); // the new alpine-lake layer
  expect(filtered.armVisible).toBeGreaterThan(0); // the seeded arm layers stay

  // The toggle reflects the programmatic region change and clicking arm works.
  await expect(page.getByTestId('surface-back')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('surface-arm').click();
  await expect(page.getByTestId('surface-arm')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('canvas').first()).toBeVisible();
});
