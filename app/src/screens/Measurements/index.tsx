import { useMemo } from 'react';
import { Camera, ArrowLeft } from 'lucide-react';
import { useDraftsStore } from '../../stores/draftsStore';
import { useArmStore } from '../../stores/armStore';
import { navigate } from '../../lib/router';
import { toCm, fromCm, fmt } from '../../lib/units';
import { totalLengthCm } from '../../lib/unwrap';
import { ArmSilhouette } from './ArmSilhouette';
import { MeasureFromPhoto } from './MeasureFromPhoto';
import { useIsMobile } from '../../hooks/useViewport';

type CircKey = 'shoulder' | 'bicep' | 'elbow' | 'forearm' | 'wrist';

const CIRC_FIELDS: { key: CircKey; label: string; hint?: string }[] = [
  { key: 'shoulder', label: 'shoulder', hint: 'widest point' },
  { key: 'bicep', label: 'bicep' },
  { key: 'elbow', label: 'elbow' },
  { key: 'forearm', label: 'forearm' },
  { key: 'wrist', label: 'wrist' },
];

export function Measurements() {
  const arm = useArmStore((s) => s.arm);
  const setSideRaw = useArmStore((s) => s.setSide);
  const setUnitsRaw = useArmStore((s) => s.setUnits);
  const setCircumference = useArmStore((s) => s.setCircumference);
  const setLength = useArmStore((s) => s.setLength);
  const isMobile = useIsMobile();
  // Measurements are PER-DRAFT now — name which draft this arm belongs to.
  // (Undefined while a foreign/shared draft is active; the subtitle just
  // drops out rather than naming someone else's plan.)
  const draftName = useDraftsStore((s) =>
    s.activeDraftId ? s.drafts[s.activeDraftId]?.name : undefined,
  );

  const units = arm.units;
  const totalCm = useMemo(() => totalLengthCm(arm), [arm]);

  const warnings = useMemo(() => {
    const c = arm.circumference;
    const out: string[] = [];
    if (!(c.shoulder >= c.bicep)) out.push('shoulder should be ≥ bicep');
    if (!(c.bicep >= c.elbow)) out.push('bicep should be ≥ elbow');
    if (!(c.forearm >= c.wrist)) out.push('forearm should be ≥ wrist');
    return out;
  }, [arm.circumference]);

  // A view-role shared draft is read-only end to end. draftBinding already
  // drops these writes before they persist/push, but guarding here keeps the
  // FORM honest too — fields don't visually accept edits that then snap back
  // on the next remote poll.
  const viewOnly = useDraftsStore((s) => s.foreignActive?.role === 'view');
  const setSide = (v: Parameters<typeof setSideRaw>[0]) => {
    if (!viewOnly) setSideRaw(v);
  };
  const setUnits = (v: Parameters<typeof setUnitsRaw>[0]) => {
    if (!viewOnly) setUnitsRaw(v);
  };

  const updateCirc = (k: CircKey, raw: string) => {
    if (viewOnly) return;
    const n = parseFloat(raw);
    if (!isFinite(n) || n < 0) return;
    setCircumference(k, toCm(n, units));
  };

  const updateLen = (k: 'shoulderToElbow' | 'elbowToWrist', raw: string) => {
    if (viewOnly) return;
    const n = parseFloat(raw);
    if (!isFinite(n) || n < 0) return;
    setLength(k, toCm(n, units));
  };

  return (
    <div
      className={
        isMobile
          ? 'flex h-full flex-col overflow-y-auto'
          : 'grid h-full grid-cols-[58fr_42fr]'
      }
    >
      {/* Mobile: preview lives at the top as a compact landscape band */}
      {isMobile && (
        <aside className="relative h-[180px] shrink-0 border-b border-[var(--border)] bg-[var(--bg-0)]">
          <div
            className="absolute inset-0 pointer-events-none opacity-[0.35]"
            style={{
              backgroundImage:
                'radial-gradient(ellipse at 50% 0%, rgba(231,86,58,0.08), transparent 60%)',
            }}
          />
          <div className="relative flex h-full items-center justify-center px-3 py-2">
            {/* Rotate the silhouette 90° to fit the landscape band */}
            <div className="h-[150px] w-full max-w-[440px] rotate-90 origin-center scale-[0.55] sm:scale-[0.7]">
              <ArmSilhouette arm={arm} />
            </div>
          </div>
          <div className="absolute right-3 top-2 flex items-center gap-2 text-[10px] text-[var(--text-2)]">
            <span className="numeric">
              {fmt(fromCm(arm.circumference.shoulder, units))} → {fmt(fromCm(arm.circumference.wrist, units))} {units}
            </span>
          </div>
        </aside>
      )}

      {/* form */}
      <section
        className={
          'flex flex-col overflow-y-auto bg-[var(--bg-1)] ' +
          (isMobile ? 'px-4 py-5' : 'px-10 py-10')
        }
      >
        <div className={isMobile ? 'mx-auto w-full' : 'mx-auto w-full max-w-[640px]'}>
          <div className="mb-1.5 text-xs uppercase tracking-wideish text-[var(--text-2)]">
            your arm
          </div>
          <h1 className="text-2xl font-medium tracking-tighter2 text-[var(--text-0)]">
            arm measurements.
          </h1>
          {/* Additive subtitle (heading text is an e2e anchor — unchanged). */}
          {draftName && (
            <p className="mt-1 text-sm text-[var(--text-1)]">for {draftName}</p>
          )}
          <p className="mt-1 text-sm text-[var(--text-2)]">
            measure once — the canvas unwraps to scale
          </p>

          <div className="mt-6 flex flex-wrap items-center gap-3">
            <div className="pill-group" role="radiogroup" aria-label="arm side">
              {(['left', 'right'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={arm.side === s}
                  onClick={() => setSide(s)}
                >
                  {s} arm
                </button>
              ))}
            </div>
            <div className="ml-auto pill-group" role="radiogroup" aria-label="units">
              {(['cm', 'in'] as const).map((u) => (
                <button
                  key={u}
                  type="button"
                  aria-pressed={units === u}
                  onClick={() => setUnits(u)}
                >
                  {u}
                </button>
              ))}
            </div>
          </div>

          <section className="mt-8">
            <div className="mb-3 flex items-baseline justify-between">
              <h2 className="eyebrow">circumference</h2>
              <span className="text-xs text-[var(--text-3)]">tape around · level</span>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-5">
              {CIRC_FIELDS.map((f) => (
                <Field
                  key={f.key}
                  label={f.label}
                  hint={f.hint}
                  value={fromCm(arm.circumference[f.key], units)}
                  units={units}
                  onChange={(v) => updateCirc(f.key, v)}
                  readOnly={viewOnly}
                />
              ))}
            </div>
          </section>

          <section className="mt-8">
            <h2 className="eyebrow mb-3">length</h2>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Field
                label="shoulder → elbow"
                value={fromCm(arm.length.shoulderToElbow, units)}
                units={units}
                onChange={(v) => updateLen('shoulderToElbow', v)}
                readOnly={viewOnly}
              />
              <Field
                label="elbow → wrist"
                value={fromCm(arm.length.elbowToWrist, units)}
                units={units}
                onChange={(v) => updateLen('elbowToWrist', v)}
                readOnly={viewOnly}
              />
              <Field
                label="total"
                value={fromCm(totalCm, units)}
                units={units}
                readOnly
              />
            </div>
          </section>

          {warnings.length > 0 && (
            <div className="mt-6 rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-3 py-2">
              <div className="mb-1 text-xs uppercase tracking-wideish text-[var(--warning)]">
                heads up
              </div>
              <ul className="space-y-0.5 text-xs text-[var(--text-1)]">
                {warnings.map((w) => (
                  <li key={w}>· {w}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Photo-based calibration: tap two points on a calibrated capture to
              write real cm into the arm. Additive — manual entry above still
              works unchanged. */}
          <MeasureFromPhoto />

          <div className="mt-8 flex flex-wrap items-center gap-3 border-t border-[var(--border)] pt-5">
            <button
              type="button"
              className="btn"
              onClick={() => navigate('capture')}
            >
              <Camera size={14} strokeWidth={1.5} />
              import from photo
            </button>
            <span className="hidden text-xs text-[var(--text-3)] sm:inline">
              or use a tape · I'll calibrate
            </span>
            <button
              type="button"
              className="btn btn-primary ml-auto"
              onClick={() => navigate('studio')}
            >
              <ArrowLeft size={14} strokeWidth={1.75} />
              back to studio
            </button>
          </div>
          {/* bottom safe-area spacer on mobile so the CTA doesn't sit under the tab bar */}
          {isMobile && <div className="h-6" />}
        </div>
      </section>

      {/* Desktop preview pane */}
      {!isMobile && (
        <aside className="relative flex flex-col border-l border-[var(--border)] bg-[var(--bg-0)] overflow-hidden">
          <div
            className="absolute inset-0 pointer-events-none opacity-[0.35]"
            style={{
              backgroundImage:
                'radial-gradient(ellipse at 50% 0%, rgba(231,86,58,0.08), transparent 60%)',
            }}
          />
          <div className="relative flex h-full items-center justify-center p-6">
            <div className="h-full max-h-[660px] w-full max-w-[420px]">
              <ArmSilhouette arm={arm} />
            </div>
          </div>
          <div className="hairline absolute left-0 right-0 top-0 h-9 px-4 flex items-center justify-between text-xs text-[var(--text-2)]">
            <span>3D-ready · scale {fmt(fromCm(totalCm, units), 1)} {units}</span>
            <span className="numeric">
              {fmt(fromCm(arm.circumference.shoulder, units))} → {fmt(fromCm(arm.circumference.wrist, units))} {units}
            </span>
          </div>
        </aside>
      )}
    </div>
  );
}

function Field({
  label,
  hint,
  value,
  units,
  onChange,
  readOnly,
}: {
  label: string;
  hint?: string;
  value: number;
  units: 'cm' | 'in';
  onChange?: (v: string) => void;
  readOnly?: boolean;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="eyebrow flex items-baseline justify-between">
        <span>{label}</span>
        {hint && (
          <span className="text-[10px] normal-case tracking-normal text-[var(--text-3)]">
            {hint}
          </span>
        )}
      </span>
      <div className="relative">
        <input
          className="input pr-10"
          type="number"
          step="0.1"
          min={0}
          value={Number.isFinite(value) ? Number(value.toFixed(2)) : ''}
          onChange={(e) => onChange?.(e.target.value)}
          readOnly={readOnly}
          inputMode="decimal"
        />
        <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[11px] text-[var(--text-3)] numeric">
          {units}
        </span>
      </div>
    </label>
  );
}
