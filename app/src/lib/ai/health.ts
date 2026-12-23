// Tiny hook for reading server-side provider availability so the UI can show
// "server ready · OpenAI" or "server has no providers configured" without the
// user typing anything.

import { useEffect, useState } from 'react';

export type ProviderId = 'openai' | 'fal' | 'placeholder';

export type Health = {
  ok: true;
  providers: ProviderId[];
  defaultProvider: ProviderId;
  /** Whether the server can run the conversational assistant (it has an
   *  OpenAI key). Drives the chat-vs-form lane default on Flash — keyless
   *  servers (e2e, fresh local setups) fall back to the form lane instead of
   *  surfacing a 503 mid-chat. Old servers omit the field → undefined → treated
   *  as unavailable, which fails in the safe direction. */
  chat: boolean;
};

export function useHealth() {
  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/health');
        if (!res.ok) throw new Error(`status ${res.status}`);
        const json = (await res.json()) as Health;
        if (!cancelled) setHealth(json);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return { health, error };
}
