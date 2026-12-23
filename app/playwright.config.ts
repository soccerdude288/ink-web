import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

// Per-suite isolated HOME so the dev server's accounts.ts (which writes to
// `os.homedir()/.ink`) never touches the developer's real ~/.ink. We make
// this fresh-per-run to keep tests hermetic — every `npx playwright test`
// starts from an empty server-side account store.
const E2E_HOME = path.join(os.tmpdir(), `ttp-e2e-home-${process.pid}-${Date.now()}`);
fs.mkdirSync(E2E_HOME, { recursive: true });

const PORT = Number(process.env.E2E_PORT ?? 5188);
export const E2E_BASE_URL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false, // server-side state is shared per-process; keep sequential
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: {
    baseURL: E2E_BASE_URL,
    trace: 'retain-on-failure',
    actionTimeout: 10_000,
    navigationTimeout: 20_000,
  },
  webServer: {
    // Spawn an isolated Vite dev server. NO_SSL=1 disables the basic-ssl
    // plugin (so headless Chrome doesn't have to trust a self-signed cert),
    // HOME points at a per-run temp dir (so accounts.ts/blobs land there),
    // and OPENAI_API_KEY / FAL_KEY are explicitly unset so /api/generate
    // falls through to the deterministic placeholder provider.
    command: `npx vite --port ${PORT} --host 127.0.0.1`,
    url: `${E2E_BASE_URL}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      NO_SSL: '1',
      HOME: E2E_HOME,
      // Enable the password-less dev login so the suite can authenticate
      // without a real Google round-trip (server/auth.ts hard-gates this to
      // non-Vercel + this flag). Blank the real Google creds for hermeticity.
      INK_DEV_AUTH: '1',
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      AUTH_BASE_URL: '',
      // Force placeholder.
      OPENAI_API_KEY: '',
      FAL_KEY: '',
      // Hermetic storage: blank the Vercel/Upstash creds that `vercel env pull`
      // leaves in .env.local (which Vite's loadEnv would otherwise inject), so
      // the suite always uses the ~/.ink filesystem driver and never touches
      // production Redis/Blob. Belt-and-suspenders with the VERCEL gate in
      // server/storage/vercel.ts.
      VERCEL: '',
      INK_FORCE_VERCEL_STORAGE: '',
      BLOB_READ_WRITE_TOKEN: '',
      KV_REST_API_URL: '',
      KV_REST_API_TOKEN: '',
      UPSTASH_REDIS_REST_URL: '',
      UPSTASH_REDIS_REST_TOKEN: '',
      // Disable the blob-GC fresh-blob grace window (default 1h): backup-gc
      // deletes tiles and expects the blobs it JUST uploaded to be collected
      // immediately, which the grace would otherwise make nondeterministic.
      INK_GC_GRACE_MS: '0',
      // Keep noise down; vite is chatty.
      NODE_ENV: 'development',
    },
  },
  projects: [
    {
      name: 'desktop-chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
});
