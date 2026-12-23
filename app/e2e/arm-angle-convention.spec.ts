import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, createAccount, seedLayer } from './fixtures';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Settles, EMPIRICALLY, what Layer.angleDeg = 0 means on the arm cylinder.
//
// Three sources in the tree disagree about this (src/lib/types.ts, Arm3D.tsx,
// referenceSheet.ts say "0 = outer-arm front"; a separate chain of comments
// about the default pose — palm forward, fingers curl toward +Z, +Z labeled
// "inner-forearm" — implies 0 lands on the INNER/palmar side instead). Rather
// than trust any comment (they've been wrong before — see the paint→geometry
// U/V history in studio-hit-test.spec.ts), this test asks the running app
// directly: seed one layer at angleDeg=0 and one at angleDeg=180, leave the
// camera at its default home pose, and use the app's OWN hit-test path
// (pointerdown → designStore.selectedId, exactly like studio-hit-test.spec.ts)
// to find out which one a front-facing click can ever reach.
//
// The cylinder is single-sided (MeshStandardMaterial side: THREE.FrontSide),
// so a raycast from the default camera can only ever intersect the near wall
// — whichever angleDeg is painted there is reachable, the one painted at the
// back (180° away) is not. That gives a deterministic, non-visual oracle:
// if the convention ever flips, one of the two assertions below inverts.
test('angleDeg=0 renders on the camera-facing side of the default view, angleDeg=180 does not', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();

  const canvas = page.locator('canvas').first();
  await expect(canvas).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);

  // Two probe layers, same size/position as the koi·bicep probe layer that
  // studio-hit-test.spec.ts already proves is hittable from the front — only
  // the angleDeg differs. Distinct swatches make them visually distinguishable
  // in the screenshot evidence below.
  await seedLayer(page, {
    name: 'probe · angleDeg=0',
    angleDeg: 0,
    y: 18,
    widthCm: 11,
    heightCm: 18,
    rotation: 0,
    wrapCorrection: 0.6,
    fillMode: 'blackwork',
    swatch: '#ff2d55', // hot red
  });
  await seedLayer(page, {
    name: 'probe · angleDeg=180',
    angleDeg: 180,
    y: 18,
    widthCm: 11,
    heightCm: 18,
    rotation: 0,
    wrapCorrection: 0.6,
    fillMode: 'blackwork',
    swatch: '#2d7dff', // bright blue
  });
  await page.waitForTimeout(600); // texture repaint under SwiftShader

  // Deselect whichever probe addLayer() auto-selected, and do NOT touch the
  // camera/orbit controls — this must reflect the untouched default view.
  await page.evaluate(() => {
    const store = (
      window as unknown as { __designStore?: { getState: () => { select: (id: string | null) => void } } }
    ).__designStore;
    store?.getState().select(null);
  });

  // Human-checkable evidence: whichever probe color is visible in this
  // screenshot IS the one facing the camera at the default view. Resolved
  // to an absolute path (rather than a bare relative one) so it lands next
  // to the other suite output regardless of the process's cwd.
  const screenshotPath = path.join(__dirname, '..', 'test-results', 'arm-angle-convention.png');
  await page.screenshot({ path: screenshotPath });
  console.log('[arm-angle-convention] screenshot saved to', screenshotPath);

  // Probe a vertical strip down the horizontal center of the canvas — same
  // technique as studio-hit-test.spec.ts's front-hit-test — and record which
  // probe (if either) a front-facing pointerdown reaches at each y.
  const hits = await page.evaluate(() => {
    const c = document.querySelector('canvas');
    if (!c) throw new Error('no canvas');
    const r = c.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const store = (
      window as unknown as {
        __designStore?: {
          getState: () => {
            selectedId: string | null;
            layers: Array<{ id: string; name: string }>;
            select: (id: string | null) => void;
          };
        };
      }
    ).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    const fire = (y: number) => {
      c.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse',
          clientX: cx,
          clientY: y,
          button: 0,
          buttons: 1,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          pointerType: 'mouse',
          clientX: cx,
          clientY: y,
          button: 0,
          buttons: 0,
        }),
      );
      const sel = store.getState().selectedId;
      const name = store.getState().layers.find((l) => l.id === sel)?.name ?? null;
      // Deselect between probes so a hit doesn't linger and get misread as a
      // hit at the next y.
      store.getState().select(null);
      return name;
    };
    const out: Record<string, string | null> = {};
    for (let i = 1; i <= 19; i++) {
      const frac = i / 20; // 5% .. 95%
      out[`${Math.round(frac * 100)}%`] = fire(r.top + r.height * frac);
    }
    return out;
  });

  const seen = new Set(Object.values(hits).filter((v): v is string => !!v));

  // Surfaced in the test report as the human-readable record of what a
  // front-facing click actually found.
  console.log('[arm-angle-convention] hits by y%:', JSON.stringify(hits, null, 2));

  // The layer painted on the camera-facing side of the cylinder must be
  // reachable by at least one front-facing click.
  expect(seen.has('probe · angleDeg=0')).toBe(true);
  // The layer painted 180° away, on the far side, must NEVER be reachable —
  // the material is single-sided (FrontSide) and the default camera never
  // orbits, so a raycast from it can only ever hit the near wall.
  expect(seen.has('probe · angleDeg=180')).toBe(false);
});
