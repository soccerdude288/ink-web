import { useMemo } from 'react';
import type { Arm } from '../../lib/types';
import { landmarks, totalLengthCm } from '../../lib/unwrap';
import { fmt, fromCm } from '../../lib/units';

type Props = { arm: Arm };

const PAD_TOP = 32;
const PAD_BOTTOM = 40;
const SVG_W = 360;
const SVG_H = 560;
const cx = SVG_W / 2;

// Render circumference as a visual diameter (circ / π) so it reads like an arm cross-section.
const halfWidthPx = (circ: number, cmToPx: number) => (circ / Math.PI / 2) * cmToPx * 1.6;

/**
 * Live, schematic side-view of the user's arm. Width-at-y derives from the
 * landmark circumferences (rendered as half-width on each side of the centerline).
 */
export function ArmSilhouette({ arm }: Props) {
  const rows = landmarks(arm);
  const heightCm = totalLengthCm(arm);
  const maxCirc = Math.max(...rows.map((r) => r.widthCm));
  // Render labels in whatever unit the user picked (the form already converts);
  // the preview previously always showed cm, contradicting an 'in' setting.
  const units = arm.units;

  const cmToPx = useMemo(() => (SVG_H - PAD_TOP - PAD_BOTTOM) / Math.max(heightCm, 1), [heightCm]);

  const leftPath = useMemo(() => {
    const points = rows.map((r) => ({
      x: cx - halfWidthPx(r.widthCm, cmToPx),
      y: PAD_TOP + r.yCm * cmToPx,
    }));
    return smoothPath(points);
  }, [rows, cmToPx]);

  const rightPath = useMemo(() => {
    const points = rows.map((r) => ({
      x: cx + halfWidthPx(r.widthCm, cmToPx),
      y: PAD_TOP + r.yCm * cmToPx,
    }));
    return smoothPath(points);
  }, [rows, cmToPx]);

  const closedFill = useMemo(() => {
    const left = rows.map((r) => ({
      x: cx - halfWidthPx(r.widthCm, cmToPx),
      y: PAD_TOP + r.yCm * cmToPx,
    }));
    const right = [...rows]
      .reverse()
      .map((r) => ({
        x: cx + halfWidthPx(r.widthCm, cmToPx),
        y: PAD_TOP + r.yCm * cmToPx,
      }));
    return smoothPath([...left, ...right], true);
  }, [rows, cmToPx]);

  return (
    <svg viewBox={`0 0 ${SVG_W} ${SVG_H}`} className="block w-full h-full">
      <defs>
        <linearGradient id="armGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#262a2f" stopOpacity="0.95" />
          <stop offset="100%" stopColor="#1d2024" stopOpacity="0.9" />
        </linearGradient>
        <linearGradient id="armEdge" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#3a3f47" />
          <stop offset="100%" stopColor="#2a2e34" />
        </linearGradient>
        <pattern id="armDots" width="6" height="6" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r="0.6" fill="rgba(231,86,58,0.06)" />
        </pattern>
      </defs>

      {/* arm fill */}
      <path d={closedFill} fill="url(#armGrad)" />
      <path d={closedFill} fill="url(#armDots)" />

      {/* edges */}
      <path d={leftPath} stroke="url(#armEdge)" strokeWidth="1.25" fill="none" />
      <path d={rightPath} stroke="url(#armEdge)" strokeWidth="1.25" fill="none" />

      {/* center seam (inner arm) */}
      <line
        x1={cx}
        y1={PAD_TOP}
        x2={cx}
        y2={PAD_TOP + heightCm * cmToPx}
        stroke="rgba(231,86,58,0.35)"
        strokeWidth="0.75"
        strokeDasharray="3 4"
      />

      {/* landmark tick rows */}
      {rows.map((r) => {
        const y = PAD_TOP + r.yCm * cmToPx;
        const x1 = cx - halfWidthPx(r.widthCm, cmToPx) - 18;
        const x2 = cx + halfWidthPx(r.widthCm, cmToPx) + 18;
        return (
          <g key={r.key}>
            <line x1={x1} y1={y} x2={x2} y2={y} stroke="rgba(231,86,58,0.35)" strokeDasharray="2 4" />
            <text
              x={SVG_W - 8}
              y={y - 6}
              fill="var(--text-1)"
              fontSize="10"
              fontFamily="JetBrains Mono, monospace"
              textAnchor="end"
            >
              {r.key} · {fmt(fromCm(r.widthCm, units))} {units}
            </text>
          </g>
        );
      })}

      {/* preview label */}
      <text x="14" y="20" fill="var(--text-2)" fontSize="10" letterSpacing="1.5">
        LIVE PREVIEW
      </text>

      {/* circumference legend */}
      <g transform={`translate(14 ${SVG_H - 22})`}>
        <text fill="var(--text-2)" fontSize="9.5" letterSpacing="1.4">
          MAX CIRC
        </text>
        <text
          x={0}
          y={14}
          fill="var(--text-0)"
          fontSize="13"
          fontFamily="JetBrains Mono, monospace"
        >
          {fmt(fromCm(maxCirc, units))} {units}
        </text>
      </g>
      <g transform={`translate(${SVG_W - 14} ${SVG_H - 22})`} textAnchor="end">
        <text fill="var(--text-2)" fontSize="9.5" letterSpacing="1.4">
          LENGTH
        </text>
        <text
          x={0}
          y={14}
          fill="var(--text-0)"
          fontSize="13"
          fontFamily="JetBrains Mono, monospace"
        >
          {fmt(fromCm(heightCm, units))} {units}
        </text>
      </g>
    </svg>
  );
}

/** Catmull-Rom-ish smoothed path through points. */
function smoothPath(pts: { x: number; y: number }[], close = false) {
  if (pts.length === 0) return '';
  let d = `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i === 0 ? 0 : i - 1];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2 < pts.length ? i + 2 : i + 1];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  if (close) d += ' Z';
  return d;
}
