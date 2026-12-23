import { useEffect, useRef, useState } from 'react';
import { Check, RotateCcw, X } from 'lucide-react';
import {
  COIN_PRESETS,
  DEFAULT_COIN,
  distancePx,
  pxPerCmFromTwoPoints,
  type CoinPreset,
  type Point,
} from '../../lib/calibration';

type Props = {
  onConfirm: (pxPerCm: number, knownCm: number) => void;
  onCancel: () => void;
};

/**
 * Two-tap coin calibration. Tap once for the first edge, tap again for the
 * opposite edge. Both points become draggable handles so the user can nudge
 * them before confirming. The known diameter starts at a US quarter and can
 * be swapped via dropdown or typed in manually.
 */
export function CalibrationOverlay({ onConfirm, onCancel }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [p1, setP1] = useState<Point | null>(null);
  const [p2, setP2] = useState<Point | null>(null);
  const [coin, setCoin] = useState<CoinPreset>(DEFAULT_COIN);
  const [knownCm, setKnownCm] = useState<number>(DEFAULT_COIN.cm);
  const [drag, setDrag] = useState<null | 'p1' | 'p2'>(null);

  // Keep knownCm in sync when the user picks a different preset.
  useEffect(() => {
    setKnownCm(coin.cm);
  }, [coin]);

  function localPoint(e: { clientX: number; clientY: number }): Point {
    const el = containerRef.current;
    if (!el) return { x: e.clientX, y: e.clientY };
    const rect = el.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    const pt = localPoint(e);
    // Hit-test existing handles first so taps near them grab the handle.
    if (p1 && distancePx(pt, p1) < 22) {
      setDrag('p1');
      return;
    }
    if (p2 && distancePx(pt, p2) < 22) {
      setDrag('p2');
      return;
    }
    if (!p1) {
      setP1(pt);
    } else if (!p2) {
      setP2(pt);
    } else {
      // Both placed → start over from the new tap.
      setP1(pt);
      setP2(null);
    }
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!drag) return;
    const pt = localPoint(e);
    if (drag === 'p1') setP1(pt);
    else setP2(pt);
  }

  function handlePointerUp() {
    setDrag(null);
  }

  function reset() {
    setP1(null);
    setP2(null);
  }

  const pxPerCm =
    p1 && p2 ? pxPerCmFromTwoPoints(p1, p2, knownCm) : null;
  const distPx = p1 && p2 ? distancePx(p1, p2) : 0;

  return (
    <div
      ref={containerRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      className="absolute inset-0 z-30 touch-none select-none"
    >
      {/* dashed line + handles */}
      <svg className="pointer-events-none absolute inset-0 h-full w-full">
        {p1 && p2 && (
          <line
            x1={p1.x}
            y1={p1.y}
            x2={p2.x}
            y2={p2.y}
            stroke="#e7563a"
            strokeWidth={1.5}
            strokeDasharray="4 4"
          />
        )}
        {p1 && <Handle p={p1} />}
        {p2 && <Handle p={p2} />}
      </svg>

      {/* top instruction — small chip, doesn't obscure the image */}
      <div className="pointer-events-none absolute left-0 right-0 top-2 flex justify-center">
        <span className="chip chip-accent text-[10px]" style={{ backdropFilter: 'blur(6px)' }}>
          {!p1
            ? 'tap one edge of the coin'
            : !p2
            ? 'tap the opposite edge'
            : 'drag handles to refine · then confirm'}
        </span>
      </div>

      {/* Live measurement readout — top-right, small + translucent so it
          never blocks the coin region. */}
      <div className="pointer-events-none absolute right-2 top-2">
        <span
          className="chip numeric text-[10px]"
          style={{ backdropFilter: 'blur(6px)' }}
        >
          {distPx > 0
            ? `${distPx.toFixed(0)} px · ${pxPerCm ? pxPerCm.toFixed(1) : '–'} px/cm`
            : '— px/cm'}
        </span>
      </div>

      {/* Compact floating action bar — pinned bottom-right, only as wide as
          needed. Leaves the rest of the image (where the coin usually is)
          fully visible. Translucent + blur so the photo shows through. */}
      <div
        className="absolute bottom-2 right-2 z-40 flex max-w-[calc(100%-1rem)] flex-wrap items-center justify-end gap-1.5 rounded-md border border-[var(--border)] bg-[var(--bg-1)]/80 p-1.5"
        style={{ backdropFilter: 'blur(8px)' }}
        onPointerDown={(e) => e.stopPropagation()}
        onPointerMove={(e) => e.stopPropagation()}
        onPointerUp={(e) => e.stopPropagation()}
      >
        <select
          className="input h-7 text-[11px]"
          style={{ width: 'auto', padding: '2px 6px' }}
          value={coin.id}
          onChange={(e) => {
            const next = COIN_PRESETS.find((c) => c.id === e.target.value);
            if (next) setCoin(next);
          }}
          title="known reference diameter"
        >
          {COIN_PRESETS.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
        <input
          className="input numeric h-7 text-[11px]"
          style={{ width: 64, padding: '2px 6px' }}
          type="number"
          step="0.001"
          min="0.1"
          value={knownCm}
          onChange={(e) => setKnownCm(Number(e.target.value) || 0)}
          title="diameter in cm"
        />
        <button
          className="btn h-7 px-2"
          onClick={reset}
          aria-label="reset points"
          title="reset both points"
        >
          <RotateCcw size={12} strokeWidth={1.6} />
        </button>
        <button
          className="btn h-7 px-2"
          onClick={onCancel}
          aria-label="cancel calibration"
          title="cancel"
        >
          <X size={12} strokeWidth={1.6} />
        </button>
        <button
          className="btn btn-primary h-7 px-2.5"
          disabled={!pxPerCm}
          onClick={() => pxPerCm && onConfirm(pxPerCm, knownCm)}
        >
          <Check size={12} strokeWidth={1.8} />
          confirm
        </button>
      </div>
    </div>
  );
}

function Handle({ p }: { p: Point }) {
  return (
    <g>
      <circle
        cx={p.x}
        cy={p.y}
        r={14}
        fill="rgba(231,86,58,0.18)"
        stroke="#e7563a"
        strokeWidth={1.2}
      />
      <circle cx={p.x} cy={p.y} r={3} fill="#e7563a" />
    </g>
  );
}
