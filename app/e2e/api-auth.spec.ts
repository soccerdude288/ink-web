import { test, expect } from '@playwright/test';

// Pure server-side checks using Playwright's `request` fixture, which keeps a
// cookie jar across calls in a test — so a dev-login response's session cookie
// rides along on the follow-up requests.

const NS = 'a'.repeat(64);

test('GET /api/state without a session is 401', async ({ request }) => {
  const r = await request.get('/api/state');
  expect(r.status()).toBe(401);
});

test('PUT /api/state without a session is 401', async ({ request }) => {
  const r = await request.put('/api/state', { data: { arm: {} } });
  expect(r.status()).toBe(401);
});

test('POST /api/generate without a session is 401 (no more open cost-bomb)', async ({
  request,
}) => {
  // This is the security regression guard: /api/generate used to be wide open,
  // letting anyone drive the OpenAI bill. It must now require auth.
  const r = await request.post('/api/generate', {
    data: { prompt: 'test', widthCm: 9, heightCm: 11, provider: 'placeholder' },
  });
  expect(r.status()).toBe(401);
});

test('the old /api/account/create endpoint is gone (404)', async ({ request }) => {
  const r = await request.post('/api/account/create', { data: { hash: NS } });
  expect(r.status()).toBe(404);
});

test('after a dev login, GET /api/state is 200', async ({ request }) => {
  const login = await request.post(`/api/auth/dev?ns=${NS}`);
  expect(login.ok()).toBe(true);
  const r = await request.get('/api/state');
  expect(r.status()).toBe(200);
});

test('GET /api/blob/<traversal> after login is rejected (400) — not a leaked file', async ({
  request,
}) => {
  await request.post(`/api/auth/dev?ns=${NS}`);
  const r = await request.get('/api/blob/..%2Fetc%2Fpasswd');
  expect(r.status()).toBe(400);
});

test('POST /api/generate with a session + placeholder returns base64 PNGs', async ({
  request,
}) => {
  await request.post(`/api/auth/dev?ns=${NS}`);
  const r = await request.post('/api/generate', {
    data: {
      prompt: 'test',
      widthCm: 9,
      heightCm: 11,
      variants: 2,
      provider: 'placeholder',
    },
  });
  expect(r.ok()).toBe(true);
  const body = await r.json();
  expect(Array.isArray(body.results)).toBe(true);
  expect(body.results.length).toBe(2);
  for (const result of body.results) {
    expect(typeof result.pngBase64).toBe('string');
    expect(result.pngBase64.length).toBeGreaterThan(50);
    expect(result.provider).toBe('placeholder');
  }
});
