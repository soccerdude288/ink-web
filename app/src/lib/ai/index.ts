// Provider entry point. The server (Hono app at /api/generate) decides which
// upstream model to call based on its own env. The browser just POSTs the
// request and gets back base64 PNGs — no API keys live here.

import { ServerProvider } from './providers/server';
import type { FlashProvider } from './types';

export type { FlashGenRequest, FlashGenResult, FlashProvider } from './types';
export { buildPrompt } from './prompt';
export { useHealth } from './health';
export type { Health, ProviderId } from './health';

export function getProvider(): FlashProvider {
  return ServerProvider;
}
