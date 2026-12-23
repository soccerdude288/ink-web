import { test, expect, createAccount } from './fixtures';

// Regression: the v2 angle-canvas rollout left some users with a localStorage
// cache that had `angleDeg: null` (NaN serialized through JSON), which then
// crashed Inspector via `fmt(null).toFixed(...)` as soon as Studio mounted.
// The v4 persist migration wipes any v2-or-earlier cache on rehydrate and
// resets to a BLANK project (SAMPLE_LAYERS are gone — fresh accounts start
// with zero layers), with no console errors.
test('studio recovers from a corrupted v2 cache', async ({ freshPage: page }) => {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (
      text.includes('Failed to load resource') ||
      text.includes('favicon') ||
      text.includes('hot-update')
    ) return;
    errors.push(text);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));

  // Seed the bad cache BEFORE the app boots, scoped to the namespace key the
  // store will use after login (`ink.design::<ns>` from namespacedStorage).
  // The dev login generates a fresh account; we don't know its hash yet, so a
  // setItem trap keeps every ink.design:: key pinned to the bad payload until
  // rehydrate has had a chance to read it.
  await page.addInitScript(() => {
    const badV2 = JSON.stringify({
      state: {
        layers: [
          {
            id: 'corrupt-1',
            name: 'corrupt · null angle',
            angleDeg: null,
            x: 7,
            y: null,
            widthCm: 3.73,
            heightCm: 20.64,
            rotation: 0,
            wrapCorrection: 0.6,
            opacity: 1,
            fillMode: 'blackwork',
            locked: false,
            hidden: false,
            swatch: '#e7563a',
          },
        ],
        selectedId: 'corrupt-1',
        tool: 'select',
        showGrid: true,
        snapToGrid: true,
        zoom: 1,
      },
      version: 2,
    });
    const original = window.localStorage.setItem.bind(window.localStorage);
    window.localStorage.setItem = function (key: string, value: string) {
      // Don't let the live store overwrite our seed before rehydrate has a
      // chance to read it.
      if (key.startsWith('ink.design::') && !key.includes('__seeded__')) {
        return original(key, badV2);
      }
      return original(key, value);
    };
    original('ink.design::pretest', badV2);
  });

  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  // The 3D-arm workspace is the studio surface; the eyebrow proves it mounted
  // without exploding on the corrupt seed.
  await expect(page.getByText('3D preview')).toBeVisible({ timeout: 15_000 });

  // Give react-three a tick to boot.
  await page.waitForTimeout(800);

  // After the v4 migrate, the corrupt v2 cache is wiped and the project is
  // BLANK: zero layers, and the studio shows the first-run empty-state card.
  const layerCount = await page.evaluate(() => {
    const store = (window as unknown as {
      __designStore?: { getState: () => { layers: unknown[] } };
    }).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    return store.getState().layers.length;
  });
  expect(layerCount).toBe(0);
  await expect(page.getByTestId('studio-empty-state')).toBeVisible();

  expect(errors, errors.join('\n')).toEqual([]);
});
