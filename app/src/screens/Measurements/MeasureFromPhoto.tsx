import { useEffect, useMemo, useState } from 'react';
import { Camera, Ruler } from 'lucide-react';
import { useCaptureStore } from '../../stores/captureStore';
import { useArmStore } from '../../stores/armStore';
import { getBlob } from '../../lib/blobs';
import { navigate } from '../../lib/router';
import { fmt } from '../../lib/units';
import { TapToMeasure } from '../../components/TapToMeasure';
import {
  MEASURE_TARGETS,
  pixelsToCm,
  widthToCircumference,
  type MeasureTarget,
} from '../../lib/measureFromPhoto';

// "Measure from a calibrated photo" panel. This closes the loop between the
// Capture screen's px-per-cm calibration and the arm measurements that drive cm
// sizing everywhere else: previously the calibration scale was computed and
// stored on captureStore but NEVER flowed into armStore, so every cm figure was
// uncalibrated decoration.
//
// Flow:
//   1. Find a usable calibrated photo: the most recent measure-mode capture
//      that carries its own px/cm (so the scale matches that exact photo's
//      plane). The top-level captureStore.pxPerCm is a fallback scale.
//   2. If none, show a CTA pointing the user at Capture → measure mode.
//   3. If calibrated, the user picks a target, taps two points on the photo,
//      and we convert pixels → cm and write into armStore. Length targets are
//      an exact straight-line conversion; circumference targets convert the
//      tapped WIDTH into an *estimated* girth (π · width) and are labelled so.

function targetValue(t: MeasureTarget): string {
  return `${t.kind}:${String(t.key)}`;
}

export function MeasureFromPhoto() {
  // Subscribe to the flat captureStore fields (its real shape — pxPerCm lives
  // at the top level; captures carry blobKey + mode + their own pxPerCm).
  const fallbackPxPerCm = useCaptureStore((s) => s.pxPerCm);
  const capturedBlobs = useCaptureStore((s) => s.capturedBlobs);
  const setCircumference = useArmStore((s) => s.setCircumference);
  const setLength = useArmStore((s) => s.setLength);

  // Most recent measure-mode photo that carries its own px/cm. This is the
  // photo we render as the tap surface, and its baked scale is preferred.
  const photo = useMemo(() => {
    return capturedBlobs
      .filter((b) => b.mode === 'measure' && typeof b.pxPerCm === 'number' && b.pxPerCm > 0)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
  }, [capturedBlobs]);

  // Effective scale: prefer the photo's own scale, else the global fallback.
  const pxPerCm = photo?.pxPerCm ?? fallbackPxPerCm ?? 0;
  const hasCalibration = Boolean(photo) && pxPerCm > 0;

  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [target, setTarget] = useState<MeasureTarget>(MEASURE_TARGETS[0]);
  const [lastWrite, setLastWrite] = useState<{ target: MeasureTarget; cm: number } | null>(null);

  // Load the captured blob (by its blobKey, from the server-backed blob store)
  // and expose it as an object URL for the tap surface.
  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    if (!photo) {
      setPhotoUrl(null);
      return;
    }
    void getBlob(photo.blobKey)
      .then((blob) => {
        if (cancelled || !blob) return;
        url = URL.createObjectURL(blob);
        setPhotoUrl(url);
      })
      .catch(() => {
        /* blob fetch failed (offline / GC'd) → leave surface empty */
      });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [photo]);

  const handleMeasured = (pixelDist: number) => {
    const spanCm = pixelsToCm(pixelDist, pxPerCm);
    if (target.kind === 'length') {
      // Straight-line distance IS the segment length (exact, in-plane).
      setLength(target.key, spanCm);
      setLastWrite({ target, cm: spanCm });
    } else {
      // Tapped span is the limb WIDTH; estimate circumference from it.
      const circ = widthToCircumference(spanCm);
      setCircumference(target.key, circ);
      setLastWrite({ target, cm: circ });
    }
  };

  if (!hasCalibration) {
    return (
      <section className="mt-8" data-testid="measure-from-photo">
        <h2 className="eyebrow mb-3">measure from photo</h2>
        <div
          className="rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-4 py-4"
          data-testid="mfp-uncalibrated"
        >
          <p className="text-sm text-[var(--text-1)]">no calibrated photo yet.</p>
          <p className="mt-1 text-xs leading-relaxed text-[var(--text-2)]">
            open <strong>capture → measure mode</strong>, take a photo with a coin or credit card in
            frame, and tap its edges to set the scale first. then come back here to read real
            dimensions off the photo.
          </p>
          <button
            type="button"
            className="btn mt-3"
            data-testid="mfp-goto-capture"
            onClick={() => navigate('capture')}
          >
            <Camera size={14} strokeWidth={1.5} />
            calibrate with a card
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="mt-8" data-testid="measure-from-photo">
      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="eyebrow">measure from photo</h2>
        <span className="numeric text-xs text-[var(--text-3)]" data-testid="mfp-scale">
          {fmt(pxPerCm)} px/cm
        </span>
      </div>

      <p className="mb-3 text-xs leading-relaxed text-[var(--text-2)]" data-testid="mfp-hint">
        pick a target, then tap the two points on the photo. lengths are measured straight-line;
        circumferences are <strong>estimated from width</strong> (assumes a roughly circular limb —
        use a tape for an exact girth).
      </p>

      <label className="mb-3 flex max-w-[280px] flex-col gap-1.5">
        <span className="eyebrow">target</span>
        <select
          className="input"
          data-testid="mfp-target-select"
          value={targetValue(target)}
          onChange={(e) => {
            const next = MEASURE_TARGETS.find((t) => targetValue(t) === e.target.value);
            if (next) {
              setTarget(next);
              setLastWrite(null);
            }
          }}
        >
          {MEASURE_TARGETS.map((t) => (
            <option key={targetValue(t)} value={targetValue(t)}>
              {t.label}
              {t.kind === 'circumference' ? ' (estimated)' : ''}
            </option>
          ))}
        </select>
      </label>

      {photoUrl && <TapToMeasure imageUrl={photoUrl} onMeasured={handleMeasured} testId="mfp-tap" />}

      {lastWrite && (
        <p
          className="mt-3 flex items-center gap-1.5 text-xs text-[var(--success)]"
          data-testid="mfp-result"
        >
          <Ruler size={13} strokeWidth={1.6} />
          {lastWrite.target.kind === 'circumference' ? (
            <span>
              set <strong>{lastWrite.target.label.replace(/ width$/, '')}</strong> circumference to{' '}
              <span className="numeric">{fmt(lastWrite.cm)} cm</span> <em>(estimated from width)</em>
            </span>
          ) : (
            <span>
              set <strong>{lastWrite.target.label}</strong> to{' '}
              <span className="numeric">{fmt(lastWrite.cm)} cm</span>
            </span>
          )}
        </p>
      )}
    </section>
  );
}
