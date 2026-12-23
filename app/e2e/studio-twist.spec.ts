import { test, expect, createAccount, seedLayer } from './fixtures';

// Regression for the "twist feels backwards" bug. The arm's cylinder texture is
// X-mirrored (tex.repeat.x = -1) so the arm shows visible_rotation =
// -layer.rotation. The two-finger pinch+twist fed the raw screen-space finger
// angle straight into layer.rotation, so a CLOCKWISE finger twist rotated the
// piece COUNTER-clockwise on the arm. After the fix, a clockwise twist must
// DECREASE layer.rotation (→ clockwise on the arm).
test('two-finger twist turns the piece the same way the fingers turn', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  await page.getByRole('button', { name: 'studio', exact: true }).first().click();
  await expect(page.locator('canvas').first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(400);

  // Fresh accounts start blank — seed one layer for the twist to act on.
  await seedLayer(page, { name: 'twist target', y: 20, widthCm: 12, heightCm: 12 });
  await page.waitForTimeout(400);

  const result = await page.evaluate(async () => {
    const store = (window as unknown as {
      __designStore: {
        getState: () => {
          layers: Array<{ id: string; rotation: number }>;
          select: (id: string | null) => void;
          updateLayer: (id: string, patch: Record<string, unknown>) => void;
        };
      };
    }).__designStore;
    const ds = store.getState();
    const id = ds.layers[0].id;
    ds.select(id);
    ds.updateLayer(id, { rotation: 0 });
    await new Promise((r) => setTimeout(r, 150));

    const canvas = document.querySelector('canvas')!;
    const rect = canvas.getBoundingClientRect();
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    const opts = (pid: number, x: number, y: number) => ({
      pointerType: 'touch' as const,
      pointerId: pid,
      clientX: x,
      clientY: y,
      isPrimary: pid === 1,
      bubbles: true,
      cancelable: true,
    });
    const down = (pid: number, x: number, y: number) =>
      canvas.dispatchEvent(new PointerEvent('pointerdown', opts(pid, x, y)));
    const move = (pid: number, x: number, y: number) =>
      window.dispatchEvent(new PointerEvent('pointermove', opts(pid, x, y)));
    const up = (pid: number, x: number, y: number) =>
      window.dispatchEvent(new PointerEvent('pointerup', opts(pid, x, y)));

    // Two fingers horizontal (vector A→B points right, angle 0), then twist
    // CLOCKWISE on screen (Y is down): A up-left, B down-right → +45°.
    down(1, cx - 50, cy);
    down(2, cx + 50, cy);
    move(1, cx - 35, cy - 35);
    move(2, cx + 35, cy + 35);
    const rot = store.getState().layers.find((l) => l.id === id)!.rotation;
    up(1, cx, cy);
    up(2, cx, cy);
    return rot;
  });

  // Clockwise finger twist → clockwise on the arm → layer.rotation goes negative.
  expect(result).toBeLessThan(0);
});
