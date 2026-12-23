import { create } from 'zustand';

// Global background-job registry for long-running paid generation runs.
// Generation state used to live in component useState on screens
// App.tsx unmounts per route, so the pieces↔studio bounce amnesia'd progress,
// re-armed generate buttons (double-spend), and left no cancel path.
//
// This store is deliberately IN-MEMORY (module-level, non-persisted): a job
// must survive ROUTE changes, not reloads — an in-flight fetch dies with the
// page anyway, so persisting a "running" job would just fabricate a zombie.
//
// ── API (small on purpose — a job list can be built on top) ────────
//   genJobs.start({ kind, label, total, meta?, controller? }) → jobId
//     Registers a running job. Any terminal (done/error/cancelled) jobs of the
//     same kind are pruned — one live story per kind. Pass the run's
//     AbortController to make the job cancellable from the RunChip.
//   genJobs.progress(id, { done?, label? })
//     Bump completed-unit count and/or the long-form status line (surfaces
//     like the Pieces banner render `label`; the RunChip renders "done/total").
//   genJobs.finish(id, { label? })
//     Mark done. If the user is ALREADY looking at the job's owning surface
//     (meta.route) the job auto-dismisses — the results landing in front of
//     them IS the signal; the "N ready →" chip exists for everywhere else.
//   genJobs.fail(id, error)   — mark error (chip + owning surface show it).
//   genJobs.cancel(id)        — sets cancelRequested, aborts the registered
//     controller, and marks the job cancelled. Runners poll
//     `isCancelRequested(id)` between units of work and keep partial results.
//   genJobs.dismiss(id)       — remove the job (chip tap/X).
//
// Component reads go through useGenJobsStore selectors, e.g.:
//   useGenJobsStore((s) => s.jobs.find((j) => j.kind === 'flash' && j.status === 'running'))

export type GenJobKind = 'flash' | 'sleeve' | 'refine' | 'capture';
export type GenJobStatus = 'running' | 'done' | 'error' | 'cancelled';

export type GenJobMeta = {
  /** Draft the run belongs to (sleeve runs are per-draft). */
  draftId?: string;
  /** Route that owns the job's results — the RunChip navigates here on tap. */
  route?: 'pieces' | 'studio' | 'capture';
};

export type GenJob = {
  id: string;
  kind: GenJobKind;
  /** Long-form status line for owning surfaces (banners). */
  label: string;
  /** Units of work completed (variants saved / pieces generated). */
  done: number;
  total: number;
  status: GenJobStatus;
  error?: string;
  /** True once cancel() ran — runners poll this between units of work. */
  cancelRequested: boolean;
  /** True when an AbortController was registered — drives the chip's stop button. */
  cancellable: boolean;
  meta: GenJobMeta;
  startedAt: number;
};

type StartInput = {
  kind: GenJobKind;
  label: string;
  total: number;
  meta?: GenJobMeta;
  controller?: AbortController;
};

type GenJobsState = {
  jobs: GenJob[];
  start: (input: StartInput) => string;
  progress: (id: string, patch: { done?: number; label?: string }) => void;
  finish: (id: string, patch?: { label?: string }) => void;
  fail: (id: string, error: string) => void;
  cancel: (id: string) => void;
  dismiss: (id: string) => void;
};

// AbortControllers are runtime handles, not state — kept out of the store so
// nothing ever tries to serialize/clone them.
const controllers = new Map<string, AbortController>();

let seq = 0;

/** Current route name, matching lib/router's parse (incl. legacy aliases) —
 *  duplicated minimally here so the store never imports React-hook modules. */
function currentRouteName(): string {
  const h = window.location.hash.replace(/^#\/?/, '').split('?')[0];
  if (h === 'flash' || h === 'library') return 'pieces';
  return h || 'studio';
}

export const useGenJobsStore = create<GenJobsState>((set) => ({
  jobs: [],

  start: ({ kind, label, total, meta, controller }) => {
    const id = `job_${Date.now().toString(36)}_${(++seq).toString(36)}`;
    if (controller) controllers.set(id, controller);
    set((s) => ({
      jobs: [
        // One live story per kind: starting a new run retires that kind's
        // finished/failed/cancelled chips and banners.
        ...s.jobs.filter((j) => !(j.kind === kind && j.status !== 'running')),
        {
          id,
          kind,
          label,
          done: 0,
          total: Math.max(1, total),
          status: 'running' as const,
          cancelRequested: false,
          cancellable: !!controller,
          meta: meta ?? {},
          startedAt: Date.now(),
        },
      ],
    }));
    return id;
  },

  progress: (id, patch) =>
    set((s) => ({
      jobs: s.jobs.map((j) =>
        j.id === id && j.status === 'running'
          ? {
              ...j,
              done: patch.done ?? j.done,
              label: patch.label ?? j.label,
            }
          : j,
      ),
    })),

  finish: (id, patch) => {
    controllers.delete(id);
    set((s) => {
      const job = s.jobs.find((j) => j.id === id);
      if (!job) return s;
      // A cancel that lands between the runner's last await and its finish()
      // must not resurrect the job as "done" — the user pressed stop.
      if (job.status !== 'running') return s;
      // Completing while the user is on the owning surface: the results are
      // already in front of them — a lingering "ready" chip would just nag.
      if (job.meta.route && job.meta.route === currentRouteName()) {
        return { jobs: s.jobs.filter((j) => j.id !== id) };
      }
      return {
        jobs: s.jobs.map((j) =>
          j.id === id
            ? { ...j, status: 'done' as const, label: patch?.label ?? j.label }
            : j,
        ),
      };
    });
  },

  fail: (id, error) => {
    controllers.delete(id);
    set((s) => ({
      jobs: s.jobs.map((j) =>
        // Same running-only guard as finish(): a cancelled job stays cancelled.
        j.id === id && j.status === 'running' ? { ...j, status: 'error' as const, error } : j,
      ),
    }));
  },

  cancel: (id) => {
    set((s) => ({
      jobs: s.jobs.map((j) =>
        j.id === id && j.status === 'running'
          ? { ...j, status: 'cancelled' as const, cancelRequested: true }
          : j,
      ),
    }));
    // Abort AFTER the state write so a runner woken by the rejection already
    // sees cancelRequested when it polls.
    controllers.get(id)?.abort();
    controllers.delete(id);
  },

  dismiss: (id) => {
    controllers.delete(id);
    set((s) => ({ jobs: s.jobs.filter((j) => j.id !== id) }));
  },
}));

/** Runner-side poll: was this job cancelled (or dismissed mid-run)? */
export function isCancelRequested(id: string): boolean {
  const job = useGenJobsStore.getState().jobs.find((j) => j.id === id);
  return !job || job.cancelRequested;
}

// Module-level convenience so non-component code (runners in lib/) can drive
// jobs without wiring the hook — same idiom as toastStore's `toast`.
export const genJobs = {
  start: (input: StartInput) => useGenJobsStore.getState().start(input),
  progress: (id: string, patch: { done?: number; label?: string }) =>
    useGenJobsStore.getState().progress(id, patch),
  finish: (id: string, patch?: { label?: string }) =>
    useGenJobsStore.getState().finish(id, patch),
  fail: (id: string, error: string) => useGenJobsStore.getState().fail(id, error),
  cancel: (id: string) => useGenJobsStore.getState().cancel(id),
  dismiss: (id: string) => useGenJobsStore.getState().dismiss(id),
};
