import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { Check, ChevronDown, Copy, MoreHorizontal, Pencil, Plus, Share2, Trash2, X } from 'lucide-react';
import {
  useDraftsStore,
  MAX_DRAFTS,
  type Draft,
  type SharedDraftRef,
} from '../stores/draftsStore';
import { useAccountStore } from '../stores/accountStore';
import { useIsMobile } from '../hooks/useViewport';
import { navigate } from '../lib/router';
import { toast } from '../stores/toastStore';
import { confirm } from '../stores/confirmStore';
import { leaveShare } from '../lib/shareClient';
import { refreshSharesIn } from '../lib/collabSync';
import { uniqueDraftName } from '../lib/projectIO';
import { ShareDraftModal } from './ShareDraftModal';
import { BottomSheet } from './BottomSheet';
import type { Side } from '../lib/types';

// The header's draft switcher — replaces the static "{side} sleeve" label.
// One component, two presentations: the ExportMenu-style anchored dropdown on
// desktop, the PieceSheet-style bottom sheet on mobile (44px rows, safe-area).
// Open state lives in a tiny module store (not component state) so the mobile
// overflow menu's "drafts" row can open the same sheet without prop plumbing.

type DraftMenuUi = { open: boolean; setOpen: (open: boolean) => void };
const useDraftMenuUi = create<DraftMenuUi>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
}));

/** Imperative opener for callers outside the header (mobile overflow menu). */
export function openDraftMenu(): void {
  useDraftMenuUi.getState().setOpen(true);
}

/** "just now" / "3m ago" / "2h ago" / "5d ago" — coarse on purpose; the menu
 *  re-renders on every open so per-minute precision is plenty. */
function relTime(ts: number): string {
  const mins = Math.floor(Math.max(0, Date.now() - ts) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Header draft switcher: active-draft trigger plus a dropdown (desktop) or
 * bottom sheet (mobile) listing own and shared drafts with rename, duplicate,
 * share, and delete actions.
 * @category chrome
 */
export function DraftMenu() {
  const isMobile = useIsMobile();
  const open = useDraftMenuUi((s) => s.open);
  const setOpen = useDraftMenuUi((s) => s.setOpen);

  const drafts = useDraftsStore((s) => s.drafts);
  const draftOrder = useDraftsStore((s) => s.draftOrder);
  const activeDraftId = useDraftsStore((s) => s.activeDraftId);
  const sharedWithMe = useDraftsStore((s) => s.sharedWithMe);
  const foreignActive = useDraftsStore((s) => s.foreignActive);
  const handle = useAccountStore((s) => s.handle);

  // Which draft's ⋯ actions are expanded / being renamed / being shared.
  const [actionsFor, setActionsFor] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [shareDraftId, setShareDraftId] = useState<string | null>(null);
  const [newOpen, setNewOpen] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);

  // Active label: an own draft's name, a shared draft's name, or a safe
  // fallback while hydration settles.
  // foreignActive (not id lookup) discriminates own vs shared: the owner's
  // draftId can collide with the grantee's own deterministic 'draft_main', so
  // drafts[activeDraftId] can hit an OWN draft while a share is open.
  const activeOwn = !foreignActive && activeDraftId ? drafts[activeDraftId] : undefined;
  const activeShared = foreignActive ?? undefined;
  const label = activeOwn?.name ?? activeShared?.draftName ?? 'drafts';

  const close = () => {
    setOpen(false);
    setActionsFor(null);
    setRenamingId(null);
  };

  // Desktop dropdown dismissal (ExportMenu pattern): click-outside + Escape.
  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (isMobile) return; // the sheet has its own backdrop
      if (!rootRef.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isMobile]);

  const activate = (id: string) => {
    useDraftsStore.getState().setActiveDraft(id);
    close();
  };

  const startRename = (d: Draft) => {
    setRenamingId(d.id);
    setRenameValue(d.name);
    setActionsFor(null);
  };
  const commitRename = () => {
    if (renamingId && renameValue.trim()) {
      useDraftsStore.getState().renameDraft(renamingId, renameValue);
    }
    setRenamingId(null);
  };

  const handleDuplicate = (d: Draft) => {
    const s = useDraftsStore.getState();
    const copyId = s.duplicateDraft(d.id);
    if (!copyId) return; // cap hit — duplicateDraft already toasted
    s.setActiveDraft(copyId);
    toast.action('success', `forked to "${d.name} copy"`, 'open', () => {
      useDraftsStore.getState().setActiveDraft(copyId);
      navigate('studio');
    });
    close();
  };

  const handleDelete = async (d: Draft) => {
    const ok = await confirm({
      title: `delete "${d.name}"?`,
      message:
        'its placed pieces, measurements, and session plan go with it. your pieces library is shared across drafts and stays. this cannot be undone.',
      confirmLabel: 'delete',
    });
    if (ok) useDraftsStore.getState().deleteDraft(d.id);
    setActionsFor(null);
  };

  const openShared = (ref: SharedDraftRef) => {
    // Opening someone else's draft goes through the collab channel.
    const s = useDraftsStore.getState() as unknown as {
      openShared?: (ref: SharedDraftRef) => void;
    };
    s.openShared?.(ref);
    close();
  };

  const dismissTombstone = async (ref: SharedDraftRef) => {
    try {
      await leaveShare(ref.ownerHandle, ref.draftId);
    } catch {
      // Best-effort — a failed dismiss reappears on the next shares poll.
    }
    const s = useDraftsStore.getState();
    s.setSharedWithMe(
      s.sharedWithMe.filter(
        (r) => !(r.ownerHandle === ref.ownerHandle && r.draftId === ref.draftId),
      ),
    );
  };

  const canDelete = draftOrder.length > 1;
  const atCap = draftOrder.length >= MAX_DRAFTS;

  const rowActions = (d: Draft) => (
    <div className="flex flex-wrap items-center gap-1 px-3 pb-2">
      <button
        role="menuitem"
        className="chip chip-action hover:border-[var(--border-strong)]"
        onClick={() => startRename(d)}
      >
        <Pencil size={11} strokeWidth={1.6} />
        rename
      </button>
      <button
        role="menuitem"
        className="chip chip-action hover:border-[var(--border-strong)]"
        onClick={() => handleDuplicate(d)}
        disabled={atCap}
        title={atCap ? 'draft limit reached' : undefined}
      >
        <Copy size={11} strokeWidth={1.6} />
        duplicate
      </button>
      <button
        role="menuitem"
        className="chip chip-action hover:border-[var(--border-strong)] disabled:opacity-50"
        onClick={() => {
          setShareDraftId(d.id);
          setActionsFor(null);
        }}
        disabled={!handle}
        title={!handle ? 'claim a handle in settings first' : undefined}
      >
        <Share2 size={11} strokeWidth={1.6} />
        share…
      </button>
      <button
        role="menuitem"
        className="chip chip-action text-[var(--warning)] hover:border-[var(--warning)] disabled:opacity-50"
        onClick={() => void handleDelete(d)}
        disabled={!canDelete}
        title={!canDelete ? 'you need at least one draft' : undefined}
      >
        <Trash2 size={11} strokeWidth={1.6} />
        delete
      </button>
    </div>
  );

  const draftRow = (d: Draft) => {
    const active = !foreignActive && d.id === activeDraftId;
    const renaming = renamingId === d.id;
    return (
      <div key={d.id} className="flex flex-col">
        <div className="flex items-center gap-1 pr-1">
          {renaming ? (
            <input
              type="text"
              autoFocus
              className="input mx-2 my-1 flex-1"
              aria-label={`rename draft ${d.name}`}
              data-testid="draft-rename-input"
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitRename();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setRenamingId(null);
                }
              }}
              onBlur={commitRename}
            />
          ) : (
            <button
              role="menuitem"
              data-testid={`draft-row-${d.id}`}
              onClick={() => activate(d.id)}
              className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-3 text-left hover:bg-[var(--bg-3)] active:bg-[var(--bg-3)]"
            >
              <span className="flex min-w-0 flex-col">
                <span className="flex items-center gap-1.5">
                  <span
                    className={
                      'truncate text-[13px] ' +
                      (active ? 'text-[var(--text-0)]' : 'text-[var(--text-1)]')
                    }
                  >
                    {d.name}
                  </span>
                  <span className="chip h-4 shrink-0 px-1 text-[9px]">{d.arm.side}</span>
                </span>
                <span className="truncate text-[10px] text-[var(--text-3)]">
                  {d.design.layers.length}{' '}
                  {d.design.layers.length === 1 ? 'piece' : 'pieces'} · edited{' '}
                  {relTime(d.updatedAt)}
                </span>
              </span>
              {active && (
                <Check
                  size={13}
                  strokeWidth={1.8}
                  className="ml-auto shrink-0 text-[var(--accent)]"
                />
              )}
            </button>
          )}
          {!renaming && (
            <button
              aria-label={`draft actions for ${d.name}`}
              aria-expanded={actionsFor === d.id}
              onClick={() => setActionsFor((v) => (v === d.id ? null : d.id))}
              className="flex h-11 w-9 shrink-0 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)] active:bg-[var(--bg-3)] active:text-[var(--text-0)]"
            >
              <MoreHorizontal size={14} strokeWidth={1.6} />
            </button>
          )}
        </div>
        {actionsFor === d.id && rowActions(d)}
      </div>
    );
  };

  const sharedRow = (ref: SharedDraftRef) => {
    if (ref.tombstone) {
      return (
        <div
          key={`${ref.ownerHandle}/${ref.draftId}`}
          className="flex h-11 items-center gap-2 rounded-md px-3"
        >
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-[13px] text-[var(--text-3)] line-through">
              {ref.draftName}
            </span>
            <span className="truncate text-[10px] text-[var(--text-3)]">
              removed by @{ref.ownerHandle}
            </span>
          </span>
          <button
            aria-label={`dismiss removed draft ${ref.draftName}`}
            onClick={() => void dismissTombstone(ref)}
            className="tap-target ml-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[var(--text-3)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)] active:bg-[var(--bg-3)] active:text-[var(--text-0)]"
          >
            <X size={13} strokeWidth={1.6} />
          </button>
        </div>
      );
    }
    const active =
      !!foreignActive &&
      foreignActive.ownerHandle === ref.ownerHandle &&
      foreignActive.draftId === ref.draftId;
    return (
      <button
        key={`${ref.ownerHandle}/${ref.draftId}`}
        role="menuitem"
        onClick={() => openShared(ref)}
        className="flex h-11 w-full items-center gap-2 rounded-md px-3 text-left hover:bg-[var(--bg-3)] active:bg-[var(--bg-3)]"
      >
        <span className="flex min-w-0 flex-col">
          <span
            className={
              'truncate text-[13px] ' +
              (active ? 'text-[var(--text-0)]' : 'text-[var(--text-1)]')
            }
          >
            {ref.draftName}
          </span>
          <span className="truncate text-[10px] text-[var(--text-3)]">
            by @{ref.ownerHandle} · {ref.role === 'edit' ? 'can edit' : 'view only'}
          </span>
        </span>
        {active && (
          <Check size={13} strokeWidth={1.8} className="ml-auto shrink-0 text-[var(--accent)]" />
        )}
      </button>
    );
  };

  const menuBody = (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto py-1" role="menu" aria-label="drafts">
        <div className="eyebrow px-3 pb-1 pt-2">drafts</div>
        {draftOrder.map((id) => (drafts[id] ? draftRow(drafts[id]) : null))}
        {sharedWithMe.length > 0 && (
          <>
            <div className="eyebrow border-t border-[var(--border)] px-3 pb-1 pt-2">
              shared with you
            </div>
            {sharedWithMe.map(sharedRow)}
          </>
        )}
      </div>
      <div className="shrink-0 border-t border-[var(--border)] p-1">
        <button
          data-testid="draft-new"
          onClick={() => setNewOpen(true)}
          disabled={atCap}
          title={atCap ? 'draft limit reached' : undefined}
          className="flex h-11 w-full items-center gap-2 rounded-md px-3 text-left text-[13px] text-[var(--text-1)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)] active:bg-[var(--bg-3)] active:text-[var(--text-0)] disabled:opacity-50"
        >
          <Plus size={13} strokeWidth={1.8} />
          new draft
        </button>
      </div>
    </>
  );

  const shareDraft = shareDraftId ? drafts[shareDraftId] : undefined;

  return (
    <div className={isMobile ? undefined : 'relative'} ref={rootRef}>
      <button
        data-testid="draft-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (open) close();
          else {
            setOpen(true);
            // Surface newly-received shares without waiting for the 30s poll.
            void refreshSharesIn();
          }
        }}
        className="tap-target flex min-w-0 items-center gap-1 text-sm text-text-1 hover:text-[var(--text-0)] active:text-[var(--text-0)]"
        title="switch draft"
      >
        <span className="truncate max-w-[40vw] sm:max-w-[28ch]">{label}</span>
        <ChevronDown size={12} strokeWidth={1.6} className="shrink-0 text-[var(--text-3)]" />
      </button>

      {open && !isMobile && (
        <div className="absolute left-0 top-full z-50 mt-1 flex max-h-[70vh] w-72 flex-col overflow-hidden rounded-md border border-[var(--border)] bg-[var(--bg-2)] text-xs shadow-lg">
          {menuBody}
        </div>
      )}

      {isMobile && (
        <BottomSheet open={open} onClose={close} label="drafts">
          {menuBody}
        </BottomSheet>
      )}

      {newOpen && (
        <NewDraftDialog
          onClose={() => setNewOpen(false)}
          onCreated={() => {
            setNewOpen(false);
            close();
          }}
        />
      )}

      {shareDraft && (
        <ShareDraftModal draft={shareDraft} onClose={() => setShareDraftId(null)} />
      )}
    </div>
  );
}

/**
 * Small "+ new draft" dialog: name (prefilled "{side} sleeve", '#2'-suffixed
 * when taken), a side pill-group (the Measurements radiogroup pattern), and
 * the shared-library reassurance line.
 */
function NewDraftDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: () => void;
}) {
  const drafts = useDraftsStore((s) => s.drafts);
  const activeDraftId = useDraftsStore((s) => s.activeDraftId);
  const [side, setSide] = useState<Side>(
    (activeDraftId && drafts[activeDraftId]?.arm.side) || 'left',
  );
  const defaultName = useMemo(() => uniqueDraftName(`${side} sleeve`, drafts), [side, drafts]);
  const [name, setName] = useState(defaultName);
  // Track whether the user has typed a custom name; until then the prefill
  // follows the side toggle ("left sleeve" ↔ "right sleeve #2").
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (!touched) setName(defaultName);
  }, [defaultName, touched]);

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

  const createIt = () => {
    const s = useDraftsStore.getState();
    const id = s.createDraft({ name, side });
    if (!id) return; // cap hit — createDraft already toasted
    s.setActiveDraft(id);
    onCreated();
  };

  return (
    <div
      className="fixed inset-0 z-[140] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="w-[360px] max-w-[92vw] rounded-lg border border-[var(--border)] bg-[var(--bg-2)] p-4 shadow-[0_12px_40px_rgba(0,0,0,0.6)]"
        role="dialog"
        aria-modal="true"
        aria-label="new draft"
      >
        <h2 className="mb-3 text-sm font-medium tracking-tightish text-[var(--text-0)]">
          new draft
        </h2>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            createIt();
          }}
        >
          <input
            type="text"
            autoFocus
            className="input"
            aria-label="draft name"
            data-testid="draft-new-name"
            value={name}
            onChange={(e) => {
              setTouched(true);
              setName(e.target.value);
            }}
            maxLength={60}
          />
          <div className="pill-group self-start" role="radiogroup" aria-label="arm side">
            {(['left', 'right'] as const).map((s) => (
              <button key={s} type="button" aria-pressed={side === s} onClick={() => setSide(s)}>
                {s} arm
              </button>
            ))}
          </div>
          <p className="text-[10px] leading-relaxed text-[var(--text-3)]">
            your pieces library is shared across drafts.
          </p>
          <div className="flex items-center justify-end gap-2">
            <button type="button" className="btn" onClick={onClose}>
              cancel
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!name.trim()}
              data-testid="draft-new-create"
            >
              create
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
