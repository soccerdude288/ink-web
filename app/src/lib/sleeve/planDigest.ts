// Render a SleevePlan back into text the CHAT model can read.
//
// WHY THIS EXISTS. buildWireTranscript (lib/ai/assistantClient.ts) used to
// collapse a whole sleeve plan to one line — the model's own prose summary —
// and drop everything else: pieces, titles, zones, sizes, roles, motifs,
// flowNotes. So on the second turn the model was being asked to vary a design
// it could not see. The live repro is exact and damning: "Let's do neo trad. I
// like flowers, skulls, etc" produced a plan, and "Do it again with a fresh
// design" produced a plan whose summary differed by ONE WORD ("featuring" ->
// "with"). It varied the only thing it could see. Iteration was impossible for
// the same reason — "make the shoulder piece bigger" has no referent when the
// model has no record of proposing a shoulder piece.
//
// WHY PROSE AND NOT JSON. The obvious alternative is to replay the tool-call
// arguments verbatim. Ten pieces of JSON is roughly 3x the tokens of the lines
// below (every field name repeated ten times, plus braces and quoting), and a
// chat model reads a numbered table more reliably than it reads a nested
// object — the thing we need it to do is address piece #3, which a table makes
// literal. The digest is lossy on purpose: it carries what a revision decision
// needs (what, where, how big, how long, what it connects to) and drops what
// only the renderer needs (ids, layerIds, blob ids, manual drop coordinates).
//
// The numbering here is a CONTRACT, not a display detail: revise.ts resolves
// the model's `ref` against it (see pieceByRef), so both must sort the same
// way. Sorting is by `order`, the plan's own build sequence, with the array
// position as a stable tiebreak so two pieces sharing an order never swap
// between one turn and the next.

import type { PlannedPiece, SleevePlan } from './types';

/** The pieces in the exact sequence the digest numbers them, #1 = index 0.
 *  The single source of that ordering — never re-derive it inline. */
export function piecesInRefOrder(plan: SleevePlan): PlannedPiece[] {
  return plan.pieces
    .map((piece, index) => ({ piece, index }))
    .sort((a, b) => a.piece.order - b.piece.order || a.index - b.index)
    .map(({ piece }) => piece);
}

/** Resolve the `#N` the digest printed back to a piece. 1-based, because that
 *  is what the model was shown; out-of-range returns null so callers can
 *  report the miss rather than silently patching the wrong piece. */
export function pieceByRef(plan: SleevePlan, ref: number): PlannedPiece | null {
  if (!Number.isInteger(ref) || ref < 1) return null;
  const ordered = piecesInRefOrder(plan);
  return ordered[ref - 1] ?? null;
}

/** cm as a human would write it on a spec sheet — "14x18", not "14.0x18.0"
 *  and never "13.999999999". */
function dim(n: number): string {
  return (Math.round(n * 10) / 10).toString();
}

function lineForPiece(piece: PlannedPiece, ref: number): string {
  const parts = [
    `#${ref} [${piece.role}] "${piece.title}"`,
    piece.zone,
    `${dim(piece.widthCm)}x${dim(piece.heightCm)}cm`,
    `${piece.estHours}h`,
    `sitting ${piece.sittingIndex + 1}`,
  ];
  if (piece.motifs.length) parts.push(`motifs: ${piece.motifs.join(', ')}`);
  if (piece.flowNote.trim()) parts.push(`flow: ${piece.flowNote.trim()}`);
  // Only stated when TRUE/non-default. A line that spells out every negative
  // ("needsPhoto: false, status: planned") triples in length and buries the
  // fields that actually vary between pieces.
  if (piece.needsPhoto) parts.push('needs a real photo of a specific person');
  if (piece.status !== 'planned') parts.push(`status: ${piece.status}`);
  return parts.join(' · ');
}

/**
 * One deterministic block of text describing the whole plan. Deterministic
 * matters: this feeds a transcript that is otherwise append-only, and a digest
 * that reshuffled between turns would read to the model as the plan having
 * changed when it hadn't.
 *
 * Budget check, because this ships on every sleeve turn: ~45 tokens per piece
 * plus a two-line header, so a 10-piece plan costs ~550 input tokens against a
 * 128k window. It is also orthogonal to max_tokens, which bounds OUTPUT.
 */
export function serializePlanForModel(plan: SleevePlan): string {
  const art = plan.artDirection;
  const lines: string[] = [];
  if (plan.theme.trim()) lines.push(`Original brief from the user: "${plan.theme.trim()}"`);
  lines.push(
    `Art direction (one for the whole sleeve): ${art.style} · ${art.fill} · ${art.tone} · ${art.lineWeight} line.` +
      (art.preamble.trim() ? ` Shared preamble: "${art.preamble.trim()}"` : ''),
  );
  const ordered = piecesInRefOrder(plan);
  lines.push(`${ordered.length} piece${ordered.length === 1 ? '' : 's'}, in build order:`);
  ordered.forEach((piece, i) => lines.push(lineForPiece(piece, i + 1)));
  return lines.join('\n');
}
