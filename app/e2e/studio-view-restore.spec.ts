import { test, expect, createAccount } from './fixtures';
import type { Page } from '@playwright/test';

// studioViewStore: the camera pose, elbow bend,
// view-chip highlight, and landmark toggle survive a pieces↔studio round trip
// instead of resetting on every navigation; each body region restores its own
// pose; and the payoff-framing channel (frameStudioAt → requestFrame) still
// beats a stored pose while being consumed exactly once (watermark — a
// region-flip remount can never replay a stale frame).
//
// Mobile viewport: the elbow-cycle chip is mobile-only, and mobile is where
// the old full-remount reset hurt most. WebGL camera state isn't DOM-visible,
// so assertions go through window.__studioViewStore (exposed in dev builds
// like __designStore) plus the view-chip aria-pressed highlight, which is
// derived from the live camera azimuth by Arm3D's 100ms sampler — a real
// end-to-end proof the restored camera is where we left it.

test.use({ viewport: { width: 390, height: 844 } });

type Pose = { pos: [number, number, number]; target: [number, number, number] };
type ViewSnapshot = {
  camera: { arm?: Pose; back?: Pose };
  elbowDeg: number;
  viewId: string | null;
  povActive: boolean;
  landmarks: boolean;
  frameRequest: { angleDeg: number; seq: number; at: number } | null;
  consumedSeq: number;
};

async function viewState(page: Page): Promise<ViewSnapshot> {
  return page.evaluate(() => {
    const store = (
      window as unknown as { __studioViewStore?: { getState: () => unknown } }
    ).__studioViewStore;
    if (!store) throw new Error('__studioViewStore not exposed');
    const s = store.getState() as ViewSnapshot;
    return JSON.parse(
      JSON.stringify({
        camera: s.camera,
        elbowDeg: s.elbowDeg,
        viewId: s.viewId,
        povActive: s.povActive,
        landmarks: s.landmarks,
        frameRequest: s.frameRequest,
        consumedSeq: s.consumedSeq,
      }),
    ) as ViewSnapshot;
  });
}

/** The 'side' view chip (scoped to Arm3D's view pill — the surface switch has
 *  no 'side' entry, so exact-name matching is unambiguous). */
function sideChip(page: Page) {
  return page.getByRole('button', { name: 'side', exact: true });
}

async function gotoPieces(page: Page) {
  await page.getByRole('button', { name: 'pieces', exact: true }).first().click();
  await expect(page.getByTestId('surface-switch')).toHaveCount(0);
}

async function gotoStudio(page: Page) {
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.getByTestId('surface-switch')).toBeVisible({ timeout: 15_000 });
}

/** Click the 'side' chip and wait for the lerp to arrive + the pose to settle
 *  into the store (onArrived → settlePose). Side = world azimuth +90°, so the
 *  settled camera x is near the orbit radius. */
async function goSideAndSettle(page: Page) {
  await sideChip(page).click();
  await expect(sideChip(page)).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
  await expect
    .poll(
      async () => {
        const s = await viewState(page);
        return s.camera.arm ? s.camera.arm.pos[0] : 0;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThan(1.5);
}

function expectPoseClose(a: Pose, b: Pose, eps = 0.08) {
  for (let i = 0; i < 3; i++) {
    expect(Math.abs(a.pos[i] - b.pos[i]), `pos[${i}]`).toBeLessThan(eps);
    expect(Math.abs(a.target[i] - b.target[i]), `target[${i}]`).toBeLessThan(eps);
  }
}

test('camera pose, elbow, view chip and landmarks survive a pieces round trip', async ({
  freshPage: page,
}) => {
  await test.step('set up a distinctive view', async () => {
    await createAccount(page);
    await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(800); // let react-three boot

    await goSideAndSettle(page);

    // Zoom in a bit (wheel over the canvas → OrbitControls dolly + `end`
    // settle). No layers exist on a fresh account, so the wheel can't be
    // claimed by the resize gesture.
    await page.locator('canvas').first().hover();
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(400);

    // Elbow 30 → 60 → 90 on the mobile cycle chip.
    const elbow = page.getByTestId('elbow-cycle');
    await expect(elbow).toHaveText(/elbow 30°/);
    await elbow.click();
    await elbow.click();
    await expect(elbow).toHaveText(/elbow 90°/);

    // Landmarks off.
    const landmarksBtn = page.getByRole('button', { name: 'toggle landmarks' });
    await landmarksBtn.click();
    await expect(landmarksBtn).toHaveAttribute('aria-pressed', 'false');
  });

  const before = await viewState(page);
  expect(before.camera.arm).toBeTruthy();
  expect(before.elbowDeg).toBe(90);
  expect(before.landmarks).toBe(false);
  expect(before.viewId).toBe('side');

  await test.step('round trip to pieces and back', async () => {
    await gotoPieces(page);
    await gotoStudio(page);
  });

  await test.step('everything restored', async () => {
    // Give Arm3D's 100ms azimuth sampler time to override the initial chip
    // highlight — if the camera had actually reset to CAM_HOME, the sampler
    // would flip the highlight back to 'front' well within this window.
    await page.waitForTimeout(800);
    // The chip highlight is derived from the LIVE camera azimuth — side
    // pressed proves the restored camera faces the side, not CAM_HOME.
    await expect(sideChip(page)).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await expect(page.getByTestId('elbow-cycle')).toHaveText(/elbow 90°/);
    await expect(page.getByRole('button', { name: 'toggle landmarks' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  await test.step('settled pose is stable across another departure', async () => {
    await gotoPieces(page);
    const after = await viewState(page);
    expect(after.camera.arm).toBeTruthy();
    // restore → unmount-settle round trip must not drift the camera
    expectPoseClose(before.camera.arm!, after.camera.arm!);
    expect(after.elbowDeg).toBe(90);
  });
});

test('arm and back each restore their own pose across region flips', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(800);

  await goSideAndSettle(page);
  const armPose = (await viewState(page)).camera.arm!;

  // Flip to the back surface (arm unmounts → settle) and straight back.
  await page.getByTestId('surface-back').click();
  await expect(page.getByTestId('surface-back')).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(600);
  await page.getByTestId('surface-arm').click();
  await expect(page.getByTestId('surface-arm')).toHaveAttribute('aria-pressed', 'true');

  // Back surface stored its own pose on unmount; the arm pose is untouched.
  await expect
    .poll(async () => Boolean((await viewState(page)).camera.back), { timeout: 10_000 })
    .toBe(true);
  const s = await viewState(page);
  expectPoseClose(armPose, s.camera.arm!);
  // The remounted arm still faces the side — its pose was restored, not reset.
  // (Wait out the azimuth sampler so a reset camera would have flipped the
  // highlight back to 'front' before we assert.)
  await page.waitForTimeout(800);
  await expect(sideChip(page)).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
});

test('payoff framing beats the stored pose and is consumed exactly once', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(800);

  // Store a FRONT pose (the default view, settled via the front chip's
  // instant arrival), then leave.
  await page.getByRole('button', { name: 'front', exact: true }).click();
  await expect
    .poll(async () => Boolean((await viewState(page)).camera.arm), { timeout: 15_000 })
    .toBe(true);
  await gotoPieces(page);

  // A payoff flow queues a frame for angleDeg=-90 (world azimuth +90° — the
  // side view) exactly like frameStudioAt does.
  await page.evaluate(() => {
    const store = (
      window as unknown as {
        __studioViewStore?: { getState: () => { requestFrame: (a: number) => void } };
      }
    ).__studioViewStore;
    if (!store) throw new Error('__studioViewStore not exposed');
    store.getState().requestFrame(-90);
  });

  await gotoStudio(page);

  // Frame wins over the stored front pose: the arm mounts facing the side.
  await page.waitForTimeout(800); // sampler window — see above
  await expect(sideChip(page)).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });

  // Consumed-once watermark stamped.
  const s1 = await viewState(page);
  expect(s1.frameRequest).toBeTruthy();
  expect(s1.consumedSeq).toBe(s1.frameRequest!.seq);

  // Region-flip twice within the TTL: the stale frame must NOT re-consume —
  // the arm restores its (side-facing) stored pose and the watermark holds.
  await page.getByTestId('surface-back').click();
  await expect(page.getByTestId('surface-back')).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(400);
  await page.getByTestId('surface-arm').click();
  await expect(page.getByTestId('surface-arm')).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(800); // sampler window — see above
  await expect(sideChip(page)).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
  const s2 = await viewState(page);
  expect(s2.consumedSeq).toBe(s1.consumedSeq);
});
