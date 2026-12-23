import { useCallback, useEffect, useRef, useState } from 'react';

export type CameraStatus =
  | 'idle'
  | 'prompting'
  | 'granted'
  | 'denied'
  | 'unsupported';

export type UseCameraStream = {
  stream: MediaStream | null;
  status: CameraStatus;
  error: string | null;
  start: () => Promise<void>;
  stop: () => void;
};

const DEFAULT_CONSTRAINTS: MediaStreamConstraints = {
  video: {
    facingMode: { ideal: 'environment' },
    width: { ideal: 1920 },
    height: { ideal: 1080 },
  },
  audio: false,
};

/**
 * Wraps getUserMedia in a small state machine:
 *   idle → prompting → (granted | denied | unsupported)
 *
 * Designed so a component can show a friendly permission gate before we ever
 * call the API — calling `start()` from a user gesture triggers the browser's
 * native prompt; calling `stop()` (or unmount) releases every track so the
 * camera LED actually turns off.
 */
export function useCameraStream(
  constraints: MediaStreamConstraints = DEFAULT_CONSTRAINTS,
): UseCameraStream {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [status, setStatus] = useState<CameraStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef<MediaStream | null>(null);

  const stop = useCallback(() => {
    const s = activeRef.current;
    if (s) {
      for (const t of s.getTracks()) t.stop();
    }
    activeRef.current = null;
    setStream(null);
  }, []);

  const start = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setStatus('unsupported');
      setError('camera API not available in this browser');
      return;
    }
    setStatus('prompting');
    setError(null);
    try {
      const s = await navigator.mediaDevices.getUserMedia(constraints);
      // If the component unmounted while we were awaiting, drop the stream.
      activeRef.current = s;
      setStream(s);
      setStatus('granted');
    } catch (err) {
      const name = (err as DOMException | undefined)?.name ?? '';
      // NotAllowedError → user denied; SecurityError → blocked by policy
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        setStatus('denied');
      } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        setStatus('unsupported');
      } else {
        setStatus('denied');
      }
      setError((err as Error)?.message ?? String(err));
    }
  }, [constraints]);

  useEffect(() => {
    return () => {
      const s = activeRef.current;
      if (s) {
        for (const t of s.getTracks()) t.stop();
      }
      activeRef.current = null;
    };
  }, []);

  return { stream, status, error, start, stop };
}
