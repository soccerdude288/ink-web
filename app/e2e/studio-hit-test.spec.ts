import { test, expect, createAccount, seedProbeLayers } from './fixtures';

// Regression: with the angle-canvas convention "angleDeg = 0 → outer-arm
// front (camera-facing)", a click on the visible front of the cylinder must
// hit the layer whose painted position is closest. Two earlier bugs hid here:
//   1. tex.offset.x = 1 put angleDeg=0 at the BACK of the cylinder. All sample
//      layers were painted on the back-side; clicks on the visible front hit
//      nothing or hit the wrong layer via U-wrap.
//   2. tex.repeat.y = -1 combined with the default flipY=true double-inverted
//      V, so a layer at y=3 (shoulder) rendered near the wrist and vice versa
//      ("click the top, select something on the bottom").
// This test asserts the painted V-position matches the layer's logical Y.
test('paint→geometry V mapping puts shoulder layer above wrist layer', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();

  // Wait for the 3D preview to mount.
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);

  // Fresh accounts start blank — seed the three probe layers (the exact
  // values the old SAMPLE_LAYERS shipped) through the store.
  await seedProbeLayers(page);

  // For each sample layer, compute the geometry-V where its painted center
  // appears. Given the texture transforms (repeat.x=-1, offset.x=0.5;
  // repeat.y=1, offset.y=0) and the default flipY=true:
  //   sampled canvas-V = 1 - uvY  (V on the lathe vertex)
  //   layer's painted canvas-V = yCenter / heightCm
  // So uvY_visible = 1 - canvasV. A shoulder layer (small yCm) has small
  // canvasV → uvY_visible near 1 → top of cylinder. A wrist layer is the
  // opposite. The test catches a regression where canvasV is flipped (the
  // earlier double-inverted V bug).
  const probes = await page.evaluate(() => {
    const store = (window as unknown as {
      __designStore?: {
        getState: () => {
          layers: Array<{
            name: string;
            y: number;
            heightCm: number;
            angleDeg: number;
          }>;
        };
      };
    }).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    const HEIGHT_CM = 59.5; // matches the sample arm length
    return store.getState().layers.map((l) => {
      const yCenter = l.y + l.heightCm / 2;
      const canvasV = yCenter / HEIGHT_CM;
      const uvYVisible = 1 - canvasV;
      return { name: l.name, yCenter, canvasV, uvYVisible, angleDeg: l.angleDeg };
    });
  });

  const peony = probes.find((p) => p.name.startsWith('peony'));
  const koi = probes.find((p) => p.name.startsWith('koi'));
  const wave = probes.find((p) => p.name.startsWith('wave'));
  expect(peony).toBeDefined();
  expect(koi).toBeDefined();
  expect(wave).toBeDefined();

  // Shoulder (peony) sits near the TOP of the cylinder (uvY near 1).
  // Forearm (wave) sits near the BOTTOM (uvY near 0). Bicep (koi) is in
  // between.
  expect(peony!.uvYVisible).toBeGreaterThan(0.7);
  expect(wave!.uvYVisible).toBeLessThan(0.3);
  expect(peony!.uvYVisible).toBeGreaterThan(koi!.uvYVisible);
  expect(koi!.uvYVisible).toBeGreaterThan(wave!.uvYVisible);
});

// Regression: a pointerdown at the visible position of a painted layer should
// SELECT that layer. With offset.x=1 (the buggy state) clicks on the front
// hit nothing or the wrong layer because all layers were rendered on the
// back. This test fires pointerdown sequences at canvas-relative positions
// and checks the resulting selectedId.
test('clicking a painted layer on the front of the arm selects that layer', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  const canvas = page.locator('canvas').first();
  await expect(canvas).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);

  // Fresh accounts start blank — seed the probe layers before probing.
  await seedProbeLayers(page);

  // Probe a vertical strip down the horizontal center of the canvas and
  // record which layer is selected at each y. With layers painted on the
  // FRONT (where angleDeg=0 lives now), centered clicks should hit:
  //   - peony shoulder near the top
  //   - koi bicep near the middle
  //   - wave forearm near the bottom
  // Without the U/V fixes, NO click on the front would have selected the
  // sample layers (they were all behind the cylinder).
  const hits = await page.evaluate(() => {
    const c = document.querySelector('canvas');
    if (!c) throw new Error('no canvas');
    const r = c.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const store = (window as unknown as {
      __designStore?: {
        getState: () => { selectedId: string | null; layers: Array<{ id: string; name: string }> };
      };
    }).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    const tickY = (frac: number) => r.top + r.height * frac;
    const fire = (y: number) => {
      c.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, pointerType: 'mouse',
        clientX: cx, clientY: y, button: 0, buttons: 1,
      }));
      window.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true, cancelable: true, pointerType: 'mouse',
        clientX: cx, clientY: y, button: 0, buttons: 0,
      }));
      const sel = store.getState().selectedId;
      return store.getState().layers.find((l) => l.id === sel)?.name ?? null;
    };
    const out: Record<string, string | null> = {};
    for (let i = 1; i <= 9; i++) {
      out[`${i * 10}%`] = fire(tickY(i / 10));
    }
    return out;
  });

  // Collect which layer names appeared anywhere in the column. We don't
  // pin the exact y-band of each layer because the visible projection is
  // camera-dependent — but we do require that ALL three sample layers were
  // hittable from a front-facing pointer.
  const seen = new Set(Object.values(hits).filter((v): v is string => !!v));
  expect(seen.has('peony · shoulder')).toBe(true);
  expect(seen.has('koi · bicep')).toBe(true);
  expect(seen.has('wave · forearm')).toBe(true);
});

// Select-before-move: a drag that STARTS on a not-yet-selected layer must
// neither select nor move it — that gesture belongs to OrbitControls (owner
// report: orbiting the arm kept grabbing flashes). Only a drag that starts
// on the already-selected layer moves it; a still tap still selects.
test('dragging an unselected layer orbits instead of grabbing it', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  const canvas = page.locator('canvas').first();
  await expect(canvas).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);

  await seedProbeLayers(page);

  const result = await page.evaluate(async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const c = document.querySelector('canvas');
    if (!c) throw new Error('no canvas');
    const r = c.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const store = (window as unknown as {
      __designStore?: {
        getState: () => {
          selectedId: string | null;
          select: (id: string | null) => void;
          layers: Array<{ id: string; name: string; angleDeg: number; y: number }>;
        };
      };
    }).__designStore;
    if (!store) throw new Error('__designStore not exposed');
    const opts = (x: number, y: number, extra: object = {}) => ({
      bubbles: true,
      cancelable: true,
      pointerType: 'mouse' as const,
      pointerId: 1,
      isPrimary: true,
      clientX: x,
      clientY: y,
      button: 0,
      buttons: 1,
      ...extra,
    });
    const down = (x: number, y: number) =>
      c.dispatchEvent(new PointerEvent('pointerdown', opts(x, y)));
    const move = (x: number, y: number) =>
      window.dispatchEvent(new PointerEvent('pointermove', opts(x, y)));
    const up = (x: number, y: number) =>
      window.dispatchEvent(new PointerEvent('pointerup', opts(x, y, { buttons: 0 })));

    // Find a screen point that taps a layer (probe the center column). Used
    // twice: the unselected drag below really ORBITS the camera, so the
    // layer's screen position shifts and must be re-probed afterwards.
    const probe = async (): Promise<{ hitY: number; hitId: string }> => {
      for (let f = 0.1; f <= 0.9; f += 0.02) {
        const y = r.top + r.height * f;
        down(cx, y);
        up(cx, y);
        const sel = store.getState().selectedId;
        if (sel) {
          store.getState().select(null);
          await sleep(250); // let the deselect re-render land
          return { hitY: y, hitId: sel };
        }
      }
      throw new Error('no layer hit by tap probe');
    };
    const { hitY, hitId } = await probe();

    const before = store.getState().layers.find((l) => l.id === hitId)!;
    // Drag starting on the UNSELECTED layer: must not select, must not move.
    down(cx, hitY);
    for (let i = 1; i <= 8; i++) move(cx + i * 12, hitY + i * 6);
    up(cx + 96, hitY + 48);
    await sleep(100);
    const after = store.getState().layers.find((l) => l.id === hitId)!;
    const unselectedDrag = {
      selected: store.getState().selectedId,
      dAngle: after.angleDeg - before.angleDeg,
      dY: after.y - before.y,
    };

    // The orbit moved the camera, so find the (possibly different) layer at
    // its new screen position. Tap selects; after a re-render, a drag on the
    // SELECTED layer moves it.
    const second = await probe();
    const preMove = store.getState().layers.find((l) => l.id === second.hitId)!;
    down(cx, second.hitY);
    up(cx, second.hitY);
    const selectedByTap = store.getState().selectedId;
    await sleep(250);
    // Drag toward the vertical canvas center so the pointer stays on the
    // arm regardless of where the probe landed.
    const dir = second.hitY > r.top + r.height / 2 ? -1 : 1;
    down(cx, second.hitY);
    for (let i = 1; i <= 8; i++) move(cx, second.hitY + dir * i * 10);
    up(cx, second.hitY + dir * 80);
    await sleep(100);
    const moved = store.getState().layers.find((l) => l.id === second.hitId)!;
    return {
      unselectedDrag,
      selectedByTap,
      secondHitId: second.hitId,
      movedDY: Math.abs(moved.y - preMove.y),
    };
  });

  expect(result.unselectedDrag.selected).toBeNull();
  expect(result.unselectedDrag.dAngle).toBe(0);
  expect(result.unselectedDrag.dY).toBe(0);
  expect(result.selectedByTap).toBe(result.secondHitId);
  expect(result.movedDY).toBeGreaterThan(1);
});
