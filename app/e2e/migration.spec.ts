import {
  test,
  expect,
  signIn,
  nextLabel,
  fakeHash,
  makeLayer,
  makeArm,
  getDraftsState,
  waitForServerState,
  seedLayer,
} from './fixtures';
import { E2E_BASE_URL } from '../playwright.config';

// v1 → v2 migration. A "v1" doc is today's FLAT account doc ({arm, design,
// sessions, library} at top level, no schema/drafts). Clients up-migrate on
// READ by wrapping it into the deterministic 'draft_main' draft; the server
// never migrates a stored doc. These specs pin:
//   (a) the wrap itself + the next push emitting schema:2 with a legacy mirror,
//   (b) two-device determinism (no duplicate drafts out of the 409 race),
//   (c) the legacy-localStorage fold on a fresh device with an empty server,
//   (d) sample-layer stripping runs inside the wrapped draft, notice once.

/** Seed a flat v1 doc for `label`'s account via the API. */
async function seedV1Doc(
  request: import('@playwright/test').APIRequestContext,
  label: string,
  doc: Record<string, unknown>,
): Promise<string> {
  const ns = fakeHash(label);
  await request.post(`${E2E_BASE_URL}/api/auth/dev?ns=${ns}`);
  const put = await request.put(`${E2E_BASE_URL}/api/state`, { data: doc });
  expect(put.status()).toBe(200);
  return ns;
}

test('flat v1 doc is adopted as the deterministic draft_main and the next push writes schema:2 + mirror', async ({
  request,
  freshPage: page,
}) => {
  const label = nextLabel();
  const layer = makeLayer({ id: 'ly_mig1', name: 'my koi piece' });
  await seedV1Doc(request, label, {
    arm: makeArm('right'),
    design: { layers: [layer], selectedId: null },
    sessions: {
      sessions: [{ id: 's1', phase: 'outlining', hours: 5, layerIds: ['ly_mig1'], color: '#e7563a' }],
      rate: 200,
    },
    library: { tiles: [] },
  });

  await signIn(page, label);

  // The wrap: exactly one draft, the deterministic id, named '{side} sleeve'.
  const ds = await getDraftsState(page);
  expect(ds.draftOrder).toEqual(['draft_main']);
  expect(ds.activeDraftId).toBe('draft_main');
  expect(ds.mirrorDraftId).toBe('draft_main');
  const main = ds.drafts['draft_main'];
  expect(main.name).toBe('right sleeve');
  expect(main.arm.side).toBe('right');
  // Layers moved inside the draft intact…
  expect(main.design.layers).toHaveLength(1);
  expect(main.design.layers[0].id).toBe('ly_mig1');
  expect(main.design.layers[0].name).toBe('my koi piece');
  // …and the session plan's layerIds still point at them (same objects moved).
  expect(main.sessions.sessions[0].layerIds).toEqual(['ly_mig1']);
  expect(main.sessions.rate).toBe(200);

  // Edit a layer → the debounced push must write wire v2: schema 2, the draft
  // under drafts.draft_main, AND the legacy top-level mirror tracking it.
  await page.evaluate(() => {
    const store = (
      window as unknown as {
        __designStore: { getState: () => { updateLayer: (id: string, p: object) => void } };
      }
    ).__designStore;
    store.getState().updateLayer('ly_mig1', { y: 25 });
  });

  const state = await waitForServerState(page, (s) => {
    if (!s || s.schema !== 2) return false;
    const drafts = s.drafts as Record<string, unknown> | undefined;
    return Boolean(drafts && drafts['draft_main']);
  });
  const drafts = state!.drafts as Record<string, { design: { layers: Array<{ id: string; y: number }> } }>;
  expect(Object.keys(drafts)).toEqual(['draft_main']);
  expect(drafts['draft_main'].design.layers[0].y).toBe(25);
  expect(state!.mirrorDraftId).toBe('draft_main');
  // Legacy mirror: top-level design mirrors drafts.draft_main byte-for-byte.
  const mirror = state!.design as { layers: Array<{ id: string; y: number }> };
  expect(mirror.layers[0].id).toBe('ly_mig1');
  expect(mirror.layers[0].y).toBe(25);
  // The mirror sessions section is the same object serialized from the draft.
  expect(state!.sessions).toEqual(
    (state!.drafts as Record<string, Record<string, unknown>>)['draft_main'].sessions,
  );
});

test('two devices adopting the same v1 doc converge on a single draft_main (no duplicates)', async ({
  request,
  browser,
}) => {
  const label = nextLabel();
  await seedV1Doc(request, label, {
    arm: makeArm('left'),
    design: { layers: [makeLayer({ id: 'ly_race', name: 'racer' })], selectedId: null },
    sessions: { sessions: [{ id: 's1', phase: 'outlining', hours: 5, layerIds: [], color: '#e7563a' }], rate: 180 },
  });

  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  try {
    // Both devices pull + wrap the SAME v1 doc (neither has pushed v2 yet —
    // the wrap alone never schedules a push, only a real edit does).
    // Sequential sign-in: booting two SwiftShader WebGL contexts at the same
    // instant can blow the studio-ready timeout under suite load.
    await signIn(a, label);
    await signIn(b, label);
    for (const p of [a, b]) {
      const ds = await getDraftsState(p);
      expect(ds.draftOrder).toEqual(['draft_main']);
    }

    // Both edit → both push wire v2; the second pusher 409s, adopts, and must
    // converge on the SAME single draft — never a duplicate wrapped draft.
    await Promise.all([
      seedLayer(a, { name: 'from device a' }),
      seedLayer(b, { name: 'from device b' }),
    ]);

    // Server settles on schema:2 with exactly one draft.
    await expect
      .poll(
        async () => {
          const r = await a.request.get('/api/state');
          const j = (await r.json()) as { state: { schema?: number; drafts?: Record<string, unknown> } | null };
          if (!j.state || j.state.schema !== 2 || !j.state.drafts) return null;
          return Object.keys(j.state.drafts);
        },
        { timeout: 15_000 },
      )
      .toEqual(['draft_main']);

    // Both devices settle on exactly one local draft too (the loser adopted).
    for (const p of [a, b]) {
      await expect
        .poll(async () => (await getDraftsState(p)).draftOrder, { timeout: 15_000 })
        .toEqual(['draft_main']);
    }
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});

test('legacy localStorage caches fold into draft_main and seed an empty server as v2', async ({
  freshContext,
}) => {
  const label = nextLabel();
  const ns = fakeHash(label);
  const layer = makeLayer({ id: 'ly_local', name: 'local relic' });

  // Seed the PRE-drafts designStore cache before the app ever boots — the
  // shape designStore used to persist (version 4 envelope).
  const page = await freshContext.newPage();
  await page.addInitScript(
    ({ key, value }) => {
      localStorage.setItem(key, value);
    },
    {
      key: `${ns}:ink.design`,
      value: JSON.stringify({
        state: {
          layers: [layer],
          selectedId: null,
          activeRegion: 'arm',
          tool: 'select',
          showGrid: true,
          snapToGrid: true,
          zoom: 1,
        },
        version: 4,
      }),
    },
  );

  await signIn(page, label);

  // The fold: draft_main built from the local cache (server had nothing).
  const ds = await getDraftsState(page);
  expect(ds.draftOrder).toEqual(['draft_main']);
  expect(ds.drafts['draft_main'].design.layers).toHaveLength(1);
  expect(ds.drafts['draft_main'].design.layers[0].name).toBe('local relic');

  // The empty server got seeded with wire v2 carrying the folded layer.
  const state = await waitForServerState(page, (s) => {
    if (!s || s.schema !== 2) return false;
    const drafts = s.drafts as Record<string, { design?: { layers?: unknown[] } }> | undefined;
    return (drafts?.['draft_main']?.design?.layers?.length ?? 0) === 1;
  });
  const main = (state!.drafts as Record<string, { design: { layers: Array<{ name: string }> } }>)['draft_main'];
  expect(main.design.layers[0].name).toBe('local relic');
});

test('sample layers inside a v1 doc are stripped once, with the notice toast once', async ({
  request,
  freshPage: page,
}) => {
  const label = nextLabel();
  await seedV1Doc(request, label, {
    arm: makeArm('left'),
    design: {
      layers: [
        // The legacy seeded demo layer: image-less + the constant sample name.
        makeLayer({ id: 'ly_sample', name: 'koi · bicep' }),
        // A real user layer that must survive the strip.
        makeLayer({ id: 'ly_keeper', name: 'keeper', imageBlobId: 'no-such-blob' }),
      ],
      selectedId: null,
    },
    sessions: { sessions: [{ id: 's1', phase: 'outlining', hours: 5, layerIds: [], color: '#e7563a' }], rate: 180 },
  });

  await signIn(page, label);

  // The notice renders exactly once (once-per-account localStorage flag).
  // Checked FIRST — toasts auto-dismiss after ~3.5s.
  const notice = page.getByRole('status').filter({ hasText: /cleared the sample pieces/ });
  await expect(notice).toHaveCount(1);

  const ds = await getDraftsState(page);
  const layers = ds.drafts['draft_main'].design.layers as Array<{ name: string }>;
  expect(layers.map((l) => l.name)).toEqual(['keeper']);
});
