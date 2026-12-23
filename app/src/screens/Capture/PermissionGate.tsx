import { Camera, CameraOff, Upload } from 'lucide-react';
import type { CameraStatus } from '../../hooks/useCameraStream';

type Props = {
  status: CameraStatus;
  error: string | null;
  onEnable: () => void;
  onFallbackUpload: (files: FileList | null) => void;
};

/**
 * Tri-state veil over the viewfinder.
 *   idle / prompting → big "enable camera" CTA (only render before grant)
 *   denied / unsupported → friendly fallback w/ file upload escape hatch
 *   granted → renders nothing so the live feed shines through
 */
export function PermissionGate({ status, error, onEnable, onFallbackUpload }: Props) {
  if (status === 'granted') return null;

  if (status === 'denied' || status === 'unsupported') {
    return (
      <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-5 bg-[var(--bg-0)]/95 p-8 text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-2)] text-[var(--accent)]">
          <CameraOff size={22} strokeWidth={1.5} />
        </div>
        <div className="flex flex-col gap-1">
          <p className="text-sm text-[var(--text-0)]">
            {status === 'unsupported'
              ? 'camera not available on this device'
              : 'camera permission denied'}
          </p>
          <p className="text-[11px] text-[var(--text-3)] max-w-[280px]">
            {status === 'unsupported'
              ? 'no camera was found — you can still upload photos from your library.'
              : 'allow access in your browser settings, or upload a photo from your library.'}
          </p>
          {error && (
            <p className="numeric mt-1 text-[10px] text-[var(--text-3)]">{error}</p>
          )}
        </div>
        <label className="btn btn-primary cursor-pointer">
          <Upload size={13} strokeWidth={1.6} />
          choose photo
          <input
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => onFallbackUpload(e.target.files)}
          />
        </label>
        <button className="btn" onClick={onEnable}>
          try again
        </button>
      </div>
    );
  }

  // idle / prompting
  return (
    <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-5 bg-[var(--bg-0)]/95 p-8 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-full border border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]">
        <Camera size={26} strokeWidth={1.5} />
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-sm text-[var(--text-0)]">enable your camera</p>
        <p className="text-[11px] text-[var(--text-3)] max-w-[280px]">
          ink uses your phone camera to align with the arm guide. photos are
          🔒 private to your account · synced to your devices.
        </p>
      </div>
      <button
        className="btn btn-primary"
        onClick={onEnable}
        disabled={status === 'prompting'}
      >
        <Camera size={13} strokeWidth={1.6} />
        {status === 'prompting' ? 'requesting…' : 'enable camera'}
      </button>
    </div>
  );
}
