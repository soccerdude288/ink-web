// "Is this actually a different sleeve, or the same one with new adjectives?"
// measured, not asked for.
//
// THE FAILURE THIS EXISTS FOR. Live, on production: the user typed "Do it
// again with a fresh design" and got back a plan whose summary sentence
// differed from the previous one by a single word ("featuring" -> "with").
// Same pieces, same zones, same motifs. Replaying the plan into the transcript
// (planDigest.ts) removes the model's EXCUSE for that — it can now see what it
// proposed — but it does not remove the tendency, and the codebase has already
// run this experiment once: finalizeSittings' comment in types.ts records ten
// live runs in which the sitting-hour budget was asked for three different
// ways and violated every time, until it was moved into code. Comparing two
// sets of words and counting the overlap is arithmetic. So it happens here,
// and the model is told the numbers rather than asked to try harder.
//
// Reuses blockout.ts's tokenizer/stopwords rather than declaring a second one
// — see the export note there.

import { tokenizeWords } from './blockout';
import type { SleevePlan } from './types';

/**
 * Above this, a "fresh" plan is treated as a re-skin of the live one and never
 * reaches the user on the first try.
 *
 * 0.6 is a judgement call anchored on the repro above, which scores ~1.0
 * (identical piece set), against a genuinely different sleeve — different
 * anchor subjects and a different zone layout — which lands well under 0.3
 * even when the art direction is deliberately kept. The gap between those two
 * is wide, so the exact cut matters less than being somewhere inside it; 0.6
 * sits closer to the "obviously a repeat" end on purpose, because a false
 * REJECT costs one extra model call and a false ACCEPT costs the user the
 * exact bug they reported. Wants one live tuning pass.
 */
export const NOVELTY_REJECT_THRESHOLD = 0.6;

export type PlanNovelty = {
  /** 0 = nothing in common, 1 = the same plan. */
  similarity: number;
  /** [shared, total-in-the-new-plan] motif tokens. */
  motifOverlap: [number, number];
  /** [shared, total-in-the-new-plan] distinct zones. */
  zoneOverlap: [number, number];
  sameStyle: boolean;
};

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1; // two empty plans really are the same plan
  let shared = 0;
  for (const v of a) if (b.has(v)) shared++;
  return shared / (a.size + b.size - shared);
}

function sharedCount(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const v of a) if (b.has(v)) shared++;
  return shared;
}

function motifTokens(plan: SleevePlan): Set<string> {
  return tokenizeWords(
    plan.pieces.flatMap((p) => p.motifs),
    plan.pieces.map((p) => p.title),
  );
}

function zoneSet(plan: SleevePlan): Set<string> {
  return new Set(plan.pieces.map((p) => p.zone));
}

/**
 * How much `next` repeats `prev`.
 *
 * Deliberately compares SUBJECT MATTER and LAYOUT, not prose. The summary, the
 * concept paragraph and the flowNotes are exactly the surface a model varies
 * when it wants to look like it changed something, so scoring them would score
 * the lie. Motif tokens and piece titles say what is actually being tattooed;
 * zones say where. Style equality contributes a little (a fresh sleeve MAY
 * legitimately keep the art direction the user asked for, so it can't dominate)
 * and is reported separately so a caller can say something more specific.
 */
export function planNovelty(prev: SleevePlan, next: SleevePlan): PlanNovelty {
  const prevMotifs = motifTokens(prev);
  const nextMotifs = motifTokens(next);
  const prevZones = zoneSet(prev);
  const nextZones = zoneSet(next);
  const sameStyle = prev.artDirection.style === next.artDirection.style;

  // One combined token space rather than an average of three separate Jaccards:
  // a plan can shuffle a motif from a title into a motifs array (or move a
  // piece one zone over) without being any fresher, and a combined set doesn't
  // reward that. Style is a single bit worth a tenth — enough to break a tie
  // between two otherwise-similar plans, never enough to condemn a genuinely
  // different one.
  const prevAll = new Set([...prevMotifs, ...[...prevZones].map((z) => `zone:${z}`)]);
  const nextAll = new Set([...nextMotifs, ...[...nextZones].map((z) => `zone:${z}`)]);
  const similarity = 0.9 * jaccard(prevAll, nextAll) + 0.1 * (sameStyle ? 1 : 0);

  return {
    similarity,
    motifOverlap: [sharedCount(nextMotifs, prevMotifs), nextMotifs.size],
    zoneOverlap: [sharedCount(nextZones, prevZones), nextZones.size],
    sameStyle,
  };
}

/**
 * The system note pushed into the retry turn. Names the overlap BY THE NUMBERS
 * — "8 of 10 motifs" is a fact the model can act on, where "please be more
 * original" is the fifth adjective in a prompt that already has four. Also
 * spells out what "different" means concretely (subjects, layout, direction),
 * because "different" alone is what produced a one-word delta last time.
 */
export function describeOverlap(n: PlanNovelty): string {
  const [motifShared, motifTotal] = n.motifOverlap;
  const [zoneShared, zoneTotal] = n.zoneOverlap;
  return (
    `[That plan repeats the live one: ${motifShared} of ${motifTotal} motifs and ` +
    `${zoneShared} of ${zoneTotal} zones are identical` +
    (n.sameStyle ? ', and the art direction is unchanged' : '') +
    `. Propose a genuinely different composition — different anchor subjects, a different ` +
    `zone layout, or a different art direction. Call propose_sleeve_plan again; do not reply in prose.]`
  );
}

/** Copy for the card when the retry ALSO came back near-identical. Shown once,
 *  with the plan, instead of burning a third call: at that point the honest
 *  read is that the model has one idea for this brief, and the user is better
 *  served steering than watching us roll again. */
export const NEAR_DUPLICATE_NOTE =
  "this is close to your current plan — tell me what to change instead, and i'll edit it";
