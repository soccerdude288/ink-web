import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useRoute, navigate, openCreatePanel } from '../lib/router';
import { useStudioViewStore } from '../stores/studioViewStore';
import { useIsMobile } from '../hooks/useViewport';
import { MobileBottomNav } from './MobileBottomNav';
import { SettingsModal } from './SettingsModal';
import { DraftMenu, openDraftMenu } from './DraftMenu';
import { useAccountStore } from '../stores/accountStore';
import { useArmStore } from '../stores/armStore';
import { useDraftsStore } from '../stores/draftsStore';
import { useSyncStatus } from '../stores/syncStatus';
import { initCollab } from '../lib/collabSync';
import {
  CalendarDays,
  Camera,
  Download,
  FileStack,
  Layers,
  Library,
  Lock,
  MoreHorizontal,
  Plus,
  Printer,
  Ruler,
  Settings,
  Upload,
  Users,
} from 'lucide-react';
import { exportProject, importProject } from '../lib/projectIO';
import { ReferenceSheetModal } from './ReferenceSheetModal';
import { toast } from '../stores/toastStore';
import { confirm } from '../stores/confirmStore';
import { BottomSheet } from './BottomSheet';
import { Toaster } from './Toaster';
import { ConfirmHost } from './ConfirmHost';
import { RefineThreadHost } from './RefineThreadHost';
import { AssistantHost } from './AssistantHost';
import { RunChip } from './RunChip';

type NavItem = {
  key: string;
  label: string;
  route: Parameters<typeof navigate>[0];
  icon: ReactNode;
};

// Primary nav is the 4-destination IA: studio (home), pieces (create+browse,
// merged flash/library), discover, sessions. Measurements and capture moved to
// the header chip / overflow menu — they're setup tools, not destinations.
const NAV: NavItem[] = [
  { key: 'studio', label: 'studio', route: 'studio', icon: <Layers size={13} strokeWidth={1.6} /> },
  { key: 'pieces', label: 'pieces', route: 'pieces', icon: <Library size={13} strokeWidth={1.6} /> },
  { key: 'discover', label: 'discover', route: 'discover', icon: <Users size={13} strokeWidth={1.6} /> },
  { key: 'sessions', label: 'sessions', route: 'sessions', icon: <CalendarDays size={13} strokeWidth={1.6} /> },
];

/**
 * App chrome: header (logo, draft switcher, nav, settings, export, new piece),
 * main content slot, mobile bottom nav — and mounts the global overlay hosts
 * (toasts, confirms, settings, reference sheet, assistant, refine). Wrap any
 * screen in it.
 * @category chrome
 */
export function AppShell({ children }: { children: ReactNode }) {
  const route = useRoute();
  const isMobile = useIsMobile();
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Reference-sheet preview modal — opened from the export menu (desktop) or
  // the overflow menu (mobile). Replaces the old print-directly flow.
  const [refSheetOpen, setRefSheetOpen] = useState(false);
  // The units chip used to be a hardcoded "cm" that contradicted the cm/in
  // toggle the moment a user switched to inches. Reflect the actual setting.
  const units = useArmStore((s) => s.arm.units);
  // A draft someone shared with us is open: the export/import/reference-sheet
  // entries hide (they're draft-scoped and this draft isn't ours to file
  // around), and the sync indicator reads the collab channel instead.
  const foreignActive = useDraftsStore((s) => s.foreignActive);

  // Wire the collab client (foreign-draft sink + shares list + channel). The
  // shell only mounts once AuthGate has hydrated and ensured an active draft,
  // so this is exactly the "AuthGate-ready" moment the shares pull needs.
  useEffect(() => initCollab(), []);

  return (
    <div
      className="flex h-full flex-col bg-[var(--bg-1)] text-[var(--text-0)]"
      style={{
        // Notched phones in landscape: keep shell content out of the sensor
        // housing / home-indicator gutters.
        paddingLeft: 'env(safe-area-inset-left, 0px)',
        paddingRight: 'env(safe-area-inset-right, 0px)',
      }}
    >
      <header
        className="hairline flex shrink-0 items-center gap-3 px-3 no-select"
        style={{
          // 44px header + the iOS status-bar notch when running standalone /
          // full-bleed; env() collapses to 0 on desktop browsers.
          height: 'calc(44px + env(safe-area-inset-top, 0px))',
          paddingTop: 'env(safe-area-inset-top, 0px)',
        }}
      >
        <button
          onClick={() => navigate('studio')}
          className="flex items-center gap-2 px-1"
          aria-label="ink home"
        >
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-[var(--accent)]" />
          <span className="text-md font-medium tracking-tightish">ink.</span>
        </button>
        <span className="text-text-2 text-xs hidden sm:inline">/</span>
        {/* The static "{side} sleeve" label became the draft switcher — the
            active draft's name is the header identity now. */}
        <DraftMenu />

        {/* Desktop nav */}
        {!isMobile && (
          <nav className="ml-6 flex items-center gap-1">
            {NAV.map((n) => (
              <button
                key={n.key}
                onClick={() => navigate(n.route)}
                className={
                  'flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors ' +
                  (route.name === n.key
                    ? 'bg-[var(--bg-3)] text-[var(--text-0)]'
                    : 'text-[var(--text-2)] hover:text-[var(--text-0)]')
                }
              >
                {n.icon}
                {n.label}
              </button>
            ))}
          </nav>
        )}

        <div className="ml-auto flex items-center gap-2">
          {!isMobile ? (
            <>
              <LastEditorChip />
              <SyncIndicator />
              {/* Measurements left the primary nav, so the units chip doubles
                  as its doorway — it's the same "my arm" mental bucket. */}
              <button
                className="chip numeric hover:border-[var(--border-strong)] hover:text-[var(--text-0)]"
                title="arm measurements & units"
                onClick={() => navigate('measurements')}
              >
                {units}
              </button>
              <button
                aria-label="settings"
                onClick={() => setSettingsOpen(true)}
                className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--bg-2)] text-[var(--text-1)] hover:text-[var(--text-0)] hover:border-[var(--border-strong)]"
              >
                <Settings size={13} strokeWidth={1.6} />
              </button>
              {/* Export / import / reference sheet are OWN-draft file actions —
                  hidden while a shared draft is open. */}
              {!foreignActive && <ExportMenu onReferenceSheet={() => setRefSheetOpen(true)} />}
              {foreignActive?.role !== 'view' && (
                <button
                  className="btn btn-primary"
                  // Route-aware (stage 3): on the studio, open the in-place
                  // add flow (desktop modal) instead of hash-navigating away
                  // from the live arm; everywhere else keeps the pieces
                  // create-panel deep link.
                  onClick={() =>
                    route.name === 'studio'
                      ? useStudioViewStore.getState().requestAdd({ tab: 'create' })
                      : openCreatePanel()
                  }
                >
                  <Plus size={13} strokeWidth={1.8} />
                  new piece
                </button>
              )}
            </>
          ) : (
            <>
              <MobileSyncWarning />
              <MobileOverflowMenu
                hideFileActions={!!foreignActive}
                onOpenSettings={() => setSettingsOpen(true)}
                onReferenceSheet={() => setRefSheetOpen(true)}
                onExport={async () => {
                  try {
                    await exportProject();
                  } catch (err) {
                    toast.error(`Export failed: ${(err as Error).message}`);
                  }
                }}
              />
            </>
          )}
        </div>
      </header>

      <main className="flex-1 min-h-0 overflow-hidden">
        {children}
      </main>

      {/* Background-generation status chip (genJobsStore). On mobile it sits
          in-flow directly above the bottom nav; on desktop it floats
          bottom-right. Renders nothing while no job needs attention. */}
      <RunChip />
      {isMobile && <MobileBottomNav route={route.name} />}

      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <ReferenceSheetModal open={refSheetOpen} onClose={() => setRefSheetOpen(false)} />
      <Toaster />
      <ConfirmHost />
      <RefineThreadHost />
      <AssistantHost />
    </div>
  );
}

/** "just now" / "3m ago" / "2h ago" / "5d ago" — coarse on purpose. */
function relTime(ts: number): string {
  const mins = Math.floor(Math.max(0, Date.now() - ts) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/**
 * Attribution chip: "last edit by @handle · Xm ago" whenever the active
 * draft's last editor exists and isn't us — on OWN drafts that means a
 * grantee's edit arrived via the account poll; on a shared draft it's whatever
 * the collab channel last saw. Renders nothing otherwise.
 */
function LastEditorChip() {
  const ownHandle = useAccountStore((s) => s.handle);
  const foreign = useDraftsStore((s) => s.foreignActive);
  const ownDraft = useDraftsStore((s) =>
    s.activeDraftId ? s.drafts[s.activeDraftId] : undefined,
  );
  const collabEditor = useSyncStatus((s) => s.collab.lastEditor);
  const collabUpdatedAt = useSyncStatus((s) => s.collab.remoteUpdatedAt);

  const editor = foreign ? collabEditor : ownDraft?.lastEditedBy;
  const at = foreign ? collabUpdatedAt : ownDraft?.updatedAt;
  if (!editor || editor === ownHandle) return null;
  return (
    <span className="chip" data-testid="last-editor-chip">
      last edit by @{editor}
      {typeof at === 'number' ? ` · ${relTime(at)}` : ''}
    </span>
  );
}

/**
 * Live save indicator, driven by stateSync via the syncStatus store. Replaces
 * the old static "auto-saved" chip so persistence is no longer fully implicit —
 * the user can see saving / saved / error / synced-from-another-device.
 *
 * Channel-aware since collab: while a shared draft is open the collab channel
 * drives it (a static "view only" chip for the view role); own drafts keep
 * the account channel exactly as before.
 */
function SyncIndicator() {
  const accountPhase = useSyncStatus((s) => s.phase);
  const accountMessage = useSyncStatus((s) => s.message);
  const collabPhase = useSyncStatus((s) => s.collab.phase);
  const collabMessage = useSyncStatus((s) => s.collab.message);
  const foreign = useDraftsStore((s) => s.foreignActive);

  if (foreign?.role === 'view') {
    return (
      <span className="chip" data-testid="sync-indicator">
        view only
      </span>
    );
  }

  const phase = foreign ? collabPhase : accountPhase;
  const message = foreign ? collabMessage : accountMessage;
  const label =
    phase === 'saving'
      ? 'saving…'
      : phase === 'error'
        ? message ?? 'save failed'
        : phase === 'conflict'
          ? message ?? 'synced'
          : phase === 'saved'
            ? 'saved'
            : 'auto-saved';
  const dot =
    phase === 'error'
      ? 'bg-[var(--warning)]'
      : phase === 'saving'
        ? 'bg-[var(--text-3)]'
        : 'bg-[var(--success)]';
  return (
    <span className="chip" title={message ?? undefined} data-testid="sync-indicator">
      <span className={'h-1.5 w-1.5 rounded-full ' + dot} />
      {label}
    </span>
  );
}

/**
 * Failure-only sync visibility for mobile (phones rendered ZERO
 * save/sync status — failed saves on cellular were silent). Renders nothing in
 * the healthy phases; when the active channel (collab while a shared draft is
 * open, account otherwise — same choice as SyncIndicator) hits 'error' or
 * 'conflict', a small amber dot appears in the header. Tapping it explains
 * what happened via a toast. Deliberately NOT a steady-state indicator — a
 * permanent "saved" chip is noise at this screen size.
 */
function MobileSyncWarning() {
  const accountPhase = useSyncStatus((s) => s.phase);
  const accountMessage = useSyncStatus((s) => s.message);
  const collabPhase = useSyncStatus((s) => s.collab.phase);
  const collabMessage = useSyncStatus((s) => s.collab.message);
  const foreign = useDraftsStore((s) => s.foreignActive);

  const phase = foreign && foreign.role !== 'view' ? collabPhase : foreign ? 'idle' : accountPhase;
  const message = foreign ? collabMessage : accountMessage;
  if (phase !== 'error' && phase !== 'conflict') return null;

  const explain = () => {
    if (phase === 'error') {
      toast.error(message ?? "your changes aren't reaching the server — check your connection");
    } else {
      toast.info(message ?? 'this draft was updated from another device');
    }
  };
  return (
    <button
      aria-label="sync problem — details"
      data-testid="sync-warning-dot"
      onClick={explain}
      className="tap-target flex h-8 w-8 items-center justify-center rounded-md"
    >
      <span className="h-2.5 w-2.5 rounded-full bg-[var(--warning)]" />
    </button>
  );
}

// --- Export dropdown -------------------------------------------------------
// Hand-rolled menu (no radix dep). Replaces the previous single "export" button
// in the header. Offers the wired-up options only — JSON project export, the
// printable reference sheet, and JSON import (no dead "coming soon" stubs).

type ExportMenuItem = {
  label: string;
  onSelect: () => void;
  active?: boolean;
};

/**
 * Mobile overflow menu replaces the inert ⋯ button. Opens a BottomSheet
 * action sheet with the actions that have no other home on mobile: settings,
 * export JSON, import JSON, sign out. (Desktop keeps its dropdowns — this
 * component only renders on mobile.)
 */
function MobileOverflowMenu({
  hideFileActions = false,
  onOpenSettings,
  onReferenceSheet,
  onExport,
}: {
  /** True while a shared draft is open — export/import/reference sheet are
   *  own-draft file actions and hide. */
  hideFileActions?: boolean;
  onOpenSettings: () => void;
  onReferenceSheet: () => void;
  onExport: () => void;
}) {
  const [open, setOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      await importProject(text);
    } catch (err) {
      toast.error(`Import failed: ${(err as Error).message}`);
    }
  };

  type Row = { icon: ReactNode; label: string; onClick: () => void };
  const rows: Row[] = [
    {
      // Drafts switcher: the header trigger is small on phones, so the
      // overflow menu carries a full-size doorway to the same sheet.
      icon: <FileStack size={14} strokeWidth={1.6} />,
      label: 'drafts',
      onClick: () => {
        setOpen(false);
        openDraftMenu();
      },
    },
    {
      icon: <Settings size={14} strokeWidth={1.6} />,
      label: 'settings',
      onClick: () => {
        setOpen(false);
        onOpenSettings();
      },
    },
    // Measurements + capture left the bottom nav (4-item IA); on mobile the
    // overflow menu is their only home, so they sit above the file actions.
    {
      icon: <Ruler size={14} strokeWidth={1.6} />,
      label: 'arm measurements',
      onClick: () => {
        setOpen(false);
        navigate('measurements');
      },
    },
    {
      icon: <Camera size={14} strokeWidth={1.6} />,
      label: 'capture photo',
      onClick: () => {
        setOpen(false);
        navigate('capture');
      },
    },
    ...(hideFileActions
      ? []
      : [
          {
            icon: <Download size={14} strokeWidth={1.6} />,
            label: 'export json',
            onClick: () => {
              setOpen(false);
              onExport();
            },
          },
          {
            icon: <Upload size={14} strokeWidth={1.6} />,
            label: 'import json',
            onClick: () => {
              // Close the sheet BEFORE the OS file picker opens — otherwise
              // the picker animates over a still-open sheet.
              setOpen(false);
              fileInputRef.current?.click();
            },
          },
          {
            icon: <Printer size={14} strokeWidth={1.6} />,
            label: 'reference sheet',
            onClick: () => {
              setOpen(false);
              onReferenceSheet();
            },
          },
        ]),
    {
      icon: <Lock size={14} strokeWidth={1.6} />,
      label: 'sign out',
      onClick: () => {
        setOpen(false);
        // Guarded: sign-out used to be one uncushioned tap in this menu.
        void confirm({
          title: 'sign out?',
          message:
            'your drafts and pieces are saved to your account — sign back in anytime to pick up where you left off.',
          confirmLabel: 'sign out',
        }).then((ok) => {
          if (ok) useAccountStore.getState().signOut();
        });
      },
    },
  ];

  return (
    <>
      <button
        aria-label="more"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="tap-target flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border)] bg-[var(--bg-2)] text-[var(--text-1)] active:bg-[var(--bg-3)] active:text-[var(--text-0)]"
      >
        <MoreHorizontal size={16} strokeWidth={1.6} />
      </button>
      <BottomSheet open={open} onClose={() => setOpen(false)} label="more actions">
        <div role="menu" className="min-h-0 flex-1 overflow-y-auto py-1">
          {rows.map((r) => (
            <button
              key={r.label}
              role="menuitem"
              onClick={r.onClick}
              className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left text-[13px] text-[var(--text-1)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)] active:bg-[var(--bg-3)] active:text-[var(--text-0)]"
            >
              {r.icon}
              <span>{r.label}</span>
            </button>
          ))}
        </div>
      </BottomSheet>
      <input
        ref={fileInputRef}
        type="file"
        accept="application/json"
        className="hidden"
        onChange={handleImport}
      />
    </>
  );
}

function ExportMenu({ onReferenceSheet }: { onReferenceSheet: () => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const handleImportClick = () => {
    setOpen(false);
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Reset value immediately so re-selecting the same file re-triggers change.
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      await importProject(text);
    } catch (err) {
      toast.error(`Import failed: ${(err as Error).message}`);
    }
  };

  const items: ExportMenuItem[] = [
    {
      // Draft-scoped since projectIO v3 — the file carries the ACTIVE draft
      // plus only the library tiles it references, not the whole account.
      label: 'export draft (json)',
      onSelect: async () => {
        try {
          await exportProject();
        } catch (err) {
          toast.error(`Export failed: ${(err as Error).message}`);
        }
      },
      active: true,
    },
    {
      label: 'printable reference sheet',
      onSelect: onReferenceSheet,
    },
    { label: 'import draft (json)', onSelect: handleImportClick },
  ];

  return (
    <div className="relative" ref={rootRef}>
      <button
        className="btn"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Download size={13} strokeWidth={1.6} />
        export
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-50 mt-1 w-56 overflow-hidden rounded-md border border-[var(--border)] bg-[var(--bg-2)] py-1 text-xs shadow-lg"
        >
          {items.map((it, i) => (
            <button
              key={i}
              role="menuitem"
              onClick={() => {
                if (it.label === 'import draft (json)') return it.onSelect();
                setOpen(false);
                it.onSelect();
              }}
              className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[var(--text-1)] hover:bg-[var(--bg-3)] hover:text-[var(--text-0)]"
            >
              <span>{it.label}</span>
              {it.active && <span className="text-[var(--accent)]">✓</span>}
            </button>
          ))}
        </div>
      )}
      <input
        ref={fileInputRef}
        type="file"
        accept="application/json"
        className="hidden"
        onChange={handleFileChange}
      />
    </div>
  );
}
