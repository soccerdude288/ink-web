import {
  test,
  expect,
  newApiContext,
  uniqueHandle,
  claimHandleApi,
  shareDraftApi,
  makeDraft,
  makeLayer,
  makeV2Doc,
} from './fixtures';
import { E2E_BASE_URL } from '../playwright.config';
import type { APIRequestContext } from '@playwright/test';

// The sharing + collab facade, entirely at the API level with isolated request
// contexts (one cookie jar per person). Covers grants, role enforcement, the
// If-Match CAS on collab PUT, blob membership, the tombstone lifecycle, and
// fork — plus the IDOR posture (uniform 404s, the single 403 for view-PUT).

const api = E2E_BASE_URL;

type Person = { ctx: APIRequestContext; ns: string; handle: string };

/** A logged-in account with a claimed handle. */
async function person(
  playwright: Parameters<typeof newApiContext>[0],
  prefix = 'p',
): Promise<Person> {
  const { ctx, ns } = await newApiContext(playwright);
  const handle = await claimHandleApi(ctx, uniqueHandle(prefix));
  return { ctx, ns, handle };
}

/** Seed `owner` with a v2 doc containing the given drafts and upload the given
 *  blobs (id → bytes) under the owner's ns. Returns the stored version. */
async function seedOwner(
  owner: Person,
  drafts: Record<string, unknown>[],
  blobs: Record<string, string> = {},
): Promise<number> {
  for (const [id, bytes] of Object.entries(blobs)) {
    const r = await owner.ctx.put(`${api}/api/blob/${id}`, {
      headers: { 'content-type': 'application/octet-stream' },
      data: Buffer.from(bytes),
    });
    expect(r.ok()).toBeTruthy();
  }
  const put = await owner.ctx.put(`${api}/api/state`, { data: makeV2Doc(drafts) });
  expect(put.status()).toBe(200);
  return ((await put.json()) as { version: number }).version;
}

test('share lifecycle: view → edit upgrade, rev CAS, attribution, revoke', async ({
  playwright,
}) => {
  const o = await person(playwright, 'own');
  const b = await person(playwright, 'gra');
  const c = await person(playwright, 'thi');
  try {
    const layer = makeLayer({ id: 'ly_s1', imageBlobId: 'shareblob1' });
    await seedOwner(o, [makeDraft('draft_main', { name: 'left sleeve', layers: [layer] })], {
      'flash-shareblob1': 'share-bytes-1',
    });

    await shareDraftApi(o.ctx, 'draft_main', b.handle, 'view');

    // Grantee's list — a BARE array.
    const listIn = await b.ctx.get(`${api}/api/shares/in`);
    const rows = (await listIn.json()) as Array<Record<string, unknown>>;
    expect(Array.isArray(rows)).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ownerHandle: o.handle,
      draftId: 'draft_main',
      draftName: 'left sleeve',
      role: 'view',
    });
    // No ns leaks through the share wire.
    expect(JSON.stringify(rows)).not.toContain(o.ns);

    // Owner's list — a BARE array keyed by handle, never ns.
    const listOut = await o.ctx.get(`${api}/api/drafts/draft_main/shares`);
    const outRows = (await listOut.json()) as Array<Record<string, unknown>>;
    expect(Array.isArray(outRows)).toBe(true);
    expect(outRows).toHaveLength(1);
    expect(outRows[0]).toMatchObject({ handle: b.handle, role: 'view' });
    expect(JSON.stringify(outRows)).not.toContain(b.ns);

    // Collab GET: 200 {draft,rev,lastEditor,updatedAt} + ETag = rev.
    const get1 = await b.ctx.get(`${api}/api/collab/${o.handle}/draft_main`);
    expect(get1.status()).toBe(200);
    expect(get1.headers()['etag']).toBe('0');
    const body1 = (await get1.json()) as {
      draft: { name: string; design: { layers: Array<{ id: string }> } };
      rev: number;
      lastEditor: string | null;
      updatedAt: number | null;
    };
    expect(body1.rev).toBe(0);
    expect(body1.lastEditor).toBeNull();
    expect(body1.draft.name).toBe('left sleeve');
    expect(body1.draft.design.layers[0].id).toBe('ly_s1');

    // Conditional poll: If-None-Match on the rev → 304.
    const get304 = await b.ctx.get(`${api}/api/collab/${o.handle}/draft_main`, {
      headers: { 'If-None-Match': '0' },
    });
    expect(get304.status()).toBe(304);

    // View role: PUT → 403 (the ONE non-404 refusal on this surface).
    const viewPut = await b.ctx.put(`${api}/api/collab/${o.handle}/draft_main`, {
      headers: { 'If-Match': '0' },
      data: { name: 'hijack' },
    });
    expect(viewPut.status()).toBe(403);

    // Non-grantee: plain 404, indistinguishable from "doesn't exist".
    const nosy = await c.ctx.get(`${api}/api/collab/${o.handle}/draft_main`);
    expect(nosy.status()).toBe(404);
    expect(((await nosy.json()) as { tombstone?: boolean }).tombstone).toBeUndefined();

    // Upgrade to edit (same POST upserts the role).
    await shareDraftApi(o.ctx, 'draft_main', b.handle, 'edit');

    // If-Match is REQUIRED and must be a concrete integer.
    const noIfMatch = await b.ctx.put(`${api}/api/collab/${o.handle}/draft_main`, {
      data: { name: 'x' },
    });
    expect(noIfMatch.status()).toBe(428);
    const starIfMatch = await b.ctx.put(`${api}/api/collab/${o.handle}/draft_main`, {
      headers: { 'If-Match': '*' },
      data: { name: 'x' },
    });
    expect(starIfMatch.status()).toBe(428);

    // Stale rev → 409 carrying the current draft (adopt-and-retry shape).
    const stale = await b.ctx.put(`${api}/api/collab/${o.handle}/draft_main`, {
      headers: { 'If-Match': '7' },
      data: { name: 'x' },
    });
    expect(stale.status()).toBe(409);
    const staleBody = (await stale.json()) as { rev: number; draft: { name: string } };
    expect(staleBody.rev).toBe(0);
    expect(staleBody.draft.name).toBe('left sleeve');

    // Correct rev → 200, rev+1; the server stamps attribution + bumps the
    // owner's account version (their normal poll picks it up).
    const versionBefore = (
      (await (await o.ctx.get(`${api}/api/state`)).json()) as { version: number }
    ).version;
    const edit = await b.ctx.put(`${api}/api/collab/${o.handle}/draft_main`, {
      headers: { 'If-Match': '0' },
      data: {
        name: 'left sleeve',
        design: { layers: [layer, makeLayer({ id: 'ly_from_b' })], selectedId: null },
      },
    });
    expect(edit.status()).toBe(200);
    const editBody = (await edit.json()) as { ok: boolean; rev: number; updatedAt: number };
    expect(editBody.ok).toBe(true);
    expect(editBody.rev).toBe(1);

    const ownerState = (await (await o.ctx.get(`${api}/api/state`)).json()) as {
      version: number;
      state: { drafts: Record<string, { rev: number; lastEditedBy: string; design: { layers: unknown[] } }> };
    };
    expect(ownerState.version).toBe(versionBefore + 1);
    expect(ownerState.state.drafts['draft_main'].rev).toBe(1);
    expect(ownerState.state.drafts['draft_main'].lastEditedBy).toBe(b.handle);
    expect(ownerState.state.drafts['draft_main'].design.layers).toHaveLength(2);

    // The previous rev is now stale → 409.
    const replay = await b.ctx.put(`${api}/api/collab/${o.handle}/draft_main`, {
      headers: { 'If-Match': '0' },
      data: { name: 'x' },
    });
    expect(replay.status()).toBe(409);

    // Revoke → the very next grantee request is a plain 404.
    const revoke = await o.ctx.delete(`${api}/api/drafts/draft_main/shares/${b.handle}`);
    expect(revoke.status()).toBe(200);
    const afterRevoke = await b.ctx.get(`${api}/api/collab/${o.handle}/draft_main`);
    expect(afterRevoke.status()).toBe(404);
    // …and the denormalized list self-prunes.
    const prunedRows = (await (await b.ctx.get(`${api}/api/shares/in`)).json()) as unknown[];
    expect(prunedRows).toEqual([]);
  } finally {
    await o.ctx.dispose();
    await b.ctx.dispose();
    await c.ctx.dispose();
  }
});

test('share errors: unknown handle 404, self-share 400, missing draft 404, owner needs a handle', async ({
  playwright,
}) => {
  const o = await person(playwright, 'own');
  const b = await person(playwright, 'gra');
  try {
    await seedOwner(o, [makeDraft('draft_main', { name: 'left sleeve' })]);

    const unknown = await o.ctx.post(`${api}/api/drafts/draft_main/shares`, {
      data: { handle: uniqueHandle('ghost'), role: 'view' },
    });
    expect(unknown.status()).toBe(404);

    const self = await o.ctx.post(`${api}/api/drafts/draft_main/shares`, {
      data: { handle: o.handle, role: 'view' },
    });
    expect(self.status()).toBe(400);

    const missingDraft = await o.ctx.post(`${api}/api/drafts/draft_nope/shares`, {
      data: { handle: b.handle, role: 'view' },
    });
    expect(missingDraft.status()).toBe(404);

    const badRole = await o.ctx.post(`${api}/api/drafts/draft_main/shares`, {
      data: { handle: b.handle, role: 'admin' },
    });
    expect(badRole.status()).toBe(400);

    // A handle-less owner can't share (edits couldn't be attributed).
    const { ctx: noHandleCtx } = await newApiContext(playwright);
    try {
      const put = await noHandleCtx.put(`${api}/api/state`, {
        data: makeV2Doc([makeDraft('draft_main')]),
      });
      expect(put.ok()).toBeTruthy();
      const r = await noHandleCtx.post(`${api}/api/drafts/draft_main/shares`, {
        data: { handle: b.handle, role: 'view' },
      });
      expect(r.status()).toBe(428);
    } finally {
      await noHandleCtx.dispose();
    }
  } finally {
    await o.ctx.dispose();
    await b.ctx.dispose();
  }
});

test('blob membership: grantees read only the shared draft\'s blobs and can never destroy owner data', async ({
  playwright,
}) => {
  const o = await person(playwright, 'own');
  const b = await person(playwright, 'gra');
  try {
    await seedOwner(
      o,
      [
        makeDraft('draft_main', {
          name: 'left sleeve',
          layers: [makeLayer({ id: 'ly_m1', imageBlobId: 'memberblob' })],
        }),
        makeDraft('draft_other', {
          name: 'other sleeve',
          layers: [makeLayer({ id: 'ly_m2', imageBlobId: 'foreignblob' })],
        }),
      ],
      { 'flash-memberblob': 'member-bytes', 'flash-foreignblob': 'foreign-bytes' },
    );
    await shareDraftApi(o.ctx, 'draft_main', b.handle, 'view');

    // Referenced by the shared draft → 200, exact bytes, either id shape.
    const hit = await b.ctx.get(`${api}/api/collab/${o.handle}/draft_main/blob/memberblob`);
    expect(hit.status()).toBe(200);
    expect((await hit.body()).toString()).toBe('member-bytes');
    const hitPrefixed = await b.ctx.get(
      `${api}/api/collab/${o.handle}/draft_main/blob/flash-memberblob`,
    );
    expect(hitPrefixed.status()).toBe(200);

    // A leaked id from ANOTHER draft of the same owner → 404.
    const other = await b.ctx.get(`${api}/api/collab/${o.handle}/draft_main/blob/foreignblob`);
    expect(other.status()).toBe(404);
    // Unknown id → the same 404.
    const unknown = await b.ctx.get(`${api}/api/collab/${o.handle}/draft_main/blob/nope123`);
    expect(unknown.status()).toBe(404);

    // View role can't upload.
    const viewUp = await b.ctx.put(`${api}/api/collab/${o.handle}/draft_main/blob/newupload`, {
      headers: { 'content-type': 'application/octet-stream' },
      data: Buffer.from('new-bytes'),
    });
    expect(viewUp.status()).toBe(403);

    // Edit role uploads INTO THE OWNER's ns.
    await shareDraftApi(o.ctx, 'draft_main', b.handle, 'edit');
    const editUp = await b.ctx.put(`${api}/api/collab/${o.handle}/draft_main/blob/newupload`, {
      headers: { 'content-type': 'application/octet-stream' },
      data: Buffer.from('new-bytes'),
    });
    expect(editUp.status()).toBe(200);
    const ownerSees = await o.ctx.get(`${api}/api/blob/newupload`);
    expect(ownerSees.status()).toBe(200);

    // There is NO grantee delete path: /api/blob DELETE scopes to the
    // CALLER's own ns, so this touches nothing of the owner's.
    const del = await b.ctx.delete(`${api}/api/blob/flash-memberblob`);
    expect(del.status()).toBe(200); // idempotent no-op in B's own (empty) store
    const stillThere = await o.ctx.get(`${api}/api/blob/flash-memberblob`);
    expect(stillThere.status()).toBe(200);

    // Same for GC: B GC-ing nukes only B's namespace.
    const bBlob = await b.ctx.put(`${api}/api/blob/bs-own-blob`, {
      headers: { 'content-type': 'application/octet-stream' },
      data: Buffer.from('bs-bytes'),
    });
    expect(bBlob.ok()).toBeTruthy();
    const gc = await b.ctx.post(`${api}/api/blob/gc`, { data: { keep: ['something-else'] } });
    expect(gc.ok()).toBeTruthy();
    expect(((await gc.json()) as { deleted: number }).deleted).toBe(1); // bs-own-blob
    expect((await o.ctx.get(`${api}/api/blob/flash-memberblob`)).status()).toBe(200);
    expect((await o.ctx.get(`${api}/api/blob/flash-foreignblob`)).status()).toBe(200);
    expect((await o.ctx.get(`${api}/api/blob/newupload`)).status()).toBe(200);
  } finally {
    await o.ctx.dispose();
    await b.ctx.dispose();
  }
});

test('tombstone: owner deletes the shared draft → 404 {tombstone}, listed until dismissed', async ({
  playwright,
}) => {
  const o = await person(playwright, 'own');
  const b = await person(playwright, 'gra');
  try {
    const version = await seedOwner(o, [
      makeDraft('draft_doomed', { name: 'doomed sleeve' }),
      makeDraft('draft_kept', { name: 'kept sleeve' }),
    ]);
    await shareDraftApi(o.ctx, 'draft_doomed', b.handle, 'edit');

    // Owner deletes the draft from their doc (correct If-Match).
    const del = await o.ctx.put(`${api}/api/state`, {
      headers: { 'If-Match': String(version) },
      data: makeV2Doc([makeDraft('draft_kept', { name: 'kept sleeve' })]),
    });
    expect(del.status()).toBe(200);

    // Live grant + missing draft = tombstone 404 with the share-time name and
    // NEVER any draft content.
    const get = await b.ctx.get(`${api}/api/collab/${o.handle}/draft_doomed`);
    expect(get.status()).toBe(404);
    const body = (await get.json()) as Record<string, unknown>;
    expect(body.tombstone).toBe(true);
    expect(body.ownerHandle).toBe(o.handle);
    expect(body.draftName).toBe('doomed sleeve');
    expect(body.draft).toBeUndefined();

    // Fork is equally dead.
    const fork = await b.ctx.post(`${api}/api/collab/${o.handle}/draft_doomed/fork`);
    expect(fork.status()).toBe(404);
    expect(((await fork.json()) as { tombstone?: boolean }).tombstone).toBe(true);

    // The shares/in row survives as a tombstone until the grantee dismisses.
    const rows = (await (await b.ctx.get(`${api}/api/shares/in`)).json()) as Array<
      Record<string, unknown>
    >;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ownerHandle: o.handle,
      draftId: 'draft_doomed',
      draftName: 'doomed sleeve',
      tombstone: true,
    });

    const dismiss = await b.ctx.delete(`${api}/api/shares/in/${o.handle}/draft_doomed`);
    expect(dismiss.status()).toBe(200);
    expect((await (await b.ctx.get(`${api}/api/shares/in`)).json()) as unknown[]).toEqual([]);
  } finally {
    await o.ctx.dispose();
    await b.ctx.dispose();
  }
});

test('fork copies the draft + its blobs into the grantee namespace, detached from the owner', async ({
  playwright,
}) => {
  const o = await person(playwright, 'own');
  const b = await person(playwright, 'gra');
  try {
    const layer = makeLayer({ id: 'ly_f1', imageBlobId: 'forkblob' });
    const version = await seedOwner(
      o,
      [makeDraft('draft_main', { name: 'left sleeve', layers: [layer] })],
      { 'flash-forkblob': 'fork-bytes' },
    );

    // View role can't fork.
    await shareDraftApi(o.ctx, 'draft_main', b.handle, 'view');
    const viewFork = await b.ctx.post(`${api}/api/collab/${o.handle}/draft_main/fork`);
    expect(viewFork.status()).toBe(403);

    await shareDraftApi(o.ctx, 'draft_main', b.handle, 'edit');
    const fork = await b.ctx.post(`${api}/api/collab/${o.handle}/draft_main/fork`);
    expect(fork.status()).toBe(200);
    const { draft } = (await fork.json()) as {
      draft: { name: string; design: { layers: Array<{ id: string; imageBlobId: string }> } };
    };
    expect(draft.name).toBe('left sleeve');
    expect(draft.design.layers[0].id).toBe('ly_f1');

    // The blob bytes were copied server-side under the SAME storage key, so
    // the forked layers resolve in B's ns exactly as they did in the owner's.
    const copied = await b.ctx.get(`${api}/api/blob/flash-forkblob`);
    expect(copied.status()).toBe(200);
    expect((await copied.body()).toString()).toBe('fork-bytes');

    // Owner edits (even deleting their blob) don't reach the forked copy.
    await o.ctx.put(`${api}/api/state`, {
      headers: { 'If-Match': String(version) },
      data: makeV2Doc([makeDraft('draft_main', { name: 'left sleeve', layers: [] })]),
    });
    expect((await o.ctx.delete(`${api}/api/blob/flash-forkblob`)).status()).toBe(200);
    const survivor = await b.ctx.get(`${api}/api/blob/flash-forkblob`);
    expect(survivor.status()).toBe(200);
    expect((await survivor.body()).toString()).toBe('fork-bytes');
  } finally {
    await o.ctx.dispose();
    await b.ctx.dispose();
  }
});
