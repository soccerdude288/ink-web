// One home for turning machine errors into user copy (raw
// provider strings and solver internals were surfacing verbatim in toasts,
// chat bubbles, and plan rows — "no free spot in band y[55.525, 59.5]").
//
// API (small on purpose):
//
//   humanize(message)  → plain-language copy for KNOWN provider/solver/network
//                        shapes; unknown strings pass through lightly cleaned
//                        (prefixes stripped, whitespace collapsed, length
//                        capped) rather than being mislabeled.
//
// Add new mappings here — never inline another per-component translator (the
// SleevePlanPanel one this file absorbed was explicitly a stopgap).

type Rule = { test: RegExp; copy: string };

// Ordered: first match wins. Anchored loosely on purpose — providers wrap the
// same failure in varying envelopes ("OpenAI API error: Rate limit reached…").
const RULES: Rule[] = [
  // --- sleeve placement solver (lib/sleeve/place.ts) -----------------------
  {
    test: /^no free spot/i,
    copy: 'not enough room in this zone — try a smaller size or a different zone',
  },
  {
    test: /no usable height/i,
    copy: 'this zone is too short for this piece — reduce the height or pick a different zone',
  },
  {
    test: /below the \d+% shrink floor/i,
    copy: 'far too big for this zone — shrink it well down or pick a roomier zone',
  },
  {
    test: /^unrecognized zone/i,
    copy: "this piece's zone isn't recognized — pick a zone below to fix it",
  },
  // --- provider throttling / quota -----------------------------------------
  {
    test: /rate.?limit|too many requests|\b429\b/i,
    copy: 'the image service is busy right now — wait a minute and try again',
  },
  {
    test: /insufficient_quota|quota|billing|credit balance|payment required|\b402\b/i,
    copy: 'the image service hit its usage limit — try again later',
  },
  // --- safety / moderation --------------------------------------------------
  {
    test: /content.?policy|moderation|safety system|flagged/i,
    copy: "the image service declined this request — try rewording your description",
  },
  // --- network / fetch ------------------------------------------------------
  {
    test: /failed to fetch|networkerror|network request failed|load failed|fetch failed|ERR_NETWORK|ERR_INTERNET/i,
    copy: "couldn't reach the server — check your connection and try again",
  },
  {
    test: /timed?.?out|timeout|deadline/i,
    copy: 'the request took too long — try again',
  },
  {
    test: /aborted|abort/i,
    copy: 'the request was cancelled',
  },
  // --- server-side blowups --------------------------------------------------
  {
    test: /internal server error|\b50[0234]\b|bad gateway|service unavailable|gateway timeout/i,
    copy: 'something went wrong on the server — try again in a moment',
  },
  {
    test: /unauthorized|\b401\b|invalid api key|incorrect api key/i,
    copy: "the image service rejected the app's credentials — try again later",
  },
];

/** Boilerplate wrappers providers/browsers prepend that carry no meaning for
 *  the user ("Error: …", "OpenAI API error: …", "TypeError: …"). */
const PREFIX = /^\s*(?:(?:Type|Range|Syntax|Fetch)?Error|OpenAI(?: API)? error|API error|Request failed)\s*:\s*/i;

const MAX_LEN = 200;

/**
 * Map a raw error message to plain user copy. Known provider / solver /
 * network shapes get rewritten; anything unrecognized passes through cleaned
 * up (prefixes stripped, whitespace collapsed, capped at ~200 chars) so an
 * honest-but-ugly message still beats a wrong friendly one.
 */
export function humanize(message: string): string {
  const raw = (message ?? '').trim();
  if (!raw) return 'something went wrong — try again';
  for (const rule of RULES) {
    if (rule.test.test(raw)) return rule.copy;
  }
  // Unknown: strip boilerplate prefixes (possibly stacked), collapse
  // whitespace/newlines, cap the length so a JSON blob can't flood a toast.
  let cleaned = raw;
  while (PREFIX.test(cleaned)) cleaned = cleaned.replace(PREFIX, '');
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (cleaned.length > MAX_LEN) cleaned = cleaned.slice(0, MAX_LEN - 1).trimEnd() + '…';
  return cleaned || 'something went wrong — try again';
}
