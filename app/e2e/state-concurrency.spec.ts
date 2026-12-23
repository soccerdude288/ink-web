import {
  test,
  expect,
  fakeHash,
  newApiContext,
  uniqueHandle,
  claimHandleApi,
  shareDraftApi,
  makeDraft,
  makeLayer,
  makeV2Doc,
} from './fixtures';
import { E2E_BASE_URL } from '../playwright.config';

// Optimistic-concurrency contract for /api/state. This guards the core
// data-loss fix: a stale writer (one that hasn't seen the latest version) must
// be REFUSED with 409 rather than silently clobbering newer state.
//
// Auth is the session cookie now: we dev-login once (which the `request`
// fixture's cookie jar carries on every follow-up call), then hit /api/state
// with no auth header.

test('stale write is refused with 409 and does not clobber newer state', async ({
  request,
}) => {
  await request.post(`${E2E_BASE_URL}/api/auth/dev?ns=${fakeHash('c0ffee')}`);

  // Fresh account: version 0, no state.
  const g0 = await request.get(`${E2E_BASE_URL}/api/state`);
  const b0 = await g0.json();
  expect(b0.state).toBeNull();
  expect(b0.version).toBe(0);

  // First write with If-Match: 0 succeeds → version 1.
  const p1 = await request.put(`${E2E_BASE_URL}/api/state`, {
    headers: { 'If-Match': '0' },
    data: { library: { tiles: [{ id: 'keep' }] } },
  });
  expect(p1.status()).toBe(200);
  expect((await p1.json()).version).toBe(1);

  // A stale writer still thinks the version is 0 → must be rejected with 409,
  // and the 409 body carries the current (newer) state for the client to merge.
  const stale = await request.put(`${E2E_BASE_URL}/api/state`, {
    headers: { 'If-Match': '0' },
    data: { library: { tiles: [{ id: 'CLOBBER' }] } },
  });
  expect(stale.status()).toBe(409);
  const conflictBody = await stale.json();
  expect(conflictBody.version).toBe(1);
  expect(conflictBody.state.library.tiles[0].id).toBe('keep');

  // The server state is untouched — the clobber was refused, not applied.
  const g1 = await request.get(`${E2E_BASE_URL}/api/state`);
  const b1 = await g1.json();
  expect(b1.version).toBe(1);
  expect(b1.state.library.tiles[0].id).toBe('keep');

  // A correct write at the current version succeeds → version 2.
  const p2 = await request.put(`${E2E_BASE_URL}/api/state`, {
    headers: { 'If-Match': '1' },
    data: { library: { tiles: [{ id: 'next' }] } },
  });
  expect(p2.status()).toBe(200);
  expect((await p2.json()).version).toBe(2);
});

test('unconditional write (no If-Match) still works for seeding/legacy', async ({
  request,
}) => {
  await request.post(`${E2E_BASE_URL}/api/auth/dev?ns=${fakeHash('5eed')}`);

  // No If-Match header → unconditional write (first-run seed path).
  const p = await request.put(`${E2E_BASE_URL}/api/state`, {
    data: { arm: { circumference: { wrist: 17 } } },
  });
  expect(p.status()).toBe(200);
  expect((await p.json()).version).toBe(1);

  // GET returns the unwrapped inner state plus its version.
  const g = await request.get(`${E2E_BASE_URL}/api/state`);
  const b = await g.json();
  expect(b.version).toBe(1);
  expect(b.state.arm.circumference.wrist).toBe(17);
});

// --- v2 fold shim ------------------------------------------------------------
// An OLD-bundle client PUTs a flat {arm,design,sessions,library} body. When the
// stored doc is wire v2, accounts.putState folds the flat write into
// drafts[mirrorDraftId] instead of letting it erase the drafts map — but the
// If-Match CAS is checked FIRST, so a stale old writer still 409s exactly as
// before the fold existed.

test('flat (old-client) write over a stored v2 doc folds into the mirror draft, preserving other drafts', async ({
  request,
}) => {
  await request.post(`${E2E_BASE_URL}/api/auth/dev?ns=${fakeHash('fold-ok')}`);

  // Stored: a v2 doc with TWO drafts, draft_main as the mirror.
  const seed = await request.put(`${E2E_BASE_URL}/api/state`, {
    headers: { 'If-Match': '0' },
    data: makeV2Doc([
      makeDraft('draft_main', { name: 'left sleeve', layers: [makeLayer({ id: 'ly_old' })] }),
      makeDraft('draft_two', { name: 'second sleeve', layers: [makeLayer({ id: 'ly_two' })] }),
    ]),
  });
  expect(seed.status()).toBe(200);

  // A flat v1 body with the CORRECT If-Match → 200 (the fold, not a clobber).
  const flatDesign = { layers: [makeLayer({ id: 'ly_new_flat' })], selectedId: null };
  const flat = await request.put(`${E2E_BASE_URL}/api/state`, {
    headers: { 'If-Match': '1' },
    data: {
      arm: { side: 'right' },
      design: flatDesign,
      sessions: { sessions: [], rate: 999 },
      library: { tiles: [{ id: 'tile-from-old-client' }] },
    },
  });
  expect(flat.status()).toBe(200);

  const g = await request.get(`${E2E_BASE_URL}/api/state`);
  const body = (await g.json()) as {
    version: number;
    state: {
      schema: number;
      drafts: Record<string, { rev: number; design: { layers: Array<{ id: string }> } }>;
      draftOrder: string[];
      mirrorDraftId: string;
      design: { layers: Array<{ id: string }> };
      library: { tiles: Array<{ id: string }> };
    };
  };
  expect(body.version).toBe(2);
  // drafts / draftOrder / mirrorDraftId survived the flat write…
  expect(body.state.schema).toBe(2);
  expect(body.state.draftOrder).toEqual(['draft_main', 'draft_two']);
  expect(body.state.mirrorDraftId).toBe('draft_main');
  // …the flat design landed INSIDE the mirror draft with its rev bumped…
  expect(body.state.drafts['draft_main'].design.layers.map((l) => l.id)).toEqual(['ly_new_flat']);
  expect(body.state.drafts['draft_main'].rev).toBe(1);
  // …the OTHER draft is untouched…
  expect(body.state.drafts['draft_two'].design.layers.map((l) => l.id)).toEqual(['ly_two']);
  // …account-level sections come from the flat body, and the top-level mirror
  // tracks the same write.
  expect(body.state.library.tiles[0].id).toBe('tile-from-old-client');
  expect(body.state.design.layers.map((l) => l.id)).toEqual(['ly_new_flat']);
});

test('stale flat write over a v2 doc still 409s — the fold never bypasses the CAS', async ({
  request,
}) => {
  await request.post(`${E2E_BASE_URL}/api/auth/dev?ns=${fakeHash('fold-stale')}`);

  const seed = await request.put(`${E2E_BASE_URL}/api/state`, {
    headers: { 'If-Match': '0' },
    data: makeV2Doc([makeDraft('draft_main', { layers: [makeLayer({ id: 'ly_keep' })] })]),
  });
  expect(seed.status()).toBe(200);

  const stale = await request.put(`${E2E_BASE_URL}/api/state`, {
    headers: { 'If-Match': '0' }, // stale — the seed moved the version to 1
    data: { design: { layers: [makeLayer({ id: 'ly_CLOBBER' })] } },
  });
  expect(stale.status()).toBe(409);
  const conflict = (await stale.json()) as {
    version: number;
    state: { schema: number; drafts: Record<string, unknown> };
  };
  // The 409 body carries the current V2 envelope for the client to merge.
  expect(conflict.version).toBe(1);
  expect(conflict.state.schema).toBe(2);
  expect(Object.keys(conflict.state.drafts)).toEqual(['draft_main']);

  // Nothing was folded or clobbered.
  const g = await request.get(`${E2E_BASE_URL}/api/state`);
  const body = (await g.json()) as {
    state: { drafts: Record<string, { rev: number; design: { layers: Array<{ id: string }> } }> };
  };
  expect(body.state.drafts['draft_main'].design.layers.map((l) => l.id)).toEqual(['ly_keep']);
  expect(body.state.drafts['draft_main'].rev).toBe(0);
});

// --- account-version isolation under collab ----------------------------------
// The account envelope version is the single serializer, but an owner writing
// an ACCOUNT-level section and a grantee writing a DRAFT must not lose each
// other's update: the collab PUT re-reads the envelope fresh (and retries on a
// version race), so both sections land.

test('owner library write and grantee collab draft write interleave without losing either', async ({
  playwright,
}) => {
  const { ctx: owner } = await newApiContext(playwright);
  const { ctx: grantee } = await newApiContext(playwright);
  try {
    const ownerHandle = await claimHandleApi(owner, uniqueHandle('iso'));
    const granteeHandle = await claimHandleApi(grantee, uniqueHandle('iso'));

    const seed = await owner.put(`${E2E_BASE_URL}/api/state`, {
      data: makeV2Doc([makeDraft('draft_main', { name: 'left sleeve' })]),
    });
    expect(seed.status()).toBe(200); // version 1
    await shareDraftApi(owner, 'draft_main', granteeHandle, 'edit');

    // Grantee reads the draft (rev 0) — then the OWNER pushes a library
    // change that bumps the account version underneath the grantee.
    const read = await grantee.get(`${E2E_BASE_URL}/api/collab/${ownerHandle}/draft_main`);
    expect(read.status()).toBe(200);
    const rev = ((await read.json()) as { rev: number }).rev;

    const ownerWrite = await owner.put(`${E2E_BASE_URL}/api/state`, {
      headers: { 'If-Match': '1' },
      data: {
        ...makeV2Doc([makeDraft('draft_main', { name: 'left sleeve' })]),
        library: { tiles: [{ id: 'owner-tile' }], collections: [] },
      },
    });
    expect(ownerWrite.status()).toBe(200); // version 2

    // The grantee's PUT carries the still-current DRAFT rev; the envelope
    // version moved, but that's the server's problem (fresh read), not a 409.
    const granteeWrite = await grantee.put(
      `${E2E_BASE_URL}/api/collab/${ownerHandle}/draft_main`,
      {
        headers: { 'If-Match': String(rev) },
        data: { design: { layers: [makeLayer({ id: 'ly_grantee' })], selectedId: null } },
      },
    );
    expect(granteeWrite.status()).toBe(200);

    // BOTH updates landed — the library section AND the draft edit.
    const final = await owner.get(`${E2E_BASE_URL}/api/state`);
    const body = (await final.json()) as {
      version: number;
      state: {
        library: { tiles: Array<{ id: string }> };
        drafts: Record<string, { rev: number; design: { layers: Array<{ id: string }> } }>;
      };
    };
    expect(body.version).toBe(3);
    expect(body.state.library.tiles.map((t) => t.id)).toEqual(['owner-tile']);
    expect(body.state.drafts['draft_main'].design.layers.map((l) => l.id)).toEqual(['ly_grantee']);
    expect(body.state.drafts['draft_main'].rev).toBe(rev + 1);
  } finally {
    await owner.dispose();
    await grantee.dispose();
  }
});
