// App-level error boundary. The Studio editing surface is a WebGL canvas, so a
// single render throw (bad geometry, NaN size, a stale persisted shape) used to
// unmount the whole React tree and leave a blank #root. This contains the blast
// radius to the offending screen and offers a way out instead of a white screen.

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle } from 'lucide-react';

type Props = {
  children: ReactNode;
  /** Changing this value resets the boundary (e.g. pass the active route name
   *  so navigating to another screen clears a thrown error). */
  resetKey?: unknown;
  /** Optional override for the fallback UI. */
  fallback?: (error: Error, reset: () => void) => ReactNode;
};

type State = { error: Error | null };

/**
 * Error boundary: renders children until a render throw, then a contained
 * "this screen hit a snag" panel with a try-again reset.
 * @category chrome
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidUpdate(prev: Props) {
    // Clear the error when the reset key changes (route change, etc.).
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ErrorBoundary] caught render error:', error, info.componentStack);
  }

  reset = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.fallback) return this.props.fallback(error, this.reset);

    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
        <AlertTriangle size={28} strokeWidth={1.5} className="text-[var(--warning)]" />
        <div>
          <h2 className="text-lg font-medium tracking-tight text-[var(--text-0)]">
            this screen hit a snag
          </h2>
          <p className="mt-1 max-w-[340px] text-sm text-[var(--text-2)]">
            your saved work is safe. try again, or switch screens and come back.
          </p>
          <p className="mt-2 max-w-[340px] break-words line-clamp-3 text-[11px] text-[var(--text-3)]">
            {error.message}
          </p>
        </div>
        <div className="flex gap-2">
          <button className="btn btn-primary" onClick={this.reset}>
            try again
          </button>
          <button className="btn" onClick={() => window.location.reload()}>
            reload app
          </button>
        </div>
      </div>
    );
  }
}
