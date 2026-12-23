// Bounds on what one request, one account, and the whole site can cost.
//
// Anyone with a Google account can sign in, and the client is not trusted: it
// can send any JSON it likes. Everything here is about keeping a hostile (or
// just looping) client from running up the AI bill or reading provider
// internals out of an error message.

import { rateLimitOk } from './auth.js';

/** Longest image prompt accepted. The app's own prompts are far shorter. */
export const MAX_PROMPT_CHARS = 16_000;
/** Most reference images per request. Matches the UI. Each one is a paid
 *  vision call, so an uncapped array multiplies one request into thousands. */
export const MAX_REFERENCES = 6;
/** Most variants per request. Matches the UI. */
export const MAX_VARIANTS = 6;
/** Longest single chat message, and longest whole transcript, sent upstream. */
export const MAX_CHAT_MESSAGE_CHARS = 8_000;
export const MAX_CHAT_TOTAL_CHARS = 60_000;

/** Keep only inline (data: URL) images, at most `max`. A remote URL would make
 *  the AI provider fetch an address of the caller's choosing. */
export function inlineImages(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((s): s is string => typeof s === 'string' && /^data:[\w.+/-]+;base64,/.test(s))
    .slice(0, max);
}

/** A whole number from 1 to MAX_VARIANTS, or undefined to take the default. */
export function clampVariants(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return Math.min(MAX_VARIANTS, Math.max(1, Math.floor(v)));
}

/** Trim each message, then drop the oldest until the transcript fits. */
export function boundTranscript<T extends { content: string }>(messages: T[]): T[] {
  const out: T[] = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const content = m.content.slice(0, MAX_CHAT_MESSAGE_CHARS);
    if (total + content.length > MAX_CHAT_TOTAL_CHARS) break;
    total += content.length;
    out.unshift({ ...m, content });
  }
  return out;
}

/** Provider errors can quote part of the API key or the organization id.
 *  Remove those before the message goes back to the browser. */
export function publicError(msg: string): string {
  return msg.replace(/\b(sk|org|proj|key)[-_][A-Za-z0-9*_-]{4,}/g, '$1-[hidden]');
}

const DAY_S = 86_400;

/** Image uploads one account may make per day, so a script can't fill the blob
 *  store. Normal use (generations, photos, a project import) is far below it. */
export function uploadBudgetOk(ns: string): Promise<boolean> {
  return rateLimitOk(ns, limitFromEnv('INK_DAILY_UPLOADS', 2000), DAY_S, 'upload-day');
}

function limitFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Daily ceilings on paid calls: one per account, one for the whole site. The
 * per-minute limits alone still allow tens of thousands of images a day, and a
 * second Google account gets a fresh allowance, so only a site-wide number
 * actually bounds the bill. The account is checked first, so someone who is
 * already over their own limit can't use up everyone else's.
 */
export async function dailyBudgetOk(ns: string, kind: 'image' | 'chat'): Promise<boolean> {
  const [perAccount, total] =
    kind === 'image'
      ? [limitFromEnv('INK_DAILY_IMAGES', 150), limitFromEnv('INK_DAILY_IMAGES_TOTAL', 600)]
      : [limitFromEnv('INK_DAILY_CHATS', 300), limitFromEnv('INK_DAILY_CHATS_TOTAL', 1500)];
  if (!(await rateLimitOk(ns, perAccount, DAY_S, `${kind}-day`))) return false;
  return rateLimitOk('all', total, DAY_S, `${kind}-day-all`);
}
