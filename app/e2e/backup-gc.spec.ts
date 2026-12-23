import { test, expect, fakeHash, makeDraft, makeLayer, makeV2Doc } from './fixtures';
import { E2E_BASE_URL } from '../playwright.config';

// API-level contract for the blob garbage-collection endpoint (POST
// /api/blob/gc). Exercises the keep/drop behavior and the empty-keep safety
// no-op. Kept server-side (via the `request` fixture) — no UI involved. Auth is
// the session cookie: dev-login once, then the cookie jar carries it.

test('gc deletes blobs not in the keep set', async ({ request }) => {
  await request.post(`${E2E_BASE_URL}/api/auth/dev?ns=${fakeHash('gc-keepdrop')}`);

  // Seed two blobs.
  const putKeep = await request.put(`${E2E_BASE_URL}/api/blob/keepme`, {
    headers: { 'content-type': 'application/octet-stream' },
    data: Buffer.from('keep-data'),
  });
  expect(putKeep.ok()).toBeTruthy();

  const putDrop = await request.put(`${E2E_BASE_URL}/api/blob/dropme`, {
    headers: { 'content-type': 'application/octet-stream' },
    data: Buffer.from('drop-data'),
  });
  expect(putDrop.ok()).toBeTruthy();

  // GC keeping only `keepme`.
  const gcRes = await request.post(`${E2E_BASE_URL}/api/blob/gc`, {
    headers: { 'content-type': 'application/json' },
    data: { keep: ['keepme'] },
  });
  expect(gcRes.ok()).toBeTruthy();
  expect(await gcRes.json()).toEqual({ deleted: 1, kept: 1 });

  // keepme survives, dropme is gone.
  const keepGet = await request.get(`${E2E_BASE_URL}/api/blob/keepme`);
  expect(keepGet.status()).toBe(200);

  const dropGet = await request.get(`${E2E_BASE_URL}/api/blob/dropme`);
  expect(dropGet.status()).toBe(404);
});

test('empty keep set is a safety no-op (deletes nothing)', async ({ request }) => {
  await request.post(`${E2E_BASE_URL}/api/auth/dev?ns=${fakeHash('gc-empty-noop')}`);

  const put = await request.put(`${E2E_BASE_URL}/api/blob/precious`, {
    headers: { 'content-type': 'application/octet-stream' },
    data: Buffer.from('precious-data'),
  });
  expect(put.ok()).toBeTruthy();

  // GC with an empty keep set must delete nothing (the critical safety path).
  const gcRes = await request.post(`${E2E_BASE_URL}/api/blob/gc`, {
    headers: { 'content-type': 'application/json' },
    data: { keep: [] },
  });
  expect(gcRes.ok()).toBeTruthy();
  expect((await gcRes.json()).deleted).toBe(0);

  // Blob still present.
  const get = await request.get(`${E2E_BASE_URL}/api/blob/precious`);
  expect(get.status()).toBe(200);
});

test('gc keep-set is server-authoritative: a NON-mirror draft protects its blobs from a stale client', async ({
  request,
}) => {
  await request.post(`${E2E_BASE_URL}/api/auth/dev?ns=${fakeHash('gc-drafts-walk')}`);

  // Three blobs: referenced by the mirror draft, referenced ONLY by a second
  // draft, and referenced by nothing.
  for (const id of ['mirror-blob', 'flash-otherdraft-blob', 'orphan-blob']) {
    const put = await request.put(`${E2E_BASE_URL}/api/blob/${id}`, {
      headers: { 'content-type': 'application/octet-stream' },
      data: Buffer.from(`${id}-bytes`),
    });
    expect(put.ok()).toBeTruthy();
  }

  // Stored v2 state: draft_main (mirror) references mirror-blob; draft_side
  // references otherdraft-blob (raw id — the walk normalizes the flash- prefix).
  const seed = await request.put(`${E2E_BASE_URL}/api/state`, {
    data: makeV2Doc([
      makeDraft('draft_main', { layers: [makeLayer({ imageBlobId: 'mirror-blob' })] }),
      makeDraft('draft_side', { layers: [makeLayer({ imageBlobId: 'otherdraft-blob' })] }),
    ]),
  });
  expect(seed.status()).toBe(200);

  // A STALE old-bundle client computed its keep from the active stores only —
  // it has no idea draft_side exists. The server's own walk of the stored
  // envelope must protect draft_side's blob anyway.
  const gcRes = await request.post(`${E2E_BASE_URL}/api/blob/gc`, {
    headers: { 'content-type': 'application/json' },
    data: { keep: ['mirror-blob'] },
  });
  expect(gcRes.ok()).toBeTruthy();
  expect(await gcRes.json()).toEqual({ deleted: 1, kept: 2 });

  expect((await request.get(`${E2E_BASE_URL}/api/blob/mirror-blob`)).status()).toBe(200);
  expect((await request.get(`${E2E_BASE_URL}/api/blob/flash-otherdraft-blob`)).status()).toBe(200);
  expect((await request.get(`${E2E_BASE_URL}/api/blob/orphan-blob`)).status()).toBe(404);
});
