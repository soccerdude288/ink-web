import { test, expect, createAccount } from './fixtures';

// src/lib/sleeve/zones.ts — the zone -> real-arm-geometry table (`zoneBand`)
// and the plan-level resolver built on top of it (`resolvePlan`). Pure
// functions, no store/DOM, tested in the browser context via dynamic import
// — same shape as sleeve-place.spec.ts, which this module calls into.
//
// These specs exist to pin down the two things most likely to be gotten
// wrong: bands must be FRACTIONS of the user's own arm (so they scale with
// real measurements, never absolute cm), and the inner/outer split must
// track arm.ts's empirically-settled angleDeg convention, not a guess.

test('zoneBand: all 13 zones sit inside the arm\'s real length, on DEFAULT_ARM', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const zones = await import('/src/lib/sleeve/zones.ts');
    const sleeveTypes = await import('/src/lib/sleeve/types.ts');
    const arm = await import('/src/lib/arm.ts');
    const A = arm.DEFAULT_ARM;
    const totalLengthCm = A.length.shoulderToElbow + A.length.elbowToWrist;

    const bands = sleeveTypes.SLEEVE_ZONES.map((zone: string) => {
      const band = zones.zoneBand(zone as never, A);
      return { zone, ...band };
    });

    return { bands, totalLengthCm, zoneCount: sleeveTypes.SLEEVE_ZONES.length };
  });

  expect(result.zoneCount).toBe(13);
  expect(result.bands).toHaveLength(13);

  for (const band of result.bands) {
    expect(band.yMinCm, `${band.zone} yMinCm`).toBeGreaterThanOrEqual(0);
    expect(band.yMaxCm, `${band.zone} yMaxCm`).toBeLessThanOrEqual(result.totalLengthCm + 1e-9);
    // A band that's inverted or zero-height has no usable space at all —
    // place.ts's clampToBand would clamp every piece's height to 0 and
    // silently unplace it.
    expect(band.yMaxCm, `${band.zone} yMaxCm > yMinCm`).toBeGreaterThan(band.yMinCm);
    expect(band.angleSpanDeg, `${band.zone} angleSpanDeg`).toBeGreaterThan(0);
  }
});

test('zoneBand: bands scale with the user\'s own measurements, not fixed cm', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const zones = await import('/src/lib/sleeve/zones.ts');
    const arm = await import('/src/lib/arm.ts');

    const small = arm.DEFAULT_ARM;
    // Double both segments — a fraction-based table should double every band
    // that's bounded by that segment; an absolute-cm table would not budge
    // (or would budge by some unrelated fixed amount).
    const big = {
      ...small,
      length: {
        shoulderToElbow: small.length.shoulderToElbow * 2,
        elbowToWrist: small.length.elbowToWrist * 2,
      },
    };

    // inner-bicep is bounded entirely within shoulderToElbow.
    const bicepSmall = zones.zoneBand('inner-bicep' as never, small);
    const bicepBig = zones.zoneBand('inner-bicep' as never, big);

    // lower-inner-forearm is bounded entirely within elbowToWrist (measured
    // from the elbow), so its SPAN (not its absolute y, which is offset by
    // shoulderToElbow) should double.
    const forearmSmall = zones.zoneBand('lower-inner-forearm' as never, small);
    const forearmBig = zones.zoneBand('lower-inner-forearm' as never, big);

    return {
      bicepSmall,
      bicepBig,
      forearmSmallSpan: forearmSmall.yMaxCm - forearmSmall.yMinCm,
      forearmBigSpan: forearmBig.yMaxCm - forearmBig.yMinCm,
    };
  });

  // Doubling shoulderToElbow doubles both edges of a band bounded entirely
  // within it (the band's origin, y=0 at the shoulder, doesn't move).
  expect(result.bicepBig.yMinCm).toBeCloseTo(result.bicepSmall.yMinCm * 2, 5);
  expect(result.bicepBig.yMaxCm).toBeCloseTo(result.bicepSmall.yMaxCm * 2, 5);

  // Doubling elbowToWrist doubles the WIDTH of a forearm-relative band.
  expect(result.forearmBigSpan).toBeCloseTo(result.forearmSmallSpan * 2, 5);
});

test('zoneBand: inner-* zones centre on INNER_ARM_DEG, outer-* zones on OUTER_ARM_DEG', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const zones = await import('/src/lib/sleeve/zones.ts');
    const arm = await import('/src/lib/arm.ts');
    const A = arm.DEFAULT_ARM;

    const innerZones = [
      'inner-bicep',
      'elbow-ditch',
      'upper-inner-forearm',
      'lower-inner-forearm',
      'wrist-inner',
    ];
    const outerZones = [
      'deltoid',
      'outer-bicep',
      'elbow-outer',
      'upper-outer-forearm',
      'lower-outer-forearm',
      'wrist-outer',
    ];

    return {
      innerCenters: innerZones.map((z) => zones.zoneBand(z as never, A).angleCenterDeg),
      outerCenters: outerZones.map((z) => zones.zoneBand(z as never, A).angleCenterDeg),
      innerArmDeg: arm.INNER_ARM_DEG,
      outerArmDeg: arm.OUTER_ARM_DEG,
      elbowDitchAvoid: zones.zoneBand('elbow-ditch' as never, A).avoid,
      wristInnerAvoid: zones.zoneBand('wrist-inner' as never, A).avoid,
      deltoidAvoid: zones.zoneBand('deltoid' as never, A).avoid,
    };
  });

  for (const center of result.innerCenters) {
    expect(center).toBe(result.innerArmDeg);
  }
  for (const center of result.outerCenters) {
    expect(center).toBe(result.outerArmDeg);
  }

  // The two genuinely painful/poor-healing/high-stretch zones are flagged;
  // an ordinary zone (deltoid) is not.
  expect(result.elbowDitchAvoid).toBe(true);
  expect(result.wristInnerAvoid).toBe(true);
  expect(result.deltoidAvoid).toBeFalsy();
});

test('resolvePlan: a realistic 10-piece plan places most pieces with no anchor-anchor overlap', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const zones = await import('/src/lib/sleeve/zones.ts');
    const place = await import('/src/lib/sleeve/place.ts');
    const arm = await import('/src/lib/arm.ts');
    const A = arm.DEFAULT_ARM;

    // A spread of zones/roles/sizes standing in for a real "plan my sleeve"
    // output — only the fields resolvePlan reads (id/role/zone/widthCm/
    // heightCm/manualDrop) are populated; the rest of PlannedPiece is UI/
    // planner bookkeeping this module never touches.
    const pieces = [
      { id: 'deltoid', role: 'anchor', zone: 'deltoid', widthCm: 10, heightCm: 8 },
      { id: 'outer-bicep', role: 'anchor', zone: 'outer-bicep', widthCm: 9, heightCm: 10 },
      { id: 'inner-bicep', role: 'support', zone: 'inner-bicep', widthCm: 8, heightCm: 9 },
      { id: 'bicep-wrap', role: 'connector', zone: 'bicep-wrap', widthCm: 12, heightCm: 8 },
      { id: 'elbow-outer', role: 'support', zone: 'elbow-outer', widthCm: 7, heightCm: 7 },
      { id: 'elbow-ditch', role: 'filler', zone: 'elbow-ditch', widthCm: 5, heightCm: 5 },
      { id: 'upper-outer-forearm', role: 'anchor', zone: 'upper-outer-forearm', widthCm: 9, heightCm: 9 },
      { id: 'upper-inner-forearm', role: 'support', zone: 'upper-inner-forearm', widthCm: 8, heightCm: 8 },
      { id: 'lower-outer-forearm', role: 'anchor', zone: 'lower-outer-forearm', widthCm: 8, heightCm: 8 },
      { id: 'wrist-outer', role: 'support', zone: 'wrist-outer', widthCm: 6, heightCm: 6 },
    ];
    const plan = { pieces };

    const resolved = zones.resolvePlan(plan as never, A);

    const anchorIds = new Set(pieces.filter((p) => p.role === 'anchor').map((p) => p.id));
    const placedById = new Map(resolved.placed.map((p) => [p.pieceId, p]));
    const anchorRects = [...anchorIds]
      .map((id) => placedById.get(id))
      .filter((p): p is NonNullable<typeof p> => !!p);

    let anyAnchorOverlap = false;
    for (let i = 0; i < anchorRects.length; i++) {
      for (let j = i + 1; j < anchorRects.length; j++) {
        if (place.collides(anchorRects[i], anchorRects[j], A)) anyAnchorOverlap = true;
      }
    }

    return {
      placedCount: resolved.placed.length,
      unplacedCount: resolved.unplaced.length,
      totalPieces: pieces.length,
      anchorsPlaced: anchorRects.length,
      anchorsExpected: anchorIds.size,
      anyAnchorOverlap,
    };
  });

  expect(result.totalPieces).toBe(10);
  // "Most" placed, not necessarily all — a tight band + a bad roll of the
  // shrink ladder is an acceptable honest failure, per place.ts's contract.
  expect(result.placedCount).toBeGreaterThanOrEqual(8);
  expect(result.unplacedCount).toBe(result.totalPieces - result.placedCount);
  // Every anchor placed (they have generously separated, non-overlapping
  // bands by construction) and none of them overlap each other.
  expect(result.anchorsPlaced).toBe(result.anchorsExpected);
  expect(result.anyAnchorOverlap).toBe(false);
});

test('resolvePlan: a manualDrop pins the piece exactly there and blocks other pieces from it', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const zones = await import('/src/lib/sleeve/zones.ts');
    const arm = await import('/src/lib/arm.ts');
    const A = arm.DEFAULT_ARM;

    // Drop a piece somewhere its OWN zone would never place it (deltoid's
    // band tops out around y=9.24 on DEFAULT_ARM), to prove manualDrop wins
    // over the zone table rather than being merged/ignored.
    const plan = {
      pieces: [
        {
          id: 'dragged',
          role: 'anchor',
          zone: 'deltoid',
          widthCm: 9,
          heightCm: 10,
          manualDrop: { angleDeg: 45, y: 40 },
        },
        // A second anchor whose whole band would otherwise start right on
        // top of the dragged piece's spot — it must be pushed off y=40.
        {
          id: 'crowded',
          role: 'anchor',
          zone: 'upper-outer-forearm',
          widthCm: 9,
          heightCm: 10,
        },
      ],
    };

    const resolved = zones.resolvePlan(plan as never, A);
    const dragged = resolved.placed.find((p) => p.pieceId === 'dragged');
    const crowded = resolved.placed.find((p) => p.pieceId === 'crowded');
    return { dragged, crowded };
  });

  expect(result.dragged).toMatchObject({ angleDeg: 45, y: 40 });
  expect(result.crowded).toBeDefined();
  // 'crowded' is at a different angle (180 vs 45) so it wasn't necessarily
  // forced to move in y, but it must not have landed exactly on the manual
  // piece's (angle, y) pair.
  expect(
    result.crowded!.angleDeg !== result.dragged!.angleDeg || result.crowded!.y !== result.dragged!.y,
  ).toBe(true);
});

// --- the anti-barber-pole assertions ----------------------------------------
//
// The reported symptom was that a planned sleeve rendered as full-circumference
// coloured BANDS stacked shoulder to wrist. The cause was that nothing in the
// pipeline bounded a piece's WIDTH by the arc its zone occupies: angleSpanDeg
// only constrained the piece's CENTRE, and the sole width cap was place.ts's
// MAX_WIDTH_FRACTION_OF_CIRC = 0.62, which is 223 degrees of arc. These pin the
// arc-derived cap that replaced it.

test('resolvePlan: a side-zone piece is capped to its zone\'s arc, not the whole limb', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const zones = await import('/src/lib/sleeve/zones.ts');
    const place = await import('/src/lib/sleeve/place.ts');
    const arm = await import('/src/lib/arm.ts');
    const A = arm.DEFAULT_ARM;

    // Moderately over the zone's arc cap (~8.4cm on the upper-outer forearm)
    // — capped down, but within place.ts's 70% shrink floor, so it places.
    const side = zones.resolvePlan(
      { pieces: [{ id: 'wide', role: 'anchor', zone: 'upper-outer-forearm', widthCm: 10, heightCm: 12 }] } as never,
      A,
    );
    // Absurdly oversized — the planner really does emit sizes like this. The
    // clamp used to place it anyway at ~0.42x of the approved size (the
    // old silent-miniature bug); now the shrink floor hands it back
    // honestly unplaced instead.
    const huge = zones.resolvePlan(
      { pieces: [{ id: 'huge', role: 'anchor', zone: 'upper-outer-forearm', widthCm: 20, heightCm: 24 }] } as never,
      A,
    );
    const wrap = zones.resolvePlan(
      { pieces: [{ id: 'wrap', role: 'anchor', zone: 'forearm-wrap', widthCm: 20, heightCm: 6 }] } as never,
      A,
    );
    const sidePiece = side.placed[0];
    const wrapPiece = wrap.placed[0];
    const spanOf = (p: { widthCm: number; y: number; heightCm: number }) =>
      2 * place.halfSpanDeg(p.widthCm, p.y + p.heightCm / 2, A);

    return {
      sideWidth: sidePiece?.widthCm ?? null,
      sideSpan: sidePiece ? spanOf(sidePiece) : null,
      sideAspect: sidePiece ? sidePiece.widthCm / sidePiece.heightCm : null,
      hugePlacedCount: huge.placed.length,
      hugeUnplaced: huge.unplaced[0] ?? null,
      wrapWidth: wrapPiece?.widthCm ?? null,
      wrapSpan: wrapPiece ? spanOf(wrapPiece) : null,
    };
  });

  // 90 degrees of arc x 1.25 overhang on a ~26cm forearm.
  expect(result.sideWidth!).toBeLessThanOrEqual(8.6);
  expect(result.sideSpan!).toBeLessThan(120);
  // Shrunk, not squashed: 10x12 keeps its 0.833 aspect (clampToBand applies one
  // uniform fit factor, not two independent mins).
  expect(result.sideAspect!).toBeCloseTo(10 / 12, 2);
  // A 20x24 request in the same zone would need ~0.42x — below the shrink
  // floor. Honestly unplaced, with a reason that says so; never a silent
  // one-third miniature of what the user approved.
  expect(result.hugePlacedCount).toBe(0);
  expect(result.hugeUnplaced?.pieceId).toBe('huge');
  expect(result.hugeUnplaced?.reason).toMatch(/below the 70% shrink floor/);
  // A wrap zone is exempt: the same 20cm request comes through untouched and
  // still encircles the arm, because "goes all the way round" IS the placement
  // there. The cap is anatomical, not a blanket narrowing.
  expect(result.wrapWidth!).toBe(20);
  expect(result.wrapSpan!).toBeGreaterThan(250);
});

test('resolvePlan: five stacked side-zone pieces read as panels, not as bands', async ({
  freshPage: page,
}) => {
  await createAccount(page);
  const result = await page.evaluate(async () => {
    const zones = await import('/src/lib/sleeve/zones.ts');
    const place = await import('/src/lib/sleeve/place.ts');
    const arm = await import('/src/lib/arm.ts');
    const A = arm.DEFAULT_ARM;

    // One over-cap (but within the shrink floor) piece in each of the five
    // limb regions, shoulder to wrist — the shape of plan that rendered as a
    // barber pole. Sizes sit ~1.1-1.25x their zone's arc cap: wide enough that
    // only the cap keeps them from encircling the arm, small enough that the
    // 70% shrink floor doesn't (rightly) refuse them outright.
    const pieces = [
      { id: 'p1', role: 'anchor', zone: 'outer-bicep', widthCm: 12, heightCm: 14 },
      { id: 'p2', role: 'support', zone: 'elbow-outer', widthCm: 11, heightCm: 6 },
      { id: 'p3', role: 'connector', zone: 'upper-outer-forearm', widthCm: 10, heightCm: 8 },
      { id: 'p4', role: 'filler', zone: 'lower-outer-forearm', widthCm: 9, heightCm: 8 },
      { id: 'p5', role: 'support', zone: 'wrist-outer', widthCm: 6, heightCm: 3 },
    ];
    const resolved = zones.resolvePlan({ pieces } as never, A);
    return resolved.placed.map((p) => ({
      id: p.pieceId,
      angleDeg: p.angleDeg,
      spanDeg: 2 * place.halfSpanDeg(p.widthCm, p.y + p.heightCm / 2, A),
    }));
  });

  expect(result).toHaveLength(5);
  for (const p of result) {
    // Nothing encircles the arm. Before the arc cap every one of these spanned
    // well past 180 degrees, which is what "barber pole" means in numbers.
    expect(p.spanDeg, `${p.id} span`).toBeLessThan(130);
  }
  // And they don't all pile on one seam: place.ts exhausts candidate[0] across
  // the whole band before rotating, and filler/connector collide with nothing,
  // so without a role-ordered candidate list every soft-role piece landed at
  // its zone's exact centre angle — five bands became two columns.
  expect(new Set(result.map((p) => Math.round(p.angleDeg))).size).toBeGreaterThanOrEqual(3);
});
