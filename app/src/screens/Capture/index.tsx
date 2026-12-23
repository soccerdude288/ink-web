import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Home,
  Image as ImageIcon,
  Link2,
  Ruler,
  Smartphone,
  Upload,
} from 'lucide-react';
import { useIsMobile } from '../../hooks/useViewport';
import { useCameraStream } from '../../hooks/useCameraStream';
import { useCaptureStore, type CapturedItem } from '../../stores/captureStore';
import { putBlob, getBlob } from '../../lib/blobs';
import { normalizeImage, UPLOAD_MAX_EDGE } from '../../lib/normalizeImage';
import { navigate } from '../../lib/router';
import { confirm } from '../../stores/confirmStore';
import { toast } from '../../stores/toastStore';
import { PermissionGate } from './PermissionGate';
import { CalibrationOverlay } from './CalibrationOverlay';
import {
  CaptureActionButtons,
  CaptureActionSheet,
  CaptureReview,
} from './CaptureReview';

type Mode = 'existing' | 'measure' | 'reference';

const MODES: { id: Mode; label: string }[] = [
  { id: 'existing', label: 'existing tats' },
  { id: 'measure', label: 'measure' },
  { id: 'reference', label: 'reference' },
];

// Photos go through putBlob → PUT /api/blob/:id (server is the source of truth,
// scoped per-account, cache-control: private). The old "nothing uploaded" line
// was a false privacy claim; tell the truth and make it reassuring instead.
const PRIVACY_LINE = '🔒 private to your account · synced to your devices';

export function Capture() {
  const isMobile = useIsMobile();
  if (isMobile) return <MobileCapture />;
  return <DesktopHandoff />;
}

/* ─────────────────────────────────────────────────────────── mobile ─── */

function MobileCapture() {
  const [mode, setMode] = useState<Mode>('measure');
  const [showCalibration, setShowCalibration] = useState(false);
  const [reviewBlob, setReviewBlob] = useState<Blob | null>(null);

  const camera = useCameraStream();
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const pxPerCm = useCaptureStore((s) => s.pxPerCm);
  const setCalibration = useCaptureStore((s) => s.setCalibration);
  const addCapture = useCaptureStore((s) => s.addCapture);
  // Show the user feedback that their captures exist and where they live.
  const captures = useCaptureStore((s) => s.capturedBlobs);
  const [showCaptureList, setShowCaptureList] = useState(false);
  // Post-save / thumb-tap action sheet: convert to a piece, measure, or keep.
  const [actionSheet, setActionSheet] = useState<{
    item: CapturedItem;
    context: 'post-save' | 'list';
  } | null>(null);

  // Hook the active stream up to the <video> element whenever it changes.
  useEffect(() => {
    const video = videoRef.current;
    if (video && camera.stream) {
      video.srcObject = camera.stream;
    }
    return () => {
      if (video) video.srcObject = null;
    };
  }, [camera.stream]);

  const handleEnable = useCallback(() => {
    void camera.start();
  }, [camera]);

  const handleFallbackUpload = useCallback((files: FileList | null) => {
    const f = files?.[0];
    if (!f) return;
    setReviewBlob(f);
  }, []);

  const handleShutter = useCallback(async () => {
    const video = videoRef.current;
    if (!video || camera.status !== 'granted') return;
    const w = video.videoWidth || 1280;
    const h = video.videoHeight || 720;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, w, h);
    const blob: Blob | null = await new Promise((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.9),
    );
    if (blob) setReviewBlob(blob);
  }, [camera.status]);

  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleSave = useCallback(async () => {
    if (!reviewBlob || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      // Normalize before upload: bakes EXIF orientation in (an iPhone portrait
      // would otherwise save rotated and throw off measure-mode scale) and
      // downscales so the blob stays well under the server's 25MB cap.
      const norm = await normalizeImage(reviewBlob, { maxEdge: UPLOAD_MAX_EDGE });
      const blobKey = await putBlob(norm.blob);
      if (mode === 'measure') {
        addCapture({
          mode,
          blobKey,
          ...(pxPerCm != null ? { pxPerCm } : {}),
        });
      } else {
        // 'existing' | 'reference': the photo is saved — immediately offer the
        // convert-to-piece / measure / keep choice while it's still in hand.
        const id = addCapture({ mode, blobKey });
        const item = useCaptureStore
          .getState()
          .capturedBlobs.find((c) => c.id === id);
        if (item) setActionSheet({ item, context: 'post-save' });
      }
      setReviewBlob(null);
    } catch (err) {
      // Surface the error in the review modal instead of silently swallowing —
      // common failure modes are server down / network / unknown-account.
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [reviewBlob, mode, pxPerCm, addCapture, saving]);

  // Top-of-frame chip shows *transient* state (calibration result), not the
  // ambient "what to do" hint — that lives in ViewfinderGuides at the bottom
  // for clearer reading against the live feed.
  const calibrationChip =
    mode === 'measure' && pxPerCm != null
      ? `scale set · ${pxPerCm.toFixed(1)} px/cm`
      : null;

  return (
    <div className="relative flex h-full flex-col bg-[#0d0e10]">
      {/* viewfinder fills everything */}
      <div className="relative flex-1 overflow-hidden">
        {/* live feed (behind guides) */}
        <video
          ref={videoRef}
          autoPlay
          muted
          playsInline
          className="absolute inset-0 h-full w-full object-cover"
        />

        <ViewfinderGuides mode={mode} />

        {/* top chip — only shows once calibration is done */}
        {calibrationChip && (
          <span className="absolute left-1/2 top-3 -translate-x-1/2 chip chip-accent text-[10px] z-10">
            {calibrationChip}
          </span>
        )}

        {/* measure-mode action chip */}
        {mode === 'measure' && camera.status === 'granted' && !showCalibration && (
          <button
            onClick={() => setShowCalibration(true)}
            className="absolute right-3 top-3 z-10 chip"
            style={{ paddingLeft: 10, paddingRight: 10 }}
          >
            <Ruler size={12} strokeWidth={1.6} />
            {pxPerCm != null ? 're-calibrate' : 'calibrate'}
          </button>
        )}

        {/* permission gate (only when not granted) */}
        <PermissionGate
          status={camera.status}
          error={camera.error}
          onEnable={handleEnable}
          onFallbackUpload={handleFallbackUpload}
        />

        {/* calibration overlay */}
        {showCalibration && camera.status === 'granted' && (
          <CalibrationOverlay
            onCancel={() => setShowCalibration(false)}
            onConfirm={(px, cm) => {
              setCalibration(px, cm);
              setShowCalibration(false);
            }}
          />
        )}

        {/* captures count chip — tap to expand the saved-photos list */}
        {captures.length > 0 && (
          <button
            onClick={() => setShowCaptureList(true)}
            className="absolute left-3 top-3 z-10 chip"
            style={{ paddingLeft: 10, paddingRight: 10 }}
          >
            <ImageIcon size={12} strokeWidth={1.6} />
            {captures.length} saved
          </button>
        )}

        {/* privacy footer (mobile only) */}
        <span className="pointer-events-none absolute inset-x-0 bottom-2 z-10 text-center text-[10px] text-[var(--text-3)]">
          {PRIVACY_LINE}
        </span>
      </div>

      {/* captures list panel */}
      {showCaptureList && (
        <CaptureListPanel
          captures={captures}
          onClose={() => setShowCaptureList(false)}
          onSelect={(item) => setActionSheet({ item, context: 'list' })}
        />
      )}

      {/* post-save / thumb-tap actions */}
      {actionSheet && (
        <CaptureActionSheet
          item={actionSheet.item}
          context={actionSheet.context}
          onClose={() => setActionSheet(null)}
        />
      )}

      {/* mode tabs */}
      <div className="flex shrink-0 justify-center py-2.5">
        <div className="pill-group">
          {MODES.map((m) => (
            <button key={m.id} aria-pressed={mode === m.id} onClick={() => setMode(m.id)}>
              {m.label}
            </button>
          ))}
        </div>
      </div>

      {/* shutter row */}
      <div
        className="flex shrink-0 items-center justify-between px-8 py-4"
        style={{ paddingBottom: 'max(env(safe-area-inset-bottom, 0px), 16px)' }}
      >
        <label
          aria-label="upload from library"
          className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-full border border-[var(--border)] bg-[var(--bg-2)] text-[var(--text-1)]"
        >
          <ImageIcon size={18} strokeWidth={1.5} />
          <input
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => handleFallbackUpload(e.target.files)}
          />
        </label>
        <button
          aria-label="shutter"
          onClick={handleShutter}
          disabled={camera.status !== 'granted'}
          className="flex h-16 w-16 items-center justify-center rounded-full border-2 border-[var(--accent)] bg-[var(--accent)] text-white shadow-soft active:scale-95 transition-transform disabled:opacity-40"
        >
          <Camera size={22} strokeWidth={1.5} />
        </button>
        <button
          aria-label="home"
          onClick={() => navigate('studio')}
          className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--bg-2)] text-[var(--text-1)]"
        >
          <Home size={18} strokeWidth={1.5} />
        </button>
      </div>

      {/* review modal */}
      {reviewBlob && (
        <CaptureReview
          blob={reviewBlob}
          modeLabel={mode}
          meta={
            mode === 'measure' && pxPerCm != null
              ? `scale: ${pxPerCm.toFixed(2)} px/cm`
              : undefined
          }
          error={saveError}
          saving={saving}
          onSave={handleSave}
          onRetake={() => {
            setReviewBlob(null);
            setSaveError(null);
          }}
          onDiscard={async () => {
            const ok = await confirm({
              title: 'Discard this photo?',
              message: 'It won\'t be saved. You can capture or upload another.',
              confirmLabel: 'discard',
            });
            if (ok) {
              setReviewBlob(null);
              setSaveError(null);
            }
          }}
        />
      )}
    </div>
  );
}

/**
 * Mode-aware viewfinder overlay. The previous version painted a vertical-arm
 * ghost silhouette in every mode, which fights the user when they're (a)
 * placing a coin near the wrist (measure) or (b) photographing a single
 * existing tattoo (existing). Each mode gets only what helps:
 *
 *  - measure:   bottom focus ring for "put the coin here" + faint vertical line
 *  - existing:  centered crop reticle + rule-of-thirds for framing
 *  - reference: just corner ticks, nothing else
 *
 * All strokes use white with a black drop-shadow for contrast against any
 * skin tone or backdrop. Accent colour reserved for *active* affordances
 * (the calibrate chip, the shutter), not for ambient guides.
 */
/**
 * Mode-aware viewfinder overlay. Designed to be VERY easy to read on top of
 * a live camera feed:
 *
 *  - Corner ticks: white stroke + black halo (drop-shadow), always visible.
 *  - Mode hint: small chip in a translucent dark pill at the bottom — readable
 *    on any backdrop without occluding the subject.
 *  - No fixed-position reticles (the earlier coin reticle assumed a vertical
 *    arm and was wrong as soon as the user rotated their wrist). The actual
 *    coin-position marking happens in the 2-tap CalibrationOverlay after the
 *    user hits "calibrate"; here we just keep the frame clear.
 */
function ViewfinderGuides({ mode }: { mode: Mode }) {
  const hint =
    mode === 'measure'
      ? 'tap calibrate, then mark two points on a coin'
      : mode === 'existing'
        ? 'frame one tattoo, shoot flat — you can convert it to a piece after saving'
        : 'capture any reference shot';

  return (
    <>
      {/* High-contrast corner ticks. White, thicker, with a strong dark halo. */}
      {[
        'left-3 top-3 border-l-2 border-t-2',
        'right-3 top-3 border-r-2 border-t-2',
        'left-3 bottom-3 border-l-2 border-b-2',
        'right-3 bottom-3 border-r-2 border-b-2',
      ].map((cls) => (
        <span
          key={cls}
          className={`pointer-events-none absolute h-6 w-6 border-white ${cls}`}
          style={{ filter: 'drop-shadow(0 0 6px rgba(0,0,0,0.85))' }}
        />
      ))}

      {mode === 'existing' && <RuleOfThirds />}

      {/* Bottom hint chip — universal, always readable. */}
      <div className="pointer-events-none absolute inset-x-0 bottom-12 z-10 flex justify-center px-4">
        <span
          className="rounded-full bg-black/55 px-3 py-1.5 text-[11px] text-white backdrop-blur-sm"
          style={{ boxShadow: '0 0 0 1px rgba(255,255,255,0.12)' }}
        >
          {hint}
        </span>
      </div>
    </>
  );
}

/**
 * Rule-of-thirds grid for the existing-tattoo capture mode. Faint enough to
 * not compete with the subject; thick enough to read on a high-contrast
 * backdrop.
 */
function RuleOfThirds() {
  return (
    <svg
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      className="pointer-events-none absolute inset-0 h-full w-full"
      style={{ filter: 'drop-shadow(0 0 4px rgba(0,0,0,0.7))' }}
    >
      <g stroke="rgba(255,255,255,0.35)" strokeWidth="0.25">
        <line x1="33.3" y1="6" x2="33.3" y2="94" />
        <line x1="66.7" y1="6" x2="66.7" y2="94" />
        <line x1="6" y1="33.3" x2="94" y2="33.3" />
        <line x1="6" y1="66.7" x2="94" y2="66.7" />
      </g>
    </svg>
  );
}

/* ─────────────────────────────────────────────────────────── desktop ─── */

function DesktopHandoff() {
  const addCapture = useCaptureStore((s) => s.addCapture);
  const setCapturePxPerCm = useCaptureStore((s) => s.setCapturePxPerCm);
  const setCalibration = useCaptureStore((s) => s.setCalibration);
  const pxPerCm = useCaptureStore((s) => s.pxPerCm);
  // Desktop gets the same durable capture list as mobile — uploads shouldn't
  // vanish into a success line.
  const captures = useCaptureStore((s) => s.capturedBlobs);
  const [mode, setMode] = useState<Mode>('measure');
  // captureId links the preview back to its CapturedItem so calibration can
  // PATCH that record (instead of the old double-add of a second record).
  const [preview, setPreview] = useState<{ url: string; name: string; captureId: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadedCount, setUploadedCount] = useState(0);
  // For 'measure' mode the user expects to mark a coin and get px/cm. We
  // open the calibration overlay over the preview image automatically after
  // upload completes.
  const [showCal, setShowCal] = useState(false);
  const [justCalibrated, setJustCalibrated] = useState(false);
  // Post-save actions for the just-uploaded 'existing'/'reference' photo —
  // rendered as a button row under the preview card (the desktop counterpart
  // of the mobile bottom sheet). Thumb taps in the saved list open the modal
  // sheet instead; only one is up at a time (they share a testid).
  const [postSave, setPostSave] = useState<CapturedItem | null>(null);
  const [sheetItem, setSheetItem] = useState<CapturedItem | null>(null);
  // Real, copyable handoff URL. Opening it on a phone signed into the same
  // account lets the phone camera/upload sync straight back here.
  const captureUrl = `${window.location.origin}/#/capture`;

  const onFiles = useCallback(
    async (files: FileList | File[] | null) => {
      const list = files ? Array.from(files) : [];
      const images = list.filter((f) => f.type.startsWith('image/'));
      if (images.length === 0) return;
      setUploading(true);
      setUploadError(null);
      setJustCalibrated(false);
      setPostSave(null);
      let saved = 0;
      let firstCaptureId: string | null = null;
      let firstBlob: Blob | null = null;
      try {
        for (const f of images) {
          // Normalize each upload: EXIF-correct (so measure-mode calibration
          // reads the right pixels) and downscaled (stays under the 25MB cap).
          const norm = await normalizeImage(f, { maxEdge: UPLOAD_MAX_EDGE });
          const blobKey = await putBlob(norm.blob);
          // Measure mode doesn't write px/cm yet — it comes from the
          // calibration tap flow, patched onto this record.
          const id = addCapture({ mode, blobKey });
          if (!firstCaptureId) {
            firstCaptureId = id;
            firstBlob = norm.blob;
          }
          saved++;
        }
        setUploadedCount((c) => c + saved);
        const first = images[0];
        if (preview) URL.revokeObjectURL(preview.url);
        // Preview the normalized blob, not the raw file — calibration marks
        // points on what's shown, which must match the stored pixels.
        setPreview({
          url: URL.createObjectURL(firstBlob ?? first),
          name: first.name,
          captureId: firstCaptureId ?? '',
        });
        if (mode === 'measure') {
          setShowCal(true);
        } else {
          // 'existing' | 'reference': saved — offer convert/measure/keep for
          // the previewed (first) photo right under the card.
          const item = useCaptureStore
            .getState()
            .capturedBlobs.find((c) => c.id === firstCaptureId);
          if (item) setPostSave(item);
        }
      } catch (err) {
        setUploadError(
          (err instanceof Error ? err.message : String(err)) +
            (saved > 0 ? ` (saved ${saved} of ${images.length})` : ''),
        );
      } finally {
        setUploading(false);
      }
    },
    [addCapture, preview, mode],
  );

  useEffect(() => {
    return () => {
      if (preview) URL.revokeObjectURL(preview.url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="grid h-full grid-cols-[1fr_1fr] bg-[var(--bg-1)]">
      {/* phone handoff + saved captures */}
      <section className="flex flex-col items-center justify-start gap-6 overflow-y-auto border-r border-[var(--border)] p-8">
        <div className="flex items-center gap-2 text-[var(--text-2)]">
          <Smartphone size={16} strokeWidth={1.5} />
          <span className="text-xs uppercase tracking-wideish">open on your phone</span>
        </div>
        <QrPlaceholder />
        <div className="flex flex-col items-center gap-1">
          <code className="numeric max-w-[260px] truncate rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-3 py-1.5 text-xs text-[var(--text-0)]">
            {captureUrl}
          </code>
          <span className="text-[10px] text-[var(--text-3)]">
            open this link on your phone to use its camera
          </span>
        </div>
        <button
          className="btn"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(captureUrl);
              toast.success('link copied');
            } catch {
              toast.error('could not copy — long-press the link to copy it');
            }
          }}
        >
          <Link2 size={13} strokeWidth={1.5} />
          copy link
        </button>

        {/* saved captures — same list the mobile screen shows, so desktop
            uploads stay revisitable (tap a thumb for convert/measure/delete) */}
        {captures.length > 0 && (
          <CaptureListPanel
            inline
            captures={captures}
            onSelect={(item) => {
              // Only one capture-make-piece affordance at a time: the modal
              // sheet supersedes the inline post-save row.
              setPostSave(null);
              setSheetItem(item);
            }}
          />
        )}
      </section>

      {/* file upload + calibrate */}
      <section className="flex flex-col items-center justify-start gap-5 overflow-y-auto p-8">
        <div className="flex items-center gap-2 text-[var(--text-2)]">
          <Upload size={16} strokeWidth={1.5} />
          <span className="text-xs uppercase tracking-wideish">or upload here</span>
        </div>

        {/* mode selector — controls what happens after upload */}
        <div className="pill-group" role="radiogroup" aria-label="upload mode">
          {MODES.map((m) => (
            <button
              key={m.id}
              aria-pressed={mode === m.id}
              onClick={() => {
                setMode(m.id);
                setShowCal(false);
                setJustCalibrated(false);
                // The post-save actions belong to the mode they were saved
                // under; don't let them dangle beneath a different mode's copy.
                setPostSave(null);
              }}
            >
              {m.label}
            </button>
          ))}
        </div>
        <p className="-mt-3 max-w-[360px] text-center text-[10px] leading-relaxed text-[var(--text-3)]">
          {mode === 'measure'
            ? 'upload a photo of your arm with a coin or credit card visible. you\'ll tap two points on the coin to set the scale.'
            : mode === 'existing'
              ? 'photos of tattoos you already have can be converted to linework pieces and placed on your arm.'
              : 'reference photos stay in your capture list.'}
        </p>

        {preview ? (
          <>
            <DesktopPreviewWithCalibration
              url={preview.url}
              name={preview.name}
              mode={mode}
              showCal={showCal}
              onStartCal={() => setShowCal(true)}
              onCancelCal={() => setShowCal(false)}
              onConfirmCal={(px, cm) => {
                setCalibration(px, cm);
                setShowCal(false);
                setJustCalibrated(true);
                // Patch px/cm onto the capture that was just uploaded — this
                // used to addCapture() a duplicate record for the same blob.
                if (preview.captureId) setCapturePxPerCm(preview.captureId, px);
              }}
              onClear={() => {
                URL.revokeObjectURL(preview.url);
                setPreview(null);
                setShowCal(false);
                setJustCalibrated(false);
                setPostSave(null);
              }}
            />
            {postSave && (
              <CaptureActionButtons
                item={postSave}
                context="post-save"
                stacked={false}
                onDone={() => setPostSave(null)}
              />
            )}
          </>
        ) : (
          <DropZone onFiles={onFiles} disabled={uploading} />
        )}

        {uploading && (
          <p className="text-[11px] text-[var(--text-2)]">uploading…</p>
        )}
        {uploadError && (
          <p className="max-w-[320px] text-center text-[11px] text-[var(--warning)]">
            {uploadError}
          </p>
        )}
        {!uploading && !uploadError && uploadedCount > 0 && !justCalibrated && (
          <p className="text-[11px] text-[var(--success)]">
            saved {uploadedCount} {uploadedCount === 1 ? 'photo' : 'photos'} · synced
          </p>
        )}
        {justCalibrated && pxPerCm != null && (
          <div className="flex max-w-[400px] flex-col items-center gap-2 rounded-md border border-[var(--success)]/40 bg-[var(--bg-2)] px-4 py-3 text-center">
            <p className="text-[12px] text-[var(--success)]">
              scale set · <span className="numeric">{pxPerCm.toFixed(2)} px/cm</span>
            </p>
            <p className="text-[10px] leading-relaxed text-[var(--text-2)]">
              go to <button className="underline-offset-2 hover:underline text-[var(--accent)]" onClick={() => navigate('measurements')}>measure</button> and
              use the on-screen ruler over your photo to read circumferences directly.
            </p>
          </div>
        )}

        <span className="text-[10px] text-[var(--text-3)]">{PRIVACY_LINE}</span>
      </section>

      {/* thumb-tap actions (convert / measure / delete) */}
      {sheetItem && (
        <CaptureActionSheet
          item={sheetItem}
          context="list"
          onClose={() => setSheetItem(null)}
        />
      )}
    </div>
  );
}

/**
 * Desktop preview surface that also hosts the calibration overlay. Reuses
 * the same CalibrationOverlay component as the mobile flow — both surfaces
 * just need a stable container and pointer events.
 */
function DesktopPreviewWithCalibration({
  url,
  name,
  mode,
  showCal,
  onStartCal,
  onCancelCal,
  onConfirmCal,
  onClear,
}: {
  url: string;
  name: string;
  mode: Mode;
  showCal: boolean;
  onStartCal: () => void;
  onCancelCal: () => void;
  onConfirmCal: (pxPerCm: number, knownCm: number) => void;
  onClear: () => void;
}) {
  return (
    <div className="relative flex w-[440px] max-w-full flex-col gap-2">
      <div className="relative overflow-hidden rounded-md border border-[var(--border)] bg-black">
        <img
          src={url}
          alt={`uploaded photo: ${name}`}
          className="block h-[360px] w-full object-contain"
        />
        {mode === 'measure' && showCal && (
          <CalibrationOverlay onCancel={onCancelCal} onConfirm={onConfirmCal} />
        )}
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="numeric truncate text-[11px] text-[var(--text-2)]" title={name}>
          {name}
        </span>
        <div className="flex items-center gap-2">
          {mode === 'measure' && !showCal && (
            <button className="btn" onClick={onStartCal}>
              <Ruler size={13} strokeWidth={1.6} />
              calibrate
            </button>
          )}
          <button className="btn" onClick={onClear}>
            replace
          </button>
        </div>
      </div>
    </div>
  );
}

// Note: PreviewCard was replaced by DesktopPreviewWithCalibration which
// optionally hosts the calibration overlay over the uploaded image.

function QrPlaceholder() {
  // Schematic QR — would be replaced with an actual QR component generating
  // the live route URL with the project id. Keeping it visual but not real.
  const cells = 21;
  const seeded = (i: number, j: number) => ((i * 7 + j * 13 + i * j) % 7) < 3;
  return (
    <div className="grid h-[180px] w-[180px] grid-cols-[repeat(21,1fr)] gap-[1px] rounded-md border border-[var(--border)] bg-white p-2">
      {Array.from({ length: cells * cells }).map((_, idx) => {
        const i = Math.floor(idx / cells);
        const j = idx % cells;
        // Render the three corner finder patterns for verisimilitude
        const isCorner =
          (i < 7 && j < 7) || (i < 7 && j >= cells - 7) || (i >= cells - 7 && j < 7);
        const cornerFilled =
          isCorner &&
          (i === 0 ||
            i === 6 ||
            j === 0 ||
            j === 6 ||
            j === cells - 1 ||
            j === cells - 7 ||
            i === cells - 1 ||
            i === cells - 7 ||
            (i >= 2 && i <= 4 && j >= 2 && j <= 4) ||
            (i >= 2 && i <= 4 && j >= cells - 5 && j <= cells - 3) ||
            (i >= cells - 5 && i <= cells - 3 && j >= 2 && j <= 4));
        const on = isCorner ? cornerFilled : seeded(i, j);
        return (
          <span
            key={idx}
            className="aspect-square"
            style={{ background: on ? '#0d0e10' : 'transparent' }}
          />
        );
      })}
    </div>
  );
}

function DropZone({
  onFiles,
  disabled,
}: {
  onFiles: (files: FileList | File[] | null) => void;
  disabled?: boolean;
}) {
  const [over, setOver] = useState(false);
  return (
    <label
      onDragOver={(e) => {
        if (disabled) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragEnter={(e) => {
        if (disabled) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (disabled) return;
        e.preventDefault();
        setOver(false);
        onFiles(e.dataTransfer?.files ?? null);
      }}
      aria-disabled={disabled}
      className={
        'flex h-[180px] w-[320px] flex-col items-center justify-center gap-2 rounded-md border border-dashed text-center transition-colors ' +
        (disabled
          ? 'cursor-wait border-[var(--border)] bg-[var(--bg-2)] text-[var(--text-3)] opacity-60'
          : over
            ? 'cursor-pointer border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
            : 'cursor-pointer border-[var(--border-strong)] bg-[var(--bg-2)] text-[var(--text-2)] hover:text-[var(--text-0)]')
      }
    >
      <Upload size={20} strokeWidth={1.5} />
      <span className="text-sm">drop photos here</span>
      <span className="text-[10px] text-[var(--text-3)]">jpg · png · heic</span>
      <input
        type="file"
        accept="image/*"
        multiple
        disabled={disabled}
        className="hidden"
        onChange={(e) => onFiles(e.target.files)}
      />
    </label>
  );
}

/**
 * Every saved capture for the current account, with a tappable thumbnail and
 * the mode chip. Gives the user durable confirmation that their captures
 * landed AND a way to revisit them — tapping a thumb opens the action sheet
 * (convert to a piece / measure / delete). Blobs are fetched from the server
 * (per-account, namespaced) on demand.
 *
 * Two hosts: the mobile slide-up overlay (onClose set) and an inline section
 * under the desktop handoff card (inline set).
 */
function CaptureListPanel({
  captures,
  onSelect,
  onClose,
  inline,
}: {
  captures: CapturedItem[];
  onSelect: (item: CapturedItem) => void;
  /** Overlay mode's close button — omit when inline. */
  onClose?: () => void;
  /** Render in-flow (desktop) instead of as the full-screen overlay. */
  inline?: boolean;
}) {
  const thumbs = captures.map((c) => (
    <CaptureThumb key={c.id} item={c} onSelect={() => onSelect(c)} />
  ));

  if (inline) {
    return (
      <section className="flex w-full max-w-[280px] flex-col gap-2">
        <span className="eyebrow">saved · {captures.length}</span>
        <div className="grid grid-cols-3 gap-2">{thumbs}</div>
      </section>
    );
  }

  return (
    <div
      className="absolute inset-0 z-40 flex flex-col bg-[var(--bg-0)]/95 backdrop-blur-sm"
    >
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-[var(--border)] px-4">
        <div className="flex items-center gap-2">
          <span className="eyebrow">saved · {captures.length}</span>
        </div>
        <button
          className="btn h-8"
          onClick={onClose}
          aria-label="close captures list"
        >
          close
        </button>
      </header>
      <div className="grid flex-1 grid-cols-3 content-start gap-2 overflow-y-auto p-3">
        {thumbs}
      </div>
      <footer
        className="shrink-0 border-t border-[var(--border)] px-4 py-2 text-[10px] text-[var(--text-3)]"
        style={{ paddingBottom: 'max(env(safe-area-inset-bottom, 0px), 8px)' }}
      >
        synced across your devices · private to your account
      </footer>
    </div>
  );
}

function CaptureThumb({ item, onSelect }: { item: CapturedItem; onSelect: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let obj: string | null = null;
    void (async () => {
      try {
        const blob = await getBlob(item.blobKey);
        if (!blob || cancelled) return;
        obj = URL.createObjectURL(blob);
        setUrl(obj);
      } catch {
        /* leave url null → thumb shows placeholder */
      }
    })();
    return () => {
      cancelled = true;
      if (obj) URL.revokeObjectURL(obj);
    };
  }, [item.blobKey]);

  return (
    <button
      type="button"
      data-testid="capture-thumb"
      aria-label={`actions for ${item.mode} capture`}
      onClick={onSelect}
      className="relative aspect-square overflow-hidden rounded-md border border-[var(--border)] bg-[var(--bg-2)] transition-colors hover:border-[var(--border-strong)]"
    >
      {url ? (
        <img
          src={url}
          alt={`${item.mode} capture`}
          className="absolute inset-0 h-full w-full object-cover"
        />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center text-[10px] text-[var(--text-3)]">
          …
        </div>
      )}
      <span
        className="absolute left-1 top-1 chip h-5 px-1.5 text-[9px]"
        style={{ backdropFilter: 'blur(4px)' }}
      >
        {item.mode}
      </span>
      {item.pxPerCm != null && (
        <span
          className="absolute bottom-1 left-1 chip h-5 px-1.5 text-[9px] numeric"
          style={{ backdropFilter: 'blur(4px)' }}
        >
          {item.pxPerCm.toFixed(1)} px/cm
        </span>
      )}
    </button>
  );
}
