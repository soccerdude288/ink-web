import { useEffect, useState } from 'react';
import { useDesignStore } from '../../stores/designStore';
import { useSessionsStore } from '../../stores/sessionsStore';
import { useDraftsStore } from '../../stores/draftsStore';
import { confirm } from '../../stores/confirmStore';
import { Plus, X } from 'lucide-react';
import { useIsMobile } from '../../hooks/useViewport';
import { navigate } from '../../lib/router';
import { ArmMap } from './ArmMap';
import { layerDisplayName } from '../../lib/layerName';
import { useLibraryStore } from '../../stores/libraryStore';

export function Sessions() {
  const layers = useDesignStore((s) => s.layers);
  const isMobile = useIsMobile();
  const sessions = useSessionsStore((s) => s.sessions);
  const rate = useSessionsStore((s) => s.rate);
  const setRate = useSessionsStore((s) => s.setRate);
  const addSession = useSessionsStore((s) => s.addSession);
  const removeSession = useSessionsStore((s) => s.removeSession);
  const updateSession = useSessionsStore((s) => s.updateSession);
  const assignLayer = useSessionsStore((s) => s.assignLayer);
  const unassignLayer = useSessionsStore((s) => s.unassignLayer);
  // Sessions plan the ACTIVE draft — a view-role shared draft makes the whole
  // screen a readout: no add/remove/assign, all inputs read-only.
  const readOnly = useDraftsStore((s) => s.foreignActive?.role === 'view');

  const [activeId, setActiveId] = useState<string | null>(sessions[0]?.id ?? null);
  const [addMenuFor, setAddMenuFor] = useState<string | null>(null);

  // The assign-piece dropdown had no way to dismiss without picking something —
  // it ignored outside clicks and Escape. Close it on either. The trigger button
  // and the menu itself stopPropagation on mousedown so they don't self-close.
  useEffect(() => {
    if (!addMenuFor) return;
    const onDown = () => setAddMenuFor(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAddMenuFor(null);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [addMenuFor]);

  const totalHours = sessions.reduce((s, x) => s + x.hours, 0);
  const totalCost = Math.round(totalHours * rate);

  // Layers not yet assigned to any session — the candidates the per-session
  // "add" menu offers (a layer is only ever planned in one sitting).
  const assigned = new Set(sessions.flatMap((s) => s.layerIds));
  const unassigned = layers.filter((l) => !assigned.has(l.id));

  const handleRemoveSession = async (id: string, phase: string) => {
    // Only reassure about pieces "staying in your design" if the session
    // actually has any — otherwise the confirm references pieces that don't
    // exist. Resolve ids against the live layer list: assigned ids can dangle
    // (the sample-layer strip removed layers that were assignable).
    const hasPieces = (sessions.find((s) => s.id === id)?.layerIds ?? []).some((lid) =>
      layers.some((l) => l.id === lid),
    );
    const ok = await confirm({
      title: 'Remove this session?',
      message: hasPieces
        ? `"${phase}" will be deleted from your plan. The pieces in it stay in your design.`
        : `"${phase}" will be deleted from your plan.`,
      confirmLabel: 'remove',
    });
    if (ok) removeSession(id);
  };

  return (
    <div
      className={
        'h-full bg-[var(--bg-1)] ' +
        (isMobile ? 'flex flex-col overflow-y-auto' : 'grid grid-cols-[260px_1fr] overflow-hidden')
      }
    >
      {/* arm map + summary */}
      <aside
        className={
          'flex shrink-0 ' +
          (isMobile
            ? 'border-b border-[var(--border)] flex-row gap-3 p-3'
            : 'flex-col border-r border-[var(--border)] p-4 overflow-y-auto')
        }
      >
        <div className={isMobile ? 'h-[180px] w-[140px] shrink-0' : 'w-full'}>
          <div className="eyebrow mb-2">arm map</div>
          <div className={isMobile ? 'h-[150px]' : 'h-[300px]'}>
            <ArmMap sessions={sessions} activeId={activeId} onPick={setActiveId} />
          </div>
        </div>

        {/* Hours and money are seeded defaults (4 phases, 17h, $180/h) that
            exist before the user has planned anything — so on an empty arm this
            block quoted a four-figure total for a design that doesn't exist.
            Nothing here is meaningful until there's a piece to cost. */}
        {layers.length === 0 ? (
          <div className={isMobile ? 'flex-1 self-start' : 'mt-4'}>
            <p className="text-xs text-[var(--text-2)]">
              place a piece on your arm and this fills in with hours and a rough cost.
            </p>
          </div>
        ) : (
        <div className={isMobile ? 'grid flex-1 grid-cols-2 gap-2 self-start' : 'mt-4 space-y-2'}>
          <KV label="total est." value={`${totalHours.toFixed(1)} h`} />
          <KV label="rate" value={`$${rate}/h`}>
            <input
              type="number"
              min={0}
              value={rate}
              readOnly={readOnly}
              onChange={(e) => {
                if (readOnly) return;
                setRate(Math.max(0, parseFloat(e.target.value) || 0));
              }}
              className="input ml-2 h-7 w-16 text-xs"
              aria-label="rate per hour"
            />
          </KV>
          {/* "estimate" read as a quote; it's arithmetic on a rate you typed. */}
          <KV label="rough cost" value={`$${totalCost.toLocaleString()}`} />
          <KV label="heal between" value="2–3 wk" />
        </div>
        )}
      </aside>

      {/* sessions list */}
      <section className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 sm:p-5">
        <div className="flex items-baseline justify-between">
          <h1 className="text-xl font-medium tracking-tighter2">session plan</h1>
          <span className="numeric flex items-center gap-2 text-xs text-[var(--text-2)]">
            {readOnly && <span className="chip">view only</span>}
            {sessions.length} sittings · {totalHours.toFixed(1)} h
          </span>
        </div>

        {/* Nothing on the arm yet — planning sittings is meaningless until
            pieces exist. Shown INSTEAD of "no sessions yet" when both are
            empty, and inline above the phases when sessions already exist
            (e.g. the sample-layer strip emptied a previously-planned arm). */}
        {layers.length === 0 && (
          <div
            data-testid="sessions-empty-state"
            className="flex flex-col items-center gap-3 rounded-md border border-dashed border-[var(--border)] p-5 text-center"
          >
            <p className="text-xs text-[var(--text-3)]">
              nothing to plan yet — place pieces on your arm first
            </p>
            <button className="btn" onClick={() => navigate('studio')}>
              go to studio
            </button>
          </div>
        )}

        {sessions.length === 0 && layers.length > 0 && (
          <p className="rounded-md border border-dashed border-[var(--border)] p-4 text-center text-xs text-[var(--text-3)]">
            no sessions yet — add one below to start planning your sittings.
          </p>
        )}

        {sessions.map((s, i) => {
          // Defensive join: an assigned id may no longer resolve to a layer
          // (deleted piece, or a legacy sample layer that got stripped) —
          // render only the ones that still exist.
          const cards = s.layerIds
            .map((id) => layers.find((l) => l.id === id))
            .filter(Boolean) as typeof layers;
          const active = activeId === s.id;
          const menuOpen = addMenuFor === s.id;
          return (
            <article
              key={s.id}
              onClick={() => setActiveId(s.id)}
              className={
                'relative rounded-md border bg-[var(--bg-2)] p-4 transition-colors ' +
                (active
                  ? 'border-[var(--border-strong)]'
                  : 'border-[var(--border)] hover:border-[var(--border-strong)]')
              }
              style={{ borderLeft: `3px solid ${s.color}` }}
            >
              <header className="mb-3 flex items-baseline justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <span className="eyebrow">session {i + 1}</span>
                  <input
                    value={s.phase}
                    readOnly={readOnly}
                    onChange={(e) => {
                      if (readOnly) return;
                      updateSession(s.id, { phase: e.target.value });
                    }}
                    onClick={(e) => e.stopPropagation()}
                    aria-label={`session ${i + 1} phase`}
                    className="block w-full truncate bg-transparent text-sm text-[var(--text-0)] outline-none focus:text-[var(--accent)]"
                  />
                </div>
                <div className="flex shrink-0 items-center gap-2 text-xs text-[var(--text-2)]">
                  <input
                    type="number"
                    min={0}
                    max={24}
                    step={0.5}
                    value={s.hours}
                    readOnly={readOnly}
                    onChange={(e) => {
                      if (readOnly) return;
                      // Clamp to a believable single-sitting range (0–24h). The
                      // field previously accepted any number, so a stray "99"
                      // silently blew up the total + cost estimate.
                      updateSession(s.id, {
                        hours: Math.min(24, Math.max(0, parseFloat(e.target.value) || 0)),
                      });
                    }}
                    onClick={(e) => e.stopPropagation()}
                    className="input h-7 w-16 text-xs"
                    aria-label={`session ${i + 1} hours`}
                  />
                  <span>h</span>
                  {!readOnly && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleRemoveSession(s.id, s.phase);
                      }}
                      className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-3)] hover:text-[var(--accent)]"
                      aria-label={`remove session ${i + 1}`}
                      title="remove session"
                    >
                      <X size={13} strokeWidth={1.6} />
                    </button>
                  )}
                </div>
              </header>
              <div className="flex flex-wrap gap-1.5">
                {cards.map((c) =>
                  readOnly ? (
                    <span key={c.id} className="chip">
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ background: c.swatch }}
                      />
                      {c.name}
                    </span>
                  ) : (
                    <button
                      key={c.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        unassignLayer(s.id, c.id);
                      }}
                      className="chip group"
                      title="remove from this session"
                    >
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ background: c.swatch }}
                      />
                      {c.name}
                      <X size={10} strokeWidth={2} className="opacity-50 group-hover:opacity-100" />
                    </button>
                  ),
                )}
                {!readOnly && (
                  <button
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      setAddMenuFor(menuOpen ? null : s.id);
                    }}
                    className="chip border-dashed text-[var(--text-2)]"
                    disabled={unassigned.length === 0}
                    title={
                      layers.length === 0
                        ? 'no pieces in your design yet — generate or place one first'
                        : unassigned.length === 0
                          ? 'every piece is already assigned'
                          : 'assign a piece to this session'
                    }
                  >
                    <Plus size={11} strokeWidth={1.5} />
                    add
                  </button>
                )}
              </div>

              {!readOnly && menuOpen && unassigned.length > 0 && (
                <div
                  className="absolute left-4 top-full z-20 mt-1 max-h-48 w-56 overflow-y-auto rounded-md border border-[var(--border)] bg-[var(--bg-2)] py-1 shadow-lg"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => e.stopPropagation()}
                >
                  {unassigned.map((l) => (
                    <button
                      key={l.id}
                      onClick={() => {
                        assignLayer(s.id, l.id);
                        setAddMenuFor(null);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-[var(--text-1)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]"
                    >
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ background: l.swatch }}
                      />
                      <span className="truncate">{layerDisplayName(l, useLibraryStore.getState().tiles)}</span>
                    </button>
                  ))}
                </div>
              )}
            </article>
          );
        })}

        {!readOnly && (
          <button
            onClick={() => addSession()}
            className="btn justify-center border-dashed border-[var(--border-strong)]"
          >
            <Plus size={14} strokeWidth={1.5} />
            new session
          </button>
        )}
        <div className="h-4 shrink-0" />
      </section>
    </div>
  );
}

function KV({
  label,
  value,
  children,
}: {
  label: string;
  value: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-3 py-2">
      <span className="text-[10px] uppercase tracking-wideish text-[var(--text-3)]">{label}</span>
      <span className="numeric flex items-center text-xs text-[var(--text-0)]">
        {value}
        {children}
      </span>
    </div>
  );
}
