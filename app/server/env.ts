// Server-side environment & provider availability.
// Reads from process.env so it works both inside Vite (dev) and inside the
// standalone Node entry (prod). Use `node --env-file=.env` or `tsx --env-file=.env`
// to load .env automatically; Vite picks up VITE_*-prefixed vars on its own and
// we read OPENAI_API_KEY / FAL_KEY explicitly.

export type ProviderId = 'openai' | 'fal' | 'placeholder';

export type Env = {
  openaiKey?: string;
  falKey?: string;
};

export function loadEnv(): Env {
  return {
    openaiKey: process.env.OPENAI_API_KEY?.trim() || undefined,
    falKey: process.env.FAL_KEY?.trim() || undefined,
  };
}

export function availableProviders(env: Env = loadEnv()): ProviderId[] {
  const out: ProviderId[] = [];
  if (env.openaiKey) out.push('openai');
  if (env.falKey) out.push('fal');
  // Placeholder is always available as a fallback so the UI is never broken.
  out.push('placeholder');
  return out;
}

export function defaultProvider(env: Env = loadEnv()): ProviderId {
  if (env.openaiKey) return 'openai';
  if (env.falKey) return 'fal';
  return 'placeholder';
}
