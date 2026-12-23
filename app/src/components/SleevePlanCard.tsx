import { AlertCircle, Blocks, Camera, Loader2 } from 'lucide-react';
import type { SleevePlan } from '../lib/sleeve/types';
import { NEAR_DUPLICATE_NOTE } from '../lib/sleeve/novelty';
import type { ProposalStatus } from '../stores/assistantStore';

/** 'upper-outer-forearm' -> 'upper outer forearm'. Zones are a fixed enum
 *  (server/assistant.ts's SLEEVE_ZONES), not user text, so a plain hyphen
 *  swap is all the "prettification" this needs. */
function zoneLabel(zone: string): string {
  return zone.replace(/-/g, ' ');
}

/**
 * The confirmation gate for a whole-sleeve plan (server propose_sleeve_plan,
 * routed through AssistantConversation's applyTurn). Mirrors SpecCard /
 * RefineCard / TransformCard's pending → settled treatment, but shows far
 * more: a plan hides ten decisions inside it, and the entire point of this
 * feature is seeing the composition — every piece, its placement, and how
 * sittings split — BEFORE any art gets generated. Confirming here only saves
 * the plan (sleevePlanStore) and lays down coloured placeholders on the arm
 * (lib/sleeve/blockout.ts); it never calls the image model, so there's
 * nothing to "spend" and nothing risky about confirming early.
 */
export function PlanCard({
  planTitle,
  concept,
  flowNotes,
  plan,
  status,
  isRevision,
  editSummary,
  nearDuplicate,
  busy,
  onCommit,
  onCancel,
}: {
  planTitle: string;
  concept: string;
  flowNotes: string;
  plan: SleevePlan;
  status: ProposalStatus;
  /** This card edits an existing plan rather than proposing a new one — see
   *  assistantStore's `revisionOf`. Changes the card's framing entirely: the
   *  user is looking for the ONE row that moved, not reading ten new ones. */
  isRevision?: boolean;
  /** applyPlanEdits' human-readable list of what actually changed. */
  editSummary?: string[];
  /** The novelty gate rejected this as a near-copy of the live plan twice. */
  nearDuplicate?: boolean;
  busy: boolean;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const pieces = [...plan.pieces].sort((a, b) => a.order - b.order);
  const photoPieces = pieces.filter((p) => p.needsPhoto).length;

  if (status !== 'pending') {
    return (
      <div className="self-start rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-3 py-2 text-[11px] text-[var(--text-2)]">
        <span
          className={
            status === 'cancelled' || status === 'superseded' ? 'line-through opacity-60' : ''
          }
        >
          {planTitle || 'sleeve plan'} · {pieces.length} piece{pieces.length === 1 ? '' : 's'} ·{' '}
          {plan.sittings.length} sitting{plan.sittings.length === 1 ? '' : 's'}
        </span>
        {status === 'generated' && (
          <span className="ml-1.5 text-[var(--accent)]">✓ blocked out on your arm</span>
        )}
        {/* Only one plan is ever live per draft, so a committed card that has
            been replaced must stop claiming the arm — it was still saying
            "✓ blocked out on your arm" long after those blocks were gone. */}
        {status === 'superseded' && <span className="ml-1.5">· replaced by a newer plan</span>}
        {status === 'cancelled' && <span className="ml-1.5">· skipped</span>}
      </div>
    );
  }

  return (
    <div
      className="flex w-full max-w-[460px] flex-col gap-3 self-start rounded-md border border-[var(--accent)]/50 bg-[var(--bg-2)] p-3"
      data-testid="sleeve-plan-card"
    >
      <div>
        <span className="eyebrow">{isRevision ? 'plan edit' : 'sleeve plan'}</span>
        {planTitle && (
          <p className="mt-1 text-[13px] font-medium text-[var(--text-0)]">{planTitle}</p>
        )}
        {concept && (
          <p className="mt-1 text-[12px] leading-relaxed text-[var(--text-1)]">{concept}</p>
        )}
      </div>

      {/* What actually changed, above everything else. A revision that renders
          identically to a fresh proposal makes the user re-read ten unchanged
          rows hunting for the one that moved. */}
      {isRevision && (
        <div
          className="rounded-md border border-[var(--accent)]/30 bg-[var(--accent-soft)] px-2.5 py-2"
          data-testid="plan-edit-summary"
        >
          <span className="text-[10px] uppercase tracking-wideish text-[var(--text-3)]">
            {editSummary?.length ?? 0} change{(editSummary?.length ?? 0) === 1 ? '' : 's'}
          </span>
          <ul className="mt-1 flex flex-col gap-0.5">
            {(editSummary ?? []).map((line, i) => (
              <li key={i} className="text-[11px] leading-relaxed text-[var(--text-1)]">
                {line}
              </li>
            ))}
          </ul>
        </div>
      )}

      {nearDuplicate && (
        <div
          className="flex items-start gap-1.5 rounded-md border border-[var(--warning)]/40 bg-[var(--bg-1)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--warning)]"
          data-testid="plan-near-duplicate"
        >
          <AlertCircle size={13} strokeWidth={1.6} className="mt-0.5 shrink-0" />
          <span>{NEAR_DUPLICATE_NOTE}</span>
        </div>
      )}

      {/* Shared art direction — the one mechanism that keeps every piece
          reading as one sleeve instead of ten unrelated tattoos glued to an
          arm; worth surfacing before the piece list, not buried in it. */}
      <div className="rounded-md border border-[var(--border)] bg-[var(--bg-1)] p-2.5">
        <span className="text-[10px] uppercase tracking-wideish text-[var(--text-3)]">
          art direction
        </span>
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          <span className="chip text-[10px]">{plan.artDirection.style}</span>
          <span className="chip text-[10px]">{plan.artDirection.fill}</span>
          <span className="chip text-[10px]">{plan.artDirection.tone}</span>
          <span className="chip text-[10px]">{plan.artDirection.lineWeight} line</span>
        </div>
        {plan.artDirection.preamble && (
          <p className="mt-1.5 text-[11px] italic leading-relaxed text-[var(--text-2)]">
            {plan.artDirection.preamble}
          </p>
        )}
      </div>

      {/* Sitting breakdown — count + hours, the thing that actually gets
          booked. Derived from the pieces, same source of truth the studio's
          sittings view will use later (never a second copy that can drift). */}
      <div className="flex flex-wrap gap-1.5">
        {plan.sittings.map((s) => {
          const count = pieces.filter((p) => p.sittingIndex === s.index).length;
          return (
            <span key={s.index} className="chip text-[10px]">
              {s.label} · {s.estHours.toFixed(1)}h · {count} pc{count === 1 ? '' : 's'}
            </span>
          );
        })}
      </div>

      {photoPieces > 0 && (
        <div className="flex items-start gap-1.5 rounded-md border border-[var(--accent)]/30 bg-[var(--accent-soft)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--text-1)]">
          <Camera size={13} strokeWidth={1.6} className="mt-0.5 shrink-0 text-[var(--accent)]" />
          <span>
            {photoPieces} piece{photoPieces === 1 ? '' : 's'} flagged for a real photo — text-to-
            image can't reproduce a specific face, so these generate from a photo you attach
            later, never a prompt alone.
          </span>
        </div>
      )}

      {/* Every piece, in build order. Its own scroll region so a 10-12 piece
          plan doesn't push the confirm button off a phone screen — most use
          of this card is on a phone. */}
      <div className="flex max-h-64 flex-col overflow-y-auto rounded-md border border-[var(--border)]">
        {pieces.map((p) => (
          <div
            key={p.id}
            className="flex flex-col gap-0.5 border-b border-[var(--border)] px-2.5 py-2 last:border-b-0"
          >
            <div className="flex items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text-0)]" title={p.title}>
                {p.title}
              </span>
              {p.needsPhoto && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 text-[9px] text-[var(--accent)]">
                  <Camera size={10} strokeWidth={1.8} />
                  photo
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-[var(--text-3)]">
              <span className="chip text-[9px]">{p.role}</span>
              <span>{zoneLabel(p.zone)}</span>
              <span className="numeric">
                {p.widthCm.toFixed(1)}×{p.heightCm.toFixed(1)}cm
              </span>
              <span className="numeric">sitting {p.sittingIndex + 1}</span>
            </div>
          </div>
        ))}
      </div>

      {flowNotes && (
        <p className="text-[11px] italic leading-relaxed text-[var(--text-3)]">{flowNotes}</p>
      )}

      <div className="mt-1 flex items-center gap-2">
        <button
          onClick={onCommit}
          disabled={busy}
          data-testid="assistant-plan-commit"
          className="btn btn-primary h-9 flex-1 justify-center gap-1.5 text-[12px]"
        >
          {busy ? (
            <Loader2 size={14} strokeWidth={1.6} className="animate-spin" />
          ) : (
            <Blocks size={14} strokeWidth={1.6} />
          )}
          {isRevision ? 'apply to my arm' : 'block out on my arm'}
        </button>
        <button onClick={onCancel} disabled={busy} className="btn h-9 justify-center px-3 text-[12px]">
          not yet
        </button>
      </div>
      <p className="text-[10px] leading-relaxed text-[var(--text-3)]">
        this places coloured placeholders so you can see the composition — nothing generates until
        you approve pieces individually.
      </p>
    </div>
  );
}
