import { test, expect, createAccount } from './fixtures';

/**
 * Guards the geometric contract of the standalone Arm3D component as used
 * by /#/sandbox: the hand attaches at the BOTTOM of the cylinder (so the
 * shoulder reads up, hand reads down), and the lathe's surface normals
 * face OUTWARD (so the painted texture is visible on the outside of the
 * arm, not mirrored on the inside).
 *
 * Both invariants are read off `window.__arm3DDebug`, a small snapshot the
 * component writes after building geometry. This avoids depending on
 * WebGL pixel readback (which would require preserveDrawingBuffer:true).
 */

type Arm3DDebug = {
  shoulderCenterY: number;
  handCenterY: number;
  sampleVertex: { x: number; y: number; z: number };
  sampleNormal: { x: number; y: number; z: number };
};

test('sandbox renders + hand sits below shoulder + texture faces outward', async ({
  freshPage: page,
}) => {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const t = msg.text();
      if (
        t.includes('Failed to load resource') ||
        t.includes('favicon') ||
        t.includes('hot-update')
      ) {
        return;
      }
      errors.push(t);
    }
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));

  // Sign in first: the sandbox isn't account-dependent, but the sign-in screen
  // is between us and the route.
  await createAccount(page);
  await page.goto('/#/sandbox');

  // Sandbox-specific UI is visible.
  await expect(page.getByRole('heading', { name: /Arm3D sandbox/i })).toBeVisible();
  await expect(page.getByText(/wrist flex/i)).toBeVisible();
  await expect(page.getByText(/forearm rotation/i)).toBeVisible();

  // Let react-three boot + build the geometry + write the debug snapshot.
  const debug = await page.waitForFunction(
    () => (window as unknown as { __arm3DDebug?: Arm3DDebug }).__arm3DDebug,
    null,
    { timeout: 10_000 },
  );
  const snap = (await debug.jsonValue()) as Arm3DDebug;

  // CONDITION 1 — hand at the bottom: the hand group's pivot sits BELOW
  // the shoulder cap's center in world Y. (Both values are in the
  // cylinder group's local frame, before the parent's slight tilt.)
  expect(
    snap.handCenterY,
    `handCenterY (${snap.handCenterY}) should be < shoulderCenterY (${snap.shoulderCenterY})`,
  ).toBeLessThan(snap.shoulderCenterY);

  // CONDITION 2 — texture wraps outside: the sampled vertex sits on the
  // +X side of the cylinder, so its outward normal must have a clearly
  // positive X component. If the lathe winding flips, this goes negative
  // and the texture renders on the inside of the arm.
  expect(
    snap.sampleVertex.x,
    'sample vertex should be on the +X side (sanity check)',
  ).toBeGreaterThan(0);
  expect(
    snap.sampleNormal.x,
    `sampleNormal.x (${snap.sampleNormal.x}) must be > 0 — outward normal on +X side. If negative the lathe winding is inverted and the texture is rendering on the INSIDE of the arm.`,
  ).toBeGreaterThan(0.5);

  // No app-level console errors fired.
  expect(errors, errors.join('\n')).toEqual([]);
});
