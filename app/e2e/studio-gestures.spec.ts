import { test, expect, createAccount, getDraftsState, seedLayer } from './fixtures';

// Studio gesture honesty:
//   1. The drawn corner pips are REAL resize grips — dragging one scales the
//      piece and does NOT orbit the camera.
//   2. A two-finger pinch that starts OFF the selected piece is a camera
//      zoom, not a piece resize (the old code hijacked every pinch while
//      anything was selected).
//   3. A one-time coach mark teaches the gestures on first selection, then
//      never again.
//
// The companion regression for pinch-ON-piece (twist direction) lives in
// studio-twist.spec.ts. Arm3D exposes window.__arm3DTest (camera position +
// the selected layer's screen-space grips) so these specs can aim synthetic
// pointers at real pips.

type Grip = { x: number; y: number; centerX: number; centerY: number };
type ArmTest = { cameraPos: () => number[]; grips: () => Grip[] };
type LayerSnap = {
  id: string;
  angleDeg: number;
  y: number;
  widthCm: number;
  heightCm: number;
  rotation: number;
};

type PlanPieceSnap = {
  id: string;
  layerId?: string;
  widthCm: number;
  heightCm: number;
  manualDrop?: { angleDeg: number; y: number };
};

declare global {
  interface Window {
    __arm3DTest?: ArmTest;
    __designStore?: {
      getState: () => {
        layers: LayerSnap[];
        selectedId: string | null;
        select: (id: string | null) => void;
      };
    };
    __sleevePlanStore?: {
      getState: () => {
        plans: Record<string, { pieces: PlanPieceSnap[] }>;
        setPlan: (draftId: string, plan: unknown) => void;
      };
    };
  }
}

test('corner-grip drag resizes the piece without orbiting the camera', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(400);

  // addLayer auto-selects, so the grips are live right after seeding.
  await seedLayer(page, { name: 'grip target', y: 20, widthCm: 12, heightCm: 12 });
  await page.waitForTimeout(500);

  const result = await page.evaluate(async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const t = window.__arm3DTest;
    const store = window.__designStore;
    if (!t || !store) throw new Error('__arm3DTest / __designStore not exposed');
    const before = { ...store.getState().layers[0] };
    const camBefore = t.cameraPos();
    const grips = t.grips();
    if (grips.length === 0) throw new Error('no grips for the selected layer');
    const g = grips[0];
    // Outward direction: center → grip, extended. Screen-distance ratio to
    // the center drives the scale, so moving outward must grow the piece.
    const len = Math.hypot(g.x - g.centerX, g.y - g.centerY) || 1;
    const ux = (g.x - g.centerX) / len;
    const uy = (g.y - g.centerY) / len;

    const canvas = document.querySelector('canvas')!;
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
    canvas.dispatchEvent(new PointerEvent('pointerdown', opts(g.x, g.y)));
    for (let i = 1; i <= 6; i++) {
      window.dispatchEvent(
        new PointerEvent('pointermove', opts(g.x + ux * i * 10, g.y + uy * i * 10)),
      );
      await sleep(16);
    }
    window.dispatchEvent(
      new PointerEvent('pointerup', opts(g.x + ux * 60, g.y + uy * 60, { buttons: 0 })),
    );
    await sleep(150);
    const after = { ...store.getState().layers[0] };
    const camAfter = t.cameraPos();
    return { before, after, camBefore, camAfter };
  });

  // The piece grew (uniform scale), stayed put, and kept its rotation.
  expect(result.after.widthCm).toBeGreaterThan(result.before.widthCm * 1.1);
  expect(result.after.heightCm).toBeGreaterThan(result.before.heightCm * 1.1);
  expect(result.after.angleDeg).toBeCloseTo(result.before.angleDeg, 5);
  expect(result.after.y).toBeCloseTo(result.before.y, 5);
  expect(result.after.rotation).toBeCloseTo(result.before.rotation, 5);
  // The camera did NOT orbit — this exact gesture used to grab OrbitControls.
  for (let i = 0; i < 3; i++) {
    expect(result.camAfter[i]).toBeCloseTo(result.camBefore[i], 6);
  }
});

test('corner-grip resize of a plan block mirrors into the plan piece, and a reblock preserves it', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const ds = await getDraftsState(page);
  const draftId = ds.activeDraftId!;
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(400);

  // Two-piece plan on the INNER forearm (angle 0 — the side the default
  // camera faces, so the anchor's grips are on-screen). Sizes are inside
  // every cap, so the solver places them at exactly the requested cm.
  const now = Date.now();
  const plan = {
    id: 'plan_gesture',
    draftId,
    theme: 'gesture mirror test',
    artDirection: {
      style: 'Fine line',
      fill: 'outline+greywash',
      tone: 'neutral',
      lineWeight: 'medium',
      preamble: '',
    },
    pieces: [
      {
        id: 'pc_anchor',
        title: 'anchor block',
        role: 'anchor',
        zone: 'upper-inner-forearm',
        subject: 'botanical',
        motifs: ['fern'],
        composition: 'centered',
        prompt: '',
        widthCm: 8,
        heightCm: 8,
        order: 0,
        sittingIndex: 0,
        estHours: 2,
        status: 'planned',
        flowNote: '',
      },
      {
        id: 'pc_filler',
        title: 'filler block',
        role: 'filler',
        zone: 'lower-inner-forearm',
        subject: 'geometric',
        motifs: ['dots'],
        composition: 'centered',
        prompt: '',
        widthCm: 5,
        heightCm: 5,
        order: 1,
        sittingIndex: 0,
        estHours: 1,
        status: 'planned',
        flowNote: '',
      },
    ],
    sittings: [{ index: 0, label: 'sitting 1', estHours: 3 }],
    createdAt: now,
    updatedAt: now,
  };
  await page.evaluate(
    async ({ draftId, plan }) => {
      window.__sleevePlanStore!.getState().setPlan(draftId, plan);
      const blockout = await import('/src/lib/sleeve/blockout.ts');
      const arm = await import('/src/lib/arm.ts');
      blockout.applyBlockout(plan as never, arm.DEFAULT_ARM);
    },
    { draftId, plan },
  );
  await expect(page.getByTestId('plan-piece-pc_anchor')).toBeVisible();

  // Select the anchor's layer (applyBlockout's last addLayer auto-selected
  // the filler) and corner-drag its grip outward — same synthetic-pointer
  // recipe as the resize test above.
  const result = await page.evaluate(async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const t = window.__arm3DTest;
    const design = window.__designStore;
    const plans = window.__sleevePlanStore;
    if (!t || !design || !plans) throw new Error('test stores not exposed');
    const planState = () => Object.values(plans.getState().plans)[0];
    const anchorPiece = planState().pieces.find((p) => p.id === 'pc_anchor')!;
    const layerId = anchorPiece.layerId!;
    design.getState().select(layerId);
    await sleep(500);

    const before = { ...design.getState().layers.find((l) => l.id === layerId)! };
    const grips = t.grips();
    if (grips.length === 0) throw new Error('no grips for the selected plan layer');
    const g = grips[0];
    const len = Math.hypot(g.x - g.centerX, g.y - g.centerY) || 1;
    const ux = (g.x - g.centerX) / len;
    const uy = (g.y - g.centerY) / len;

    const canvas = document.querySelector('canvas')!;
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
    canvas.dispatchEvent(new PointerEvent('pointerdown', opts(g.x, g.y)));
    for (let i = 1; i <= 6; i++) {
      window.dispatchEvent(
        new PointerEvent('pointermove', opts(g.x + ux * i * 10, g.y + uy * i * 10)),
      );
      await sleep(16);
    }
    window.dispatchEvent(
      new PointerEvent('pointerup', opts(g.x + ux * 60, g.y + uy * 60, { buttons: 0 })),
    );
    await sleep(200);

    const layerAfter = { ...design.getState().layers.find((l) => l.id === layerId)! };
    const pieceAfter = JSON.parse(
      JSON.stringify(planState().pieces.find((p) => p.id === 'pc_anchor')!),
    );
    return { layerId, before, layerAfter, pieceAfter };
  });

  // The gesture grew the layer, and the plan piece mirrors the layer EXACTLY
  // — the grips' output is plan truth now, not something a reblock discards.
  expect(result.layerAfter.widthCm).toBeGreaterThan(result.before.widthCm * 1.1);
  expect(result.pieceAfter.widthCm).toBe(result.layerAfter.widthCm);
  expect(result.pieceAfter.heightCm).toBe(result.layerAfter.heightCm);
  // The gesture also pinned the piece where it sits (manualDrop), so the
  // solver routes around it instead of re-solving it.
  expect(result.pieceAfter.manualDrop).toBeTruthy();
  expect(result.pieceAfter.manualDrop.angleDeg).toBeCloseTo(result.layerAfter.angleDeg, 5);
  expect(result.pieceAfter.manualDrop.y).toBeCloseTo(result.layerAfter.y, 5);

  // An UNRELATED plan edit (re-zoning the filler) re-runs the whole blockout
  // — the hand-resized anchor must come through untouched.
  await page.getByTestId('plan-piece-pc_filler-zone').selectOption('lower-outer-forearm');
  await page.waitForTimeout(300);
  const preserved = await page.evaluate((layerId) => {
    const design = window.__designStore!;
    const plans = window.__sleevePlanStore!;
    const layer = design.getState().layers.find((l) => l.id === layerId)!;
    const piece = Object.values(plans.getState().plans)[0].pieces.find(
      (p) => p.id === 'pc_anchor',
    )!;
    return JSON.parse(JSON.stringify({ layer, piece }));
  }, result.layerId);
  expect(preserved.layer.widthCm).toBeCloseTo(result.layerAfter.widthCm, 5);
  expect(preserved.layer.heightCm).toBeCloseTo(result.layerAfter.heightCm, 5);
  expect(preserved.layer.angleDeg).toBeCloseTo(result.layerAfter.angleDeg, 5);
  expect(preserved.layer.y).toBeCloseTo(result.layerAfter.y, 5);
  expect(preserved.piece.widthCm).toBeCloseTo(result.layerAfter.widthCm, 5);
  expect(preserved.piece.heightCm).toBeCloseTo(result.layerAfter.heightCm, 5);
});

test('two-finger pinch off the piece zooms the camera and leaves the piece alone', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(400);

  // Piece up at the shoulder; the pinch happens far below it (forearm /
  // background) — outside even the fat-finger ownership slack.
  await seedLayer(page, { name: 'shoulder piece', y: 3, widthCm: 10, heightCm: 8 });
  await page.waitForTimeout(500);

  const result = await page.evaluate(async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const t = window.__arm3DTest;
    const store = window.__designStore;
    if (!t || !store) throw new Error('__arm3DTest / __designStore not exposed');
    const before = { ...store.getState().layers[0] };
    const camBefore = t.cameraPos();

    const canvas = document.querySelector('canvas')!;
    const r = canvas.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const py = r.top + r.height * 0.78; // lower canvas, far from the shoulder
    const opts = (pid: number, x: number, y: number) => ({
      pointerType: 'touch' as const,
      pointerId: pid,
      clientX: x,
      clientY: y,
      isPrimary: pid === 1,
      bubbles: true,
      cancelable: true,
    });
    // Dispatch downs AND moves on the canvas so they bubble through the
    // document — OrbitControls' mid-gesture listeners live on ownerDocument.
    const fire = (type: string, pid: number, x: number, y: number) =>
      canvas.dispatchEvent(new PointerEvent(type, opts(pid, x, y)));
    fire('pointerdown', 1, cx - 40, py);
    fire('pointerdown', 2, cx + 40, py);
    for (let i = 1; i <= 6; i++) {
      fire('pointermove', 1, cx - 40 - i * 15, py);
      fire('pointermove', 2, cx + 40 + i * 15, py);
      await sleep(16);
    }
    fire('pointerup', 1, cx - 130, py);
    fire('pointerup', 2, cx + 130, py);
    await sleep(200);
    const after = { ...store.getState().layers[0] };
    const camAfter = t.cameraPos();
    return { before, after, camBefore, camAfter };
  });

  // Piece untouched — the pinch did NOT balloon it (an old bug).
  expect(result.after.widthCm).toBeCloseTo(result.before.widthCm, 5);
  expect(result.after.heightCm).toBeCloseTo(result.before.heightCm, 5);
  expect(result.after.rotation).toBeCloseTo(result.before.rotation, 5);
  // Camera dollied: enableZoom is always-true again.
  const moved = Math.hypot(
    result.camAfter[0] - result.camBefore[0],
    result.camAfter[1] - result.camBefore[1],
    result.camAfter[2] - result.camBefore[2],
  );
  expect(moved).toBeGreaterThan(0.005);
});

test('gesture coach mark shows on first selection, then never again', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(300);

  // First selection ever (addLayer auto-selects) → the pill appears.
  await seedLayer(page, { name: 'coach target', y: 18, widthCm: 10, heightCm: 10 });
  const coach = page.getByTestId('gesture-coach');
  await expect(coach).toBeVisible();

  // Tap dismisses it for good.
  await coach.click();
  await expect(coach).toHaveCount(0);

  // Re-selecting does not bring it back.
  await page.evaluate(() => {
    const s = window.__designStore!.getState();
    s.select(null);
    s.select(s.layers[0].id);
  });
  await page.waitForTimeout(400);
  await expect(coach).toHaveCount(0);

  // Nor does a full reload (persisted per device).
  await page.reload({ waitUntil: 'commit' });
  await expect(page.getByTestId('surface-switch')).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const s = window.__designStore!.getState();
    if (s.layers.length > 0) {
      s.select(null);
      s.select(s.layers[0].id);
    }
  });
  await page.waitForTimeout(400);
  await expect(coach).toHaveCount(0);
});
