// Server security tests. No network and no real keys: `fetch` is replaced with
// a fake that records every outbound call, storage is a temp HOME, and sign-in
// uses the dev login. Run with `npm run test:server`.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const HOME = mkdtempSync(path.join(os.tmpdir(), 'ink-security-'));
after(() => rmSync(HOME, { recursive: true, force: true }));

// Set before the server loads: storage paths are resolved at import time.
Object.assign(process.env, {
  HOME,
  INK_DEV_AUTH: '1',
  OPENAI_API_KEY: 'test-key',
  GOOGLE_CLIENT_ID: '',
  GOOGLE_CLIENT_SECRET: '',
  GOOGLE_IOS_CLIENT_ID: 'ios-client',
  AUTH_BASE_URL: 'http://ink.test',
  FAL_KEY: '',
});
for (const k of ['VERCEL', 'INK_FORCE_VERCEL_STORAGE']) delete process.env[k];

const { default: app } = await import('./api.js');
const { publicError, boundTranscript, MAX_CHAT_TOTAL_CHARS } = await import('./limits.js');

type Call = { url: string; body: unknown };
let calls: Call[] = [];
let respond: (url: string) => Response;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  calls.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body });
  return respond(url);
}) as typeof fetch;

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  calls = [];
  respond = (url) =>
    url.includes('/images/')
      ? json({ data: [{ b64_json: 'AAAA' }] })
      : json({ choices: [{ message: { content: 'ok' } }] });
});

type Send = (path: string, init?: RequestInit) => Promise<Response>;

let accounts = 0;
/** Sign in as a brand-new account and return a request function carrying its cookie. */
async function user(): Promise<{ ns: string; req: Send }> {
  const ns = (++accounts).toString(16).padStart(64, '0');
  const login = await app.request(`/api/auth/dev?ns=${ns}`, { method: 'POST' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  return { ns, req: async (p, init = {}) => app.request(p, { ...init, headers: { cookie } }) };
}

const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });
const put = (body: unknown): RequestInit => ({ method: 'PUT', body: JSON.stringify(body) });
const IMG = 'data:image/png;base64,AAAA';

const tile = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  imageBlobId: id,
  widthCm: 5,
  heightCm: 5,
  createdAt: 1,
  ...over,
});

test('every per-account route refuses a request with no session', async () => {
  const routes: Array<[string, string]> = [
    ['GET', '/api/state'],
    ['PUT', '/api/state'],
    ['GET', '/api/blob/x'],
    ['PUT', '/api/blob/x'],
    ['DELETE', '/api/blob/x'],
    ['POST', '/api/blob/gc'],
    ['GET', '/api/blobs'],
    ['GET', '/api/discover'],
    ['GET', `/api/shared/${'a'.repeat(64)}/x`],
    ['POST', '/api/generate'],
    ['POST', '/api/chat'],
    ['POST', '/api/describe'],
    ['GET', '/api/shares/in'],
    ['GET', '/api/drafts/d/shares'],
    ['POST', '/api/drafts/d/shares'],
    ['DELETE', '/api/drafts/d/shares/someone'],
    ['DELETE', '/api/shares/in/someone/d'],
    ['GET', '/api/collab/someone/d'],
    ['PUT', '/api/collab/someone/d'],
    ['GET', '/api/collab/someone/d/blob/x'],
    ['PUT', '/api/collab/someone/d/blob/x'],
    ['POST', '/api/collab/someone/d/fork'],
    ['GET', '/api/handle/check?h=abc'],
    ['POST', '/api/handle/claim'],
    ['GET', '/api/users/resolve?handle=abc'],
  ];
  for (const [method, p] of routes) {
    const r = await app.request(p, { method });
    assert.equal(r.status, 401, `${method} ${p}`);
  }
  assert.equal(calls.length, 0);
});

test('dev login is refused on Vercel even when the flag is set', async () => {
  process.env.VERCEL = '1';
  try {
    assert.equal((await app.request('/api/auth/dev', { method: 'POST' })).status, 404);
  } finally {
    delete process.env.VERCEL;
  }
});

test('another account can read a shared image, and nothing else', async () => {
  const owner = await user();
  const other = await user();
  for (const id of ['flash-open', 'flash-private', 'capture-photo']) {
    assert.equal((await owner.req(`/api/blob/${id}`, { method: 'PUT', body: id })).status, 200);
  }
  const save = (shared: boolean) =>
    owner.req('/api/state', put({ library: { tiles: [tile('open', { shared }), tile('private')] } }));
  await save(true);

  const read = (id: string) => other.req(`/api/shared/${owner.ns}/${id}`);
  const ok = await read('open');
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'flash-open');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await read('private')).status, 404);
  assert.equal((await read('flash-private')).status, 404);
  assert.equal((await read('capture-photo')).status, 404);

  await save(false);
  assert.equal((await read('open')).status, 404, 'unsharing revokes access');
});

test('one malformed library cannot break Discover or publish extra fields', async () => {
  const bad = await user();
  const good = await user();
  for (const tiles of [5, [null, 7, 'x', { shared: true }]]) {
    await bad.req('/api/state', put({ library: { tiles } }));
    await good.req(
      '/api/state',
      put({ library: { tiles: [tile('fine', { shared: true, motifs: 3, swatch: 'url(//x)', hash: 'h' })] } }),
    );
    const r = await good.req('/api/discover');
    assert.equal(r.status, 200);
    const mine = ((await r.json()) as { tiles: Array<Record<string, unknown>> }).tiles.filter(
      (t) => t.authorHash === good.ns,
    );
    assert.equal(mine.length, 1);
    assert.equal(mine[0].motifs, undefined);
    assert.equal(mine[0].swatch, undefined);
    assert.equal(mine[0].hash, undefined);
  }
});

test('an editor cannot overwrite an image the owner already has', async () => {
  const owner = await user();
  const editor = await user();
  await owner.req('/api/handle/claim', post({ handle: 'owner-one' }));
  await editor.req('/api/handle/claim', post({ handle: 'editor-one' }));
  await owner.req('/api/blob/flash-mine', { method: 'PUT', body: 'original' });
  await owner.req('/api/state', put({ schema: 2, drafts: { d1: { id: 'd1', name: 'n' } } }));
  const shared = await owner.req('/api/drafts/d1/shares', post({ handle: 'editor-one', role: 'edit' }));
  assert.equal(shared.status, 200);

  const upload = (id: string, body: string) =>
    editor.req(`/api/collab/owner-one/d1/blob/${id}`, { method: 'PUT', body });
  assert.equal((await upload('flash-mine', 'replaced')).status, 409);
  assert.equal((await upload('mine', 'replaced')).status, 409);
  assert.equal((await upload('flash-mine', 'original')).status, 200, 'same bytes is a retry');
  assert.equal((await upload('flash-new', 'new')).status, 200);
  assert.equal(await (await owner.req('/api/blob/flash-mine')).text(), 'original');
});

test('one generate request cannot fan out into many paid calls', async () => {
  const { req } = await user();
  const base = { prompt: 'a fern', widthCm: 5, heightCm: 5, provider: 'openai' };
  const r = await req(
    '/api/generate',
    post({ ...base, variants: 1e9, quality: 'high', references: Array(500).fill(IMG) }),
  );
  assert.equal(r.status, 200);
  assert.equal(calls.filter((x) => x.url.includes('/chat/')).length, 6);
  const image = calls.filter((x) => x.url.includes('/images/'));
  assert.equal(image.length, 1);
  assert.equal((image[0].body as { quality: string }).quality, 'low');

  calls = [];
  await req('/api/generate', post({ ...base, references: ['https://example.com/a.png'] }));
  assert.equal(calls.filter((x) => x.url.includes('/chat/')).length, 0, 'remote URLs are dropped');

  const swatches = await req('/api/generate', post({ ...base, provider: 'placeholder', variants: 1e9 }));
  assert.equal(((await swatches.json()) as { results: unknown[] }).results.length, 6);
  assert.equal((await req('/api/generate', post({ ...base, prompt: 'x'.repeat(16_001) }))).status, 400);
});

test('daily ceilings hold per account and across accounts', async () => {
  const chat = (u: { req: Send }) =>
    u.req('/api/chat', post({ messages: [{ role: 'user', content: 'hi' }] }));
  process.env.INK_DAILY_CHATS = '2';
  try {
    const a = await user();
    assert.equal((await chat(a)).status, 200);
    assert.equal((await chat(a)).status, 200);
    assert.equal((await chat(a)).status, 429);
    assert.equal((await chat(await user())).status, 200);
    process.env.INK_DAILY_CHATS_TOTAL = '3';
    assert.equal((await chat(await user())).status, 429);
  } finally {
    delete process.env.INK_DAILY_CHATS;
    delete process.env.INK_DAILY_CHATS_TOTAL;
  }
});

test('long transcripts are trimmed from the oldest end', () => {
  const out = boundTranscript(
    Array.from({ length: 40 }, (_, i) => ({ role: 'user', content: String(i).padEnd(20_000, '.') })),
  );
  assert.ok(out.reduce((n, m) => n + m.content.length, 0) <= MAX_CHAT_TOTAL_CHARS);
  assert.ok(out.at(-1)!.content.startsWith('39'));
});

test('provider errors do not carry key or organization fragments', async () => {
  const raw = 'Incorrect API key provided: sk-proj-ab12****wxyz. Rate limit in organization org-AbC123xyz';
  assert.doesNotMatch(publicError(raw), /ab12|wxyz|AbC123/);
  respond = () => json({ error: { message: raw } }, 401);
  const { req } = await user();
  const r = await req('/api/chat', post({ messages: [{ role: 'user', content: 'hi' }] }));
  assert.equal(r.status, 502);
  assert.doesNotMatch(await r.text(), /ab12|wxyz|AbC123/);
});

test('native sign-in checks audience, issuer, expiry and origin', async () => {
  const good = {
    sub: 'person-1',
    aud: 'ios-client',
    iss: 'https://accounts.google.com',
    exp: String(Math.floor(Date.now() / 1000) + 600),
  };
  let n = 0;
  const signIn = (claims: object, headers: Record<string, string> = {}) => {
    respond = () => json(claims);
    return app.request('/api/auth/google/native', {
      ...post({ idToken: 'token' }),
      headers: { 'x-forwarded-for': `192.0.2.${++n}`, ...headers },
    });
  };
  assert.equal((await signIn({ ...good, aud: 'another-app' })).status, 401);
  assert.equal((await signIn({ ...good, iss: 'https://example.com' })).status, 401);
  assert.equal((await signIn({ ...good, exp: '1' })).status, 401);
  assert.equal((await signIn({ ...good, sub: undefined })).status, 401);
  assert.equal((await signIn(good, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await signIn(good, { origin: 'null' })).status, 403);

  const ok = await signIn(good);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('set-cookie')!, /ink_session=[0-9a-f]{64};.*HttpOnly; SameSite=Lax/);
});
