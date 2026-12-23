import { useEffect, useRef, useState } from 'react';
import { X, Server, ExternalLink, Check, AlertCircle, AtSign, LogOut, User } from 'lucide-react';
import { useHealth, type ProviderId } from '../lib/ai';
import { useAccountStore } from '../stores/accountStore';
import { useSettingsStore } from '../stores/settingsStore';
import { toast } from '../stores/toastStore';
import { confirm } from '../stores/confirmStore';
import { ApiError, checkHandle, claimHandle } from '../lib/shareClient';
import { useIsMobile } from '../hooks/useViewport';
import { BottomSheet } from './BottomSheet';

type Props = {
  open: boolean;
  onClose: () => void;
};

const LABELS: Record<ProviderId, string> = {
  openai: 'OpenAI · gpt-image-1',
  fal: 'fal.ai · FLUX.1 schnell',
  placeholder: 'Placeholder · solid swatches',
};

/** Confirm-guarded sign out — one stray tap must never dump the session. */
async function confirmSignOut() {
  const ok = await confirm({
    title: 'sign out?',
    message:
      'your drafts and pieces are saved to your account — sign back in anytime to pick up where you left off.',
    confirmLabel: 'sign out',
  });
  if (ok) useAccountStore.getState().signOut();
}

/**
 * Settings surface: @handle claim, display name, AI provider health, sign out.
 * Desktop: centered dialog. Mobile: 85dvh BottomSheet (same content, thumb
 * reach + back-gesture + drag-dismiss for free). Renders nothing unless
 * `open`.
 * @category overlays
 */
export function SettingsModal({ open, onClose }: Props) {
  const isMobile = useIsMobile();
  const { health, error } = useHealth();
  const displayName = useSettingsStore((s) => s.displayName);
  const setDisplayName = useSettingsStore((s) => s.setDisplayName);
  const [draftName, setDraftName] = useState(displayName);

  // Reset draft whenever the modal opens.
  useEffect(() => {
    if (open) setDraftName(displayName);
  }, [open, displayName]);

  // Escape to close.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const realProviders = (health?.providers ?? []).filter((p) => p !== 'placeholder');
  const hasReal = realProviders.length > 0;

  const body = (
    <div className="flex flex-col gap-5 p-4">
          <HandleSection />

          <section className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <User size={13} strokeWidth={1.6} className="text-[var(--text-2)]" />
              <label htmlFor="display-name" className="eyebrow">
                display name
              </label>
            </div>
            <div className="flex items-center gap-2">
              <input
                id="display-name"
                className="input flex-1 text-sm"
                placeholder="e.g. sam — shown in discover catalog"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onBlur={() => {
                  if (draftName !== displayName) setDisplayName(draftName);
                }}
                maxLength={32}
              />
              {draftName !== displayName && (
                <button
                  className="btn"
                  onClick={() => setDisplayName(draftName)}
                >
                  save
                </button>
              )}
            </div>
            <p className="text-[10px] leading-relaxed text-[var(--text-3)]">
              snapshot at generation time — renaming yourself later won't
              rewrite older pieces. blank = anonymous.
            </p>
          </section>

          <section className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <Server size={13} strokeWidth={1.6} className="text-[var(--text-2)]" />
              <span className="eyebrow">ai providers</span>
            </div>

            {!health && !error && (
              <p className="text-xs text-[var(--text-2)]">checking server…</p>
            )}

            {error && (
              <p className="inline-flex items-center gap-1.5 text-xs text-[var(--warning)]">
                <AlertCircle size={12} strokeWidth={1.6} />
                local api unreachable — server not running?
              </p>
            )}

            {health && (
              <ul className="flex flex-col gap-1.5">
                {(['openai', 'fal', 'placeholder'] as ProviderId[]).map((p) => {
                  const enabled = health.providers.includes(p);
                  const isDefault = health.defaultProvider === p;
                  return (
                    <li
                      key={p}
                      className={
                        'flex items-center justify-between rounded-md border px-3 py-2 ' +
                        (enabled
                          ? 'border-[var(--border-strong)] bg-[var(--bg-3)]'
                          : 'border-[var(--border)] bg-[var(--bg-2)] opacity-60')
                      }
                    >
                      <div className="flex flex-col">
                        <span className="text-xs text-[var(--text-0)]">{LABELS[p]}</span>
                        <span className="text-[10px] text-[var(--text-3)]">
                          {p === 'openai' && 'env: OPENAI_API_KEY'}
                          {p === 'fal' && 'env: FAL_KEY'}
                          {p === 'placeholder' && 'no key required'}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-[10px]">
                        {isDefault && (
                          <span className="chip chip-accent text-[10px]">default</span>
                        )}
                        {enabled ? (
                          <Check
                            size={13}
                            strokeWidth={1.8}
                            className="text-[var(--success)]"
                          />
                        ) : (
                          <span className="text-[var(--text-3)]">off</span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {!hasReal && health && (
            <section className="rounded-md border border-[var(--border)] bg-[var(--bg-1)] p-3">
              <div className="eyebrow mb-1.5">enable a real provider</div>
              <p className="mb-2 text-[11px] leading-relaxed text-[var(--text-2)]">
                add a key to <code className="numeric text-[var(--text-1)]">app/.env</code> and restart{' '}
                <code className="numeric text-[var(--text-1)]">npm run dev</code>:
              </p>
              <pre className="numeric overflow-x-auto rounded-md border border-[var(--border)] bg-[var(--bg-0)] p-2 text-[11px] leading-relaxed text-[var(--text-1)]">
{`OPENAI_API_KEY=sk-…
FAL_KEY=…`}
              </pre>
              <div className="mt-2 flex items-center gap-3 text-[10px] text-[var(--text-3)]">
                <a
                  href="https://platform.openai.com/api-keys"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 hover:text-[var(--text-1)]"
                >
                  get openai key
                  <ExternalLink size={10} strokeWidth={1.6} />
                </a>
                <a
                  href="https://fal.ai/dashboard"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 hover:text-[var(--text-1)]"
                >
                  get fal key
                  <ExternalLink size={10} strokeWidth={1.6} />
                </a>
              </div>
            </section>
          )}

      <p className="text-[10px] leading-relaxed text-[var(--text-3)]">
        keys live in the server's <code className="numeric">.env</code> — never shipped to the browser, never leaves your machine except for the upstream provider call itself.
      </p>
    </div>
  );

  const footer = (
    <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border)] px-4 py-3">
      <button
        type="button"
        className="btn"
        onClick={() => void confirmSignOut()}
        title="sign out of your account"
      >
        <LogOut size={13} strokeWidth={1.6} />
        sign out
      </button>
      <button type="button" onClick={onClose} className="btn">
        close
      </button>
    </footer>
  );

  // Mobile: the shared BottomSheet at ~85dvh — body scrolls, footer pinned.
  if (isMobile) {
    return (
      <BottomSheet open={open} onClose={onClose} label="settings" title="settings" height="tall">
        <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
        {footer}
      </BottomSheet>
    );
  }

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-[460px] max-w-[92vw] rounded-lg border border-[var(--border)] bg-[var(--bg-2)] shadow-[0_12px_40px_rgba(0,0,0,0.6)]"
        role="dialog"
        aria-modal="true"
        aria-label="settings"
      >
        <header className="flex h-11 items-center justify-between border-b border-[var(--border)] px-4">
          <h2 className="text-sm font-medium tracking-tightish text-[var(--text-0)]">
            settings
          </h2>
          <button
            onClick={onClose}
            aria-label="close"
            className="rounded-md p-1 text-[var(--text-2)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]"
          >
            <X size={14} strokeWidth={1.6} />
          </button>
        </header>
        {body}
        {footer}
      </div>
    </div>
  );
}

// --- handle (public @name for sharing) ---------------------------------------

// Client-side mirror of the server's HANDLE_RE — used only to short-circuit
// the availability probe on obviously-invalid input, never as the authority.
const HANDLE_RE = /^[a-z0-9-]{3,20}$/;

type Availability =
  | { kind: 'idle' }
  | { kind: 'invalid' }
  | { kind: 'checking' }
  | { kind: 'available' }
  | { kind: 'taken'; handle: string };

/**
 * Claim / rename the account's @handle — the public name others type to share
 * a draft with you. Unclaimed: input + live availability + "claim". Claimed:
 * the handle + a "change" flow (1 rename per 30 days; the server's cooldown
 * 403 is surfaced with the days remaining).
 */
function HandleSection() {
  const handle = useAccountStore((s) => s.handle);
  const setHandle = useAccountStore((s) => s.setHandle);
  const [editing, setEditing] = useState(false);
  const [input, setInput] = useState('');
  const [avail, setAvail] = useState<Availability>({ kind: 'idle' });
  const [claimErr, setClaimErr] = useState<string | null>(null);
  const [claiming, setClaiming] = useState(false);
  const debounceRef = useRef<number | null>(null);

  const showForm = !handle || editing;

  // Debounced live availability while typing (valid inputs only — invalid
  // ones get the format hint without a server round-trip).
  useEffect(() => {
    if (!showForm) return;
    setClaimErr(null);
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    const h = input.trim();
    if (!h) {
      setAvail({ kind: 'idle' });
      return;
    }
    if (!HANDLE_RE.test(h)) {
      setAvail({ kind: 'invalid' });
      return;
    }
    setAvail({ kind: 'checking' });
    debounceRef.current = window.setTimeout(() => {
      void checkHandle(h)
        .then((r) => {
          setAvail(
            r.valid && r.available
              ? { kind: 'available' }
              : r.reason === 'invalid'
                ? { kind: 'invalid' }
                : { kind: 'taken', handle: h },
          );
        })
        .catch(() => setAvail({ kind: 'idle' }));
    }, 300);
    return () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
    };
  }, [input, showForm]);

  const claim = async () => {
    const h = input.trim();
    if (!HANDLE_RE.test(h) || claiming) return;
    setClaiming(true);
    setClaimErr(null);
    try {
      const res = await claimHandle(h);
      setHandle(res.handle);
      setEditing(false);
      setInput('');
      setAvail({ kind: 'idle' });
      toast.success(`you're @${res.handle}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.retryAfterDays != null) {
        setClaimErr(`you can change it again in ${err.retryAfterDays} days`);
      } else if (err instanceof ApiError && err.status === 409) {
        setClaimErr(`@${h} is taken`);
      } else if (err instanceof ApiError && err.status === 400) {
        setClaimErr('letters, numbers, and dashes only (3–20)');
      } else {
        setClaimErr('claim failed — try again');
      }
    } finally {
      setClaiming(false);
    }
  };

  const statusLine =
    claimErr ??
    (avail.kind === 'invalid'
      ? 'letters, numbers, and dashes only (3–20)'
      : avail.kind === 'checking'
        ? 'checking…'
        : avail.kind === 'available'
          ? 'available'
          : avail.kind === 'taken'
            ? `@${avail.handle} is taken`
            : null);

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <AtSign size={13} strokeWidth={1.6} className="text-[var(--text-2)]" />
        <label htmlFor="handle-input" className="eyebrow">
          handle
        </label>
      </div>

      {!showForm && (
        <div className="flex items-center gap-2">
          <span className="text-sm text-[var(--text-0)]" data-testid="handle-current">
            @{handle}
          </span>
          <button className="btn" onClick={() => setEditing(true)}>
            change
          </button>
        </div>
      )}

      {showForm && (
        <>
          <div className="flex items-center gap-2">
            <div className="flex flex-1 items-center rounded-md border border-[var(--border)] bg-[var(--bg-1)] focus-within:border-[var(--border-strong)]">
              <span className="pl-2.5 text-sm text-[var(--text-3)]">@</span>
              <input
                id="handle-input"
                className="h-9 w-full bg-transparent px-1.5 text-sm text-[var(--text-0)] outline-none placeholder:text-[var(--text-3)]"
                placeholder="pick a handle"
                data-testid="handle-input"
                value={input}
                onChange={(e) =>
                  setInput(e.target.value.toLowerCase().replace(/^@/, ''))
                }
                maxLength={20}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
              />
            </div>
            <button
              className="btn"
              onClick={() => void claim()}
              disabled={avail.kind !== 'available' || claiming}
              data-testid="handle-claim"
            >
              claim
            </button>
            {handle && (
              <button
                className="btn"
                onClick={() => {
                  setEditing(false);
                  setInput('');
                  setClaimErr(null);
                }}
              >
                cancel
              </button>
            )}
          </div>
          {statusLine && (
            <p
              className={
                'text-[10px] leading-relaxed ' +
                (avail.kind === 'available' && !claimErr
                  ? 'text-[var(--success)]'
                  : claimErr || avail.kind === 'taken' || avail.kind === 'invalid'
                    ? 'text-[var(--warning)]'
                    : 'text-[var(--text-3)]')
              }
              data-testid="handle-status"
            >
              {statusLine}
            </p>
          )}
          <p className="text-[10px] leading-relaxed text-[var(--text-3)]">
            {handle
              ? 'you can change your handle once every 30 days'
              : 'your public name for sharing — others type it to share a draft with you.'}
          </p>
        </>
      )}
    </section>
  );
}
