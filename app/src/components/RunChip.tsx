import { AlertCircle, ArrowUpRight, CheckCircle2, Loader2, X } from 'lucide-react';
import { navigate } from '../lib/router';
import { useIsMobile } from '../hooks/useViewport';
import { useGenJobsStore, genJobs, type GenJob } from '../stores/genJobsStore';

/**
 * The one persistent, cross-screen face of genJobsStore: a single compact
 * chip (deliberately NOT a panel — the full job sheet is a later wave) that
 * shows whichever background generation run matters most right now.
 *
 *  - running → "generating 3/6…" + a stop button for cancellable jobs
 *  - error   → "generation failed", tap opens the owning surface
 *  - done    → "N ready →", tap opens the owning surface and dismisses
 *
 * Placement: on mobile it renders IN-FLOW, as a slim bar sitting directly
 * above the bottom nav (AppShell mounts it just before MobileBottomNav), so
 * it can never fight the fixed-position toast stack for the same pixels —
 * toasts float above it. On desktop (no bottom nav) it floats bottom-right,
 * clear of the bottom-center toasts. All tap targets are ≥44px.
 * @category chrome
 */
export function RunChip() {
  const isMobile = useIsMobile();
  const jobs = useGenJobsStore((s) => s.jobs);
  const job = pickJob(jobs);
  if (!job) return null;

  const running = job.status === 'running';
  const text =
    job.status === 'running'
      ? `generating ${Math.min(job.done + 1, job.total)}/${job.total}…`
      : job.status === 'done'
        ? job.label
        : 'generation failed';

  const open = () => {
    navigate(job.meta.route ?? 'pieces');
    // A tapped "ready" chip has delivered its message; errors stay visible on
    // the owning surface, so their chip retires on tap too.
    if (!running) genJobs.dismiss(job.id);
  };

  const chip = (
    <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-[var(--border-strong)] bg-[var(--bg-2)] py-0.5 pl-1 pr-1 shadow-lg">
      <button
        type="button"
        data-testid="run-chip"
        onClick={open}
        className="flex h-11 items-center gap-2 rounded-full px-3 text-xs text-[var(--text-0)] transition-colors hover:bg-[var(--bg-3)]"
      >
        {running ? (
          <Loader2 size={14} strokeWidth={1.8} className="animate-spin text-[var(--accent)]" />
        ) : job.status === 'done' ? (
          <CheckCircle2 size={14} strokeWidth={1.8} className="text-[var(--success)]" />
        ) : (
          <AlertCircle size={14} strokeWidth={1.8} className="text-[var(--warning)]" />
        )}
        <span>{text}</span>
        {job.status === 'done' && (
          <ArrowUpRight size={13} strokeWidth={1.8} className="text-[var(--text-2)]" />
        )}
      </button>
      {running && job.cancellable ? (
        <button
          type="button"
          data-testid="run-chip-cancel"
          aria-label="stop generating"
          onClick={() => genJobs.cancel(job.id)}
          className="flex h-11 w-11 items-center justify-center rounded-full text-[var(--text-2)] transition-colors hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]"
        >
          <X size={15} strokeWidth={1.8} />
        </button>
      ) : !running ? (
        <button
          type="button"
          data-testid="run-chip-dismiss"
          aria-label="dismiss"
          onClick={() => genJobs.dismiss(job.id)}
          className="flex h-11 w-11 items-center justify-center rounded-full text-[var(--text-2)] transition-colors hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]"
        >
          <X size={15} strokeWidth={1.8} />
        </button>
      ) : null}
    </div>
  );

  if (isMobile) {
    // In-flow above the bottom nav: shares layout with the screen (a one-time
    // canvas resize on appear beats a fixed bar z-fighting toasts every frame).
    return <div className="relative z-30 flex shrink-0 justify-center px-4 py-1.5">{chip}</div>;
  }
  // Desktop: float bottom-right, under the toast layer (z-[100]) and clear of
  // its bottom-center column.
  return <div className="pointer-events-none fixed bottom-4 right-4 z-[95]">{chip}</div>;
}

/** One chip only: an active run beats a failure beats a completion; ties go
 *  to the most recently started. */
function pickJob(jobs: GenJob[]): GenJob | undefined {
  const byRecency = [...jobs].sort((a, b) => b.startedAt - a.startedAt);
  return (
    byRecency.find((j) => j.status === 'running') ??
    byRecency.find((j) => j.status === 'error') ??
    byRecency.find((j) => j.status === 'done')
  );
}
