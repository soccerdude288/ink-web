import { test, expect, createAccount } from './fixtures';

// "Plan my sleeve" placement geometry (src/lib/sleeve/place.ts) — pure
// functions, no store/DOM, tested in the browser context via dynamic import
// (same shape as reference-sheet.spec.ts's buildReferenceSheetHtml tests).
//
// These specs exist to pin down the one thing most likely to be gotten
// wrong: collision must be computed in DEGREES at each piece's own y, never
// in cm, because the same physical width spans a different angle depending
// on local circumference (38cm at the shoulder vs 17.5cm at the wrist).

test('halfSpanDeg: same width spans more degrees at the wrist than the shoulder', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const place = await import('/src/lib/sleeve/place.ts');
    const arm = await import('/src/lib/arm.ts');
    // DEFAULT_ARM: shoulder 38cm circumference, wrist 17.5cm. A 9cm piece
    // centered at the shoulder (y=0) vs centered at the wrist (y=59.5, the
    // bottom of shoulderToElbow(33) + elbowToWrist(26.5)).
    const shoulderHalf = place.halfSpanDeg(9, 0, arm.DEFAULT_ARM);
    const wristHalf = place.halfSpanDeg(9, 59.5, arm.DEFAULT_ARM);
    return { shoulderHalf, wristHalf };
  });

  expect(result.wristHalf).toBeGreaterThan(result.shoulderHalf);
  // 180 * 9 / 38 ≈ 42.6°, 180 * 9 / 17.5 ≈ 92.6° — not just "greater", but
  // roughly double, matching the circumference ratio (38 / 17.5 ≈ 2.17).
  expect(result.shoulderHalf).toBeCloseTo((180 * 9) / 38, 5);
  expect(result.wristHalf).toBeCloseTo((180 * 9) / 17.5, 5);
});

test('collides: angular + vertical overlap, wrap-around at ±180, and y-separation', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const place = await import('/src/lib/sleeve/place.ts');
    const arm = await import('/src/lib/arm.ts');
    const A = arm.DEFAULT_ARM;

    // Two 9cm-wide, 12cm-tall pieces at the same angle, y ranges overlapping
    // ([40,52] vs [42,54]) — must collide.
    const sameYSameAngle = place.collides(
      { angleDeg: 0, y: 40, widthCm: 9, heightCm: 12 },
      { angleDeg: 0, y: 42, widthCm: 9, heightCm: 12 },
      A,
    );

    // Same two pieces, but B moved far down the arm (y=100) — angularly they
    // still fully overlap (same angleDeg), but there's no vertical overlap
    // at all, so this must NOT collide. Proves collision needs BOTH axes.
    const wellSeparatedY = place.collides(
      { angleDeg: 0, y: 40, widthCm: 9, heightCm: 12 },
      { angleDeg: 0, y: 100, widthCm: 9, heightCm: 12 },
      A,
    );

    // 179° and -179° are 2° apart going the short way around the seam, not
    // 358° — naive |a-b| would wrongly call this clear. Same y range so the
    // only question is whether the angular wrap is handled.
    const wrapAround = place.collides(
      { angleDeg: 179, y: 40, widthCm: 9, heightCm: 12 },
      { angleDeg: -179, y: 40, widthCm: 9, heightCm: 12 },
      A,
    );

    // Two narrow (4cm) pieces on opposite sides of the arm (0° vs 180°, the
    // maximum possible angular separation) — must NOT collide.
    const oppositeSides = place.collides(
      { angleDeg: 0, y: 40, widthCm: 4, heightCm: 12 },
      { angleDeg: 180, y: 40, widthCm: 4, heightCm: 12 },
      A,
    );

    return { sameYSameAngle, wellSeparatedY, wrapAround, oppositeSides };
  });

  expect(result.sameYSameAngle).toBe(true);
  expect(result.wellSeparatedY).toBe(false);
  expect(result.wrapAround).toBe(true);
  expect(result.oppositeSides).toBe(false);
});

test('placeAll: anchors avoid each other and pre-existing ink, filler overlaps anchors, a full band is honestly unplaced', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const place = await import('/src/lib/sleeve/place.ts');
    const arm = await import('/src/lib/arm.ts');
    const A = arm.DEFAULT_ARM;

    // --- Two anchors in a roomy band must land at different spots. ---
    const roomyBand = { yMin: 0, yMax: 60, angleCandidates: [0, 90, -90, 180] };
    const roomy = place.placeAll(
      [
        { id: 'a1', role: 'anchor' as const, widthCm: 9, heightCm: 10, band: roomyBand },
        { id: 'a2', role: 'anchor' as const, widthCm: 9, heightCm: 10, band: roomyBand },
      ],
      A,
      [],
    );

    // --- A hidden pre-existing layer still blocks a new anchor from its
    // requested spot — "hidden" only means "not drawn", not "not there".
    // The new anchor's band starts at y=15, overlapping the obstacle
    // (y[20,30]); it must slide down past y=32 (obstacle bottom 30 + the
    // 2cm default gap) rather than land where it was asked. ---
    const hiddenObstacle = { angleDeg: 0, y: 20, widthCm: 9, heightCm: 10, role: 'anchor' as const };
    const blockedByHidden = place.placeAll(
      [{ id: 'a3', role: 'anchor' as const, widthCm: 9, heightCm: 10, band: { yMin: 15, yMax: 60, angleCandidates: [0] } }],
      A,
      [hiddenObstacle],
    );

    // --- Filler is allowed to overlap an anchor (that's the point of
    // filler) — placing a filler piece squarely on top of a1 must succeed,
    // landing exactly where it was asked (no need to dodge). ---
    const fillerBand = { yMin: 0, yMax: 60, angleCandidates: [0] };
    const withFiller = place.placeAll(
      [{ id: 'f1', role: 'filler' as const, widthCm: 5, heightCm: 5, band: fillerBand }],
      A,
      [{ angleDeg: 0, y: 2, widthCm: 9, heightCm: 10, role: 'anchor' as const }],
    );

    // --- A band too short for even one piece, with only one candidate
    // angle and default (bounded) shrinking, comes back unplaced with a
    // reason — never silently stacked on top of the first piece. ---
    const tightBand = { yMin: 0, yMax: 10, angleCandidates: [0] };
    const full = place.placeAll(
      [
        { id: 'b1', role: 'anchor' as const, widthCm: 9, heightCm: 8, band: tightBand },
        { id: 'b2', role: 'anchor' as const, widthCm: 9, heightCm: 8, band: tightBand },
      ],
      A,
      [],
    );

    return { roomy, blockedByHidden, withFiller, full };
  });

  // Two anchors placed, at different (angleDeg, y) — not stacked.
  expect(result.roomy.unplaced).toEqual([]);
  expect(result.roomy.placed).toHaveLength(2);
  const [p1, p2] = result.roomy.placed;
  expect(p1.angleDeg !== p2.angleDeg || p1.y !== p2.y).toBe(true);

  // A hidden pre-existing layer forced the new anchor off its requested
  // spot (y=15, the top of its band) — it had to slide past the obstacle's
  // bottom edge (30) plus the 2cm gap.
  expect(result.blockedByHidden.unplaced).toEqual([]);
  const placedNearObstacle = result.blockedByHidden.placed[0];
  expect(placedNearObstacle.y).not.toBe(15);
  expect(placedNearObstacle.y).toBeGreaterThanOrEqual(32);

  // Filler landed exactly on the anchor's spot — no dodging needed.
  expect(result.withFiller.unplaced).toEqual([]);
  expect(result.withFiller.placed[0]).toMatchObject({ angleDeg: 0, y: 0 });

  // Second anchor in the tight band is unplaced, with a human-readable
  // reason, and the first anchor placed cleanly (no overlap was produced).
  expect(result.full.placed).toHaveLength(1);
  expect(result.full.unplaced).toHaveLength(1);
  expect(result.full.unplaced[0].id).toBe('b2');
  expect(result.full.unplaced[0].reason).toMatch(/no free spot/);
});

test('placeAll: the band/zone clamp honours the shrink floor — moderate over-cap shrinks, extreme over-cap is honestly unplaced', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const place = await import('/src/lib/sleeve/place.ts');
    const arm = await import('/src/lib/arm.ts');
    const A = arm.DEFAULT_ARM;
    // Tall enough (14cm) that width — via maxWidthCm — is the binding
    // constraint for both pieces, so the expected fit factors are exact.
    const band = { yMin: 33, yMax: 47, angleCandidates: [180] };

    // --- Slightly over the anatomical cap: 10cm wide against an 8.4cm cap
    // is a 0.84x fit — above DEFAULT_SHRINK_STEPS' 0.7 floor, so it places,
    // uniformly scaled (aspect preserved), at the clamped size. ---
    const moderate = place.placeAll(
      [
        {
          id: 'moderate',
          role: 'anchor' as const,
          widthCm: 10,
          heightCm: 12,
          band,
          maxWidthCm: 8.4,
        },
      ],
      A,
      [],
    );

    // --- Way over the cap: a 20x24 request against the same 8.4cm cap would
    // need a 0.42x shrink. The clamp used to do exactly that silently (the
    // reported 20x25 koi rendering at 7.4x9.2cm while the plan kept quoting
    // full size); now it must come back unplaced with a reason naming the
    // floor. ---
    const extreme = place.placeAll(
      [
        {
          id: 'extreme',
          role: 'anchor' as const,
          widthCm: 20,
          heightCm: 24,
          band,
          maxWidthCm: 8.4,
        },
      ],
      A,
      [],
    );

    return { moderate, extreme };
  });

  // Placed at the cap, aspect intact, never below 70% of the request.
  expect(result.moderate.unplaced).toEqual([]);
  const placed = result.moderate.placed[0];
  expect(placed.widthCm).toBeCloseTo(8.4, 5);
  expect(placed.heightCm).toBeCloseTo(12 * (8.4 / 10), 5);
  expect(placed.widthCm / 10).toBeGreaterThanOrEqual(0.7);

  // The extreme piece is refused, not miniaturized.
  expect(result.extreme.placed).toEqual([]);
  expect(result.extreme.unplaced).toHaveLength(1);
  expect(result.extreme.unplaced[0].id).toBe('extreme');
  expect(result.extreme.unplaced[0].reason).toMatch(/below the 70% shrink floor/);
  expect(result.extreme.unplaced[0].reason).toMatch(/42%/);
});
