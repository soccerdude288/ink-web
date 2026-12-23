import { useEffect, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import type { Draft } from '../stores/draftsStore';
import { addShare, listShares, removeShare, ApiError, type ShareGrant, type ShareRole } from '../lib/shareClient';
import { toast } from '../stores/toastStore';

// Share one draft with another account by @handle. Owner-only surface: the
// grantee list, role switches, and revocation all live here. Endpoint errors
// are mapped to human copy (404 = handle unclaimed, 400 = self-share / grant
// limit) instead of leaking raw server strings.

/**
 * Owner-only "share this draft" dialog: add a grantee by @handle, switch
 * view/edit roles, revoke access.
 * @category overlays
 */
export function ShareDraftModal({
  draft,
  onClose,
}: {
  draft: Pick<Draft, 'id' | 'name'>;
  onClose: () => void;
}) {
  const [handleInput, setHandleInput] = useState('');
  const [role, setRole] = useState<ShareRole>('view');
  // null = still loading; the list itself is the loaded state.
  const [grants, setGrants] = useState<ShareGrant[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await listShares(draft.id);
        if (!cancelled) setGrants(Array.isArray(list) ? list : []);
      } catch {
        // A fresh, never-shared draft may simply have no grants; a network
        // failure shouldn't block granting — start from an empty list either
        // way and let the submit path surface real errors.
        if (!cancelled) setGrants([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [draft.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const mapError = (err: unknown, h: string): string => {
    if (err instanceof ApiError) {
      if (err.status === 404) return `no one has claimed @${h} yet`;
      if (err.status === 400) {
        // Self-share / grant-limit both arrive as 400s — the server's `error`
        // string distinguishes them; fall back to a generic line.
        return err.code ?? `can't share with @${h}`;
      }
      if (err.status === 429) return 'slow down — try again in a minute';
      return err.code ?? 'sharing failed — try again';
    }
    return 'sharing failed — check your connection';
  };

  const grantTo = async (h: string, r: ShareRole) => {
    setBusy(true);
    setError(null);
    try {
      await addShare(draft.id, h, r);
      // Re-read instead of splicing locally so displayName/createdAt come from
      // the server (and a role re-POST reflects exactly what it stored).
      const list = await listShares(draft.id).catch(() => null);
      if (list) setGrants(list);
      else {
        setGrants((cur) => {
          const rest = (cur ?? []).filter((g) => g.handle !== h);
          return [...rest, { handle: h, displayName: null, role: r, createdAt: Date.now() }];
        });
      }
      return true;
    } catch (err) {
      setError(mapError(err, h));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async () => {
    const h = handleInput.trim().replace(/^@/, '').toLowerCase();
    if (!h) return;
    if (await grantTo(h, role)) {
      setHandleInput('');
      toast.success(`shared with @${h}`);
    }
  };

  const handleRemove = async (g: ShareGrant) => {
    setBusy(true);
    setError(null);
    try {
      await removeShare(draft.id, g.handle);
      setGrants((cur) => (cur ?? []).filter((x) => x.handle !== g.handle));
    } catch (err) {
      setError(mapError(err, g.handle));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[140] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="flex max-h-[85vh] w-[420px] max-w-[92vw] flex-col rounded-lg border border-[var(--border)] bg-[var(--bg-2)] shadow-[0_12px_40px_rgba(0,0,0,0.6)]"
        role="dialog"
        aria-modal="true"
        aria-label={`share ${draft.name}`}
        data-testid="share-draft-modal"
      >
        <header className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border)] px-4">
          <h2 className="min-w-0 truncate text-sm font-medium tracking-tightish text-[var(--text-0)]">
            share "{draft.name}"
          </h2>
          <button
            onClick={onClose}
            aria-label="close"
            className="tap-target rounded-md p-1 text-[var(--text-2)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)] active:bg-[var(--bg-3)] active:text-[var(--text-0)]"
          >
            <X size={14} strokeWidth={1.6} />
          </button>
        </header>

        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSubmit();
            }}
          >
            <div className="flex items-center gap-2">
              <div className="flex flex-1 items-center gap-0 rounded-md border border-[var(--border)] bg-[var(--bg-1)] focus-within:border-[var(--border-strong)]">
                <span className="pl-2.5 text-sm text-[var(--text-3)]">@</span>
                <input
                  className="h-9 w-full bg-transparent px-1.5 text-sm text-[var(--text-0)] outline-none placeholder:text-[var(--text-3)]"
                  placeholder="their handle"
                  aria-label="handle to share with"
                  data-testid="share-handle-input"
                  value={handleInput}
                  onChange={(e) =>
                    setHandleInput(e.target.value.toLowerCase().replace(/^@/, ''))
                  }
                  autoFocus
                  maxLength={20}
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                />
              </div>
              <div className="pill-group" role="radiogroup" aria-label="share role">
                {(['view', 'edit'] as const).map((r) => (
                  <button
                    key={r}
                    type="button"
                    aria-pressed={role === r}
                    onClick={() => setRole(r)}
                  >
                    can {r}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busy || !handleInput.trim()}
                data-testid="share-submit"
              >
                {busy && <Loader2 size={12} strokeWidth={1.6} className="animate-spin" />}
                share
              </button>
              {error && <span className="min-w-0 text-[11px] text-[var(--warning)]">{error}</span>}
            </div>
          </form>

          <p className="text-[10px] leading-relaxed text-[var(--text-3)]">
            they'll see this draft in their drafts menu. edit lets them change pieces,
            measurements, and sessions.
          </p>

          <div className="flex flex-col gap-1">
            <div className="eyebrow">shared with</div>
            {grants === null && (
              <p className="text-[11px] text-[var(--text-3)]">loading…</p>
            )}
            {grants !== null && grants.length === 0 && (
              <p className="text-[11px] text-[var(--text-3)]">no one yet.</p>
            )}
            {(grants ?? []).map((g) => (
              <div
                key={g.handle}
                className="flex h-11 items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--bg-1)] px-3"
                data-testid={`share-grant-${g.handle}`}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="truncate text-[12px] text-[var(--text-0)]">@{g.handle}</span>
                  {g.displayName && (
                    <span className="truncate text-[10px] text-[var(--text-3)]">
                      {g.displayName}
                    </span>
                  )}
                </span>
                <div className="pill-group ml-auto shrink-0" role="radiogroup" aria-label={`role for @${g.handle}`}>
                  {(['view', 'edit'] as const).map((r) => (
                    <button
                      key={r}
                      type="button"
                      aria-pressed={g.role === r}
                      disabled={busy}
                      onClick={() => {
                        if (g.role !== r) void grantTo(g.handle, r);
                      }}
                    >
                      {r}
                    </button>
                  ))}
                </div>
                <button
                  className="tap-target shrink-0 text-[11px] text-[var(--text-3)] hover:text-[var(--warning)] active:text-[var(--warning)]"
                  disabled={busy}
                  onClick={() => void handleRemove(g)}
                >
                  remove
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
