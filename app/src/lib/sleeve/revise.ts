// Apply a DIFF to a live sleeve plan, instead of re-emitting the whole thing.
//
// WHY A DIFF. Sleeve mode shipped with exactly one tool, propose_sleeve_plan,
// which requires all thirteen fields on every piece. So "make the shoulder
// piece bigger" could only be answered by re-emitting ten pieces — about 1200
// output tokens against a max_tokens of 1400, i.e. sitting on the truncation
// line — and it forced the model to re-decide nine pieces nobody asked about.
// That is the same mechanism that produced the reported bug: asked to redo
// everything, it redid nothing and changed a word. A three-field edit costs
// ~80 tokens and CANNOT accidentally rewrite the rest.
//
// WHY IDS ARE PRESERVED. A re-propose mints fresh ids (types.ts's coercePiece
// falls back to uid('piece')), which throws away every tileId, layerId and
// photoBlobId the plan has earned — generated art detaches from its piece, the
// blockout layer is orphaned, an attached reference photo is lost. A revision
// patches in place, so a piece that already has art keeps it. This is the one
// guarantee a re-propose can never make, and it is most of why this module
// exists.
//
// WHY NOT THE FULL COERCION PASS. applyPlanEdits deliberately re-coerces with
// { compose: false }. Running finalizeSizeVariety over an edit that says "make
// #3 bigger" would shrink #3 straight back the moment it read as an oversized
// filler — the pass would be undoing the edit it was just handed. Same line
// rebalanceSittings already draws for hand edits (types.ts): bookkeeping
// always re-runs, judgement-overriding passes don't.

import { pieceByRef, piecesInRefOrder } from './planDigest';
import { coerceSleevePlan } from './types';
import type { ArtDirection, PlannedPiece, SleevePlan } from './types';

/** One entry of revise_sleeve_plan's `edits` array. Loosely typed on purpose,
 *  same discipline as every other tool-arg type in this codebase: the model's
 *  output is untrusted and gets re-coerced field-by-field below. */
export type PlanEdit = {
  /** The `#N` the digest printed (planDigest.ts). Required for update/drop. */
  ref?: number;
  op?: 'update' | 'drop' | 'add';
} & Record<string, unknown>;

export type ApplyPlanEditsResult = {
  plan: SleevePlan;
  /** Human-readable, one per applied edit — the revision card's "what changed"
   *  strip, and the only place the user finds out a drop happened. */
  applied: string[];
  /** Refs that resolved to nothing. Returned rather than silently skipped: if
   *  the model addresses piece #11 of a 10-piece plan, the honest answer is
   *  "couldn't find piece 11", not four of five edits landing quietly. */
  rejected: number[];
};

/** The fields a REVISION may touch. Everything absent from this list is
 *  identity or provenance (id, tileId, layerId, photoBlobId, status,
 *  manualDrop) and belongs to the client, not the model — see the module doc.
 *  `sittingIndex` is absent because finalizeSittings re-derives it anyway. */
const EDITABLE_FIELDS = [
  'title',
  'role',
  'zone',
  'subject',
  'motifs',
  'composition',
  'prompt',
  'widthCm',
  'heightCm',
  'order',
  'estHours',
  'flowNote',
  'needsPhoto',
] as const;

function patchFrom(edit: PlanEdit): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const key of EDITABLE_FIELDS) {
    if (edit[key] !== undefined) patch[key] = edit[key];
  }
  return patch;
}

/** "widthCm 12 -> 18" style summary of what an update actually changed, so the
 *  card can say something specific and the user can tell a real edit from a
 *  no-op restatement of the same numbers. */
function describeUpdate(ref: number, piece: PlannedPiece, patch: Record<string, unknown>): string {
  const changed = Object.keys(patch).filter((k) => {
    const before = (piece as unknown as Record<string, unknown>)[k];
    return JSON.stringify(before) !== JSON.stringify(patch[k]);
  });
  const fields = changed.length ? changed.join(', ') : 'no change';
  return `#${ref} ${piece.title}: ${fields}`;
}

/**
 * Merge `edits` into `plan` and return the revised plan.
 *
 * Refs resolve against planDigest's numbering — the same numbering the model
 * was shown one turn earlier — so it can only address pieces it has actually
 * seen. Resolution happens against a SNAPSHOT taken before any edit is applied,
 * so a batch like [drop #2, update #5] means what the model meant when it wrote
 * it, rather than #5 shifting under the drop.
 */
export function applyPlanEdits(
  plan: SleevePlan,
  edits: PlanEdit[],
  artDirectionPatch?: Partial<ArtDirection>,
): ApplyPlanEditsResult {
  const applied: string[] = [];
  const rejected: number[] = [];

  const snapshot = piecesInRefOrder(plan);
  const patchesById = new Map<string, Record<string, unknown>>();
  const droppedIds = new Set<string>();
  const added: Record<string, unknown>[] = [];

  for (const edit of edits ?? []) {
    const op = edit.op ?? (edit.ref === undefined ? 'add' : 'update');

    if (op === 'add') {
      const raw = patchFrom(edit);
      // Land after everything that exists today unless the model said
      // otherwise — an `add` with no order is "and also this", not "and this
      // goes first".
      if (raw.order === undefined) raw.order = snapshot.length + added.length;
      added.push(raw);
      applied.push(`added "${typeof raw.title === 'string' ? raw.title : 'untitled piece'}"`);
      continue;
    }

    const ref = Number(edit.ref);
    const target = pieceByRef(plan, ref);
    if (!target) {
      rejected.push(Number.isFinite(ref) ? ref : -1);
      continue;
    }

    if (op === 'drop') {
      droppedIds.add(target.id);
      applied.push(`dropped #${ref} ${target.title}`);
      continue;
    }

    const patch = patchFrom(edit);
    patchesById.set(target.id, { ...(patchesById.get(target.id) ?? {}), ...patch });
    applied.push(describeUpdate(ref, target, patch));
  }

  const mergedPieces: Record<string, unknown>[] = (
    snapshot.filter((piece) => !droppedIds.has(piece.id)) as unknown as Record<string, unknown>[]
  )
    // Spread the EXISTING piece first so id/tileId/layerId/photoBlobId/status/
    // manualDrop survive by construction — the patch can only overwrite the
    // fields EDITABLE_FIELDS let through.
    .map((piece) => ({ ...piece, ...(patchesById.get(String(piece.id)) ?? {}) }))
    .concat(added);

  // Renumber `order` contiguously from the merged sort, so a drop doesn't leave
  // a hole and the next digest's #N stays 1..N. Sorting FIRST means an explicit
  // `order` in an edit still decides the sequence — this only closes gaps.
  const ordered = mergedPieces
    .map((piece, index) => ({ piece, index }))
    .sort((a, b) => Number(a.piece.order ?? 0) - Number(b.piece.order ?? 0) || a.index - b.index)
    .map(({ piece }, index) => ({ ...piece, order: index }));

  const revised = coerceSleevePlan(
    {
      ...plan,
      artDirection: { ...plan.artDirection, ...(artDirectionPatch ?? {}) },
      pieces: ordered,
      // Passed through only so finalizeSittings can reuse the user's own
      // sitting LABELS; it recomputes the count and the hours from the
      // surviving pieces, so a drop shrinks the session it belonged to rather
      // than leaving it quoting the old total.
      sittings: plan.sittings,
    },
    plan.draftId,
    { compose: false },
  );

  return { plan: revised, applied, rejected };
}
