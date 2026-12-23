import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Sparkles,
  Plus,
  Loader2,
  AlertCircle,
  X,
  HelpCircle,
  ChevronDown,
} from 'lucide-react';
import { useArmStore } from '../../stores/armStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useIsMobile } from '../../hooks/useViewport';
import { useKeyboardInset } from '../../hooks/useKeyboardInset';
import { useHealth } from '../../lib/ai';
import { buildPrompt, buildLineworkPrompt } from '../../lib/ai/prompt';
import type {
  FlashComposition,
  FlashFill,
  FlashLineWeight,
  FlashSubject,
  FlashTone,
} from '../../lib/ai/types';
import {
  STYLES,
  SUBJECTS,
  SUBJECT_MOTIFS,
  SIZE_PRESETS,
  COMPOSITIONS,
  TONES,
  LINE_WEIGHTS,
  sizePresetByKey,
  sizePresetLabel,
} from '../../lib/ai/flashOptions';
import { humanize } from '../../lib/errorMap';
import { startFlashRun } from '../../lib/ai/flashRun';
import { useGenJobsStore } from '../../stores/genJobsStore';
import {
  useAssistantUiStore,
  resolveIntakeThreadId,
  resolveSleeveThreadId,
} from '../../stores/assistantUiStore';
import { AssistantConversation } from '../../components/AssistantConversation';
import { ChatThreadControls, confirmAndStartNewThread } from '../../components/SleeveChatControls';
import { BottomSheet } from '../../components/BottomSheet';
import {
  normalizeImage,
  REFERENCE_MAX_EDGE,
  UPLOAD_MAX_EDGE,
} from '../../lib/normalizeImage';

// The create side of the merged Pieces screen: a chat lane (the conversational
// assistant, embedded) and a quick form lane (the old Flash prompt builder,
// slimmed to 4 top-level controls + one "advanced" disclosure). Desktop hosts
// it as a 400px left column; mobile as a 92dvh bottom sheet.
//
// Generation runs as a GLOBAL BACKGROUND JOB (stores/genJobsStore.ts +
// lib/ai/flashRun.ts) — not component state. The grid renders skeletons/banner
// off the store, this panel's CTA reads the store's run state (so it can't
// re-arm mid-run after a route bounce), and the run survives both the mobile
// sheet closing and the whole screen unmounting.

export const PALETTE = ['#e7563a', '#6e8fd9', '#4ea672', '#d4a24a', '#b06ad9', '#3aa8c8'];

export type CreateLane = 'chat' | 'form';
export type GenMode = 'text' | 'photo';

/** Imperative open request from the parent (entry cards / deep links):
 *  bump `seq` so re-requesting the same lane still re-applies. `chatMode`
 *  additionally pins the chat lane's piece/sleeve segment (the studio plan
 *  tab's "plan my sleeve" CTA arrives as lane 'chat' + chatMode 'sleeve'). */
export type CreateRequest = {
  lane: CreateLane;
  mode?: GenMode;
  chatMode?: 'piece' | 'sleeve';
  seq: number;
};

// Photo-mode fidelity slider bounds. Default leans high so the linework stays
// faithful to the source photo's shapes.
const STRENGTH_MIN = 0.3;
const STRENGTH_MAX = 0.95;
const STRENGTH_DEFAULT = 0.85;

// Variant counts offered by the segmented control next to the generate button.
// Kept to three honest choices instead of a buried 1–6 stepper.
const VARIANT_CHOICES = [1, 3, 6] as const;

// Rough wall-clock estimate for a text-mode run. Variants generate serially
// (see the top-up loop in runGenerate) at very roughly 40s per image on the
// slow providers — the same claim the in-run banner already makes ("one at a
// time, this takes a few minutes"). A static table, not a promise.
const runEstimate = (n: number) => (n === 1 ? '~40 sec' : `~${Math.round((n * 40) / 60)} min`);

// Shading is DERIVED from style, never fixed. A hardcoded fill sent
// FILL_DESCRIPTOR text that contradicted the style descriptor in the same
// prompt — e.g. Blackwork shipped both "heavy solid-black shapes, no mid-tone
// shading" and "smooth greywash gradient shading, no solid black fills", and
// the model split the difference. Each entry below is the fill whose
// FILL_DESCRIPTOR (lib/ai/prompt.ts) agrees with that style's STYLE_DESCRIPTOR:
// Engraving and Dotwork build their tone from hatching/stippling inside the
// linework, so they take `outline` rather than a greywash wash on top.
const FILL_FOR_STYLE: Record<string, FlashFill> = {
  Japanese: 'outline+greywash',
  'Neo-trad': 'outline+greywash',
  Blackwork: 'solid',
  Engraving: 'outline',
  'Fine line': 'outline+greywash',
  Dotwork: 'outline',
  Realism: 'outline+greywash',
  // American traditional is defined by flat colour inside heavy black; the
  // others follow the same rule as above — tone from hatching/stippling means
  // `outline`, tone from a wash means `outline+greywash`.
  'American traditional': 'color',
  Chicano: 'outline+greywash',
  Ornamental: 'outline',
  Script: 'outline',
  'Trash polka': 'solid',
  Sketch: 'outline',
};
const DEFAULT_FILL: FlashFill = 'outline+greywash';

// The two surviving help popovers — the photo→linework path is the one flow
// that still genuinely confuses people. Everything else is a caption line.
const HELP: Record<string, string> = {
  mode:
    "Text → image generates from your written prompt. Photo → linework takes a real photo you upload and converts it into clean tattoo linework, preserving the photo's shapes (one image per run).",
  strength:
    "How closely the output tracks the source photo. Higher keeps the photo's shapes; lower lets the model restyle more freely. Used by fal img2img; advisory for OpenAI edits (gpt-image-1 has no strength param).",
};

export function CreatePanel({
  open,
  onClose,
  request,
  hosted = false,
  onPlaced,
}: {
  open: boolean;
  onClose: () => void;
  request: CreateRequest | null;
  /** True when re-hosted inside the Studio add sheet/modal (stage 3): render
   *  the content directly — no own BottomSheet/section shell, no close ✕
   *  (the host owns that chrome). Lane pill + internals unchanged; the
   *  Pieces host never passes this and stays byte-identical. */
  hosted?: boolean;
  /** Studio-host awareness for the chat lane's place CTA: when provided, a
   *  placed variant reports its landing angle (null on the back surface)
   *  instead of toasting a "view in studio" navigation. */
  onPlaced?: (angleDeg: number | null) => void;
}) {
  const isMobile = useIsMobile();
  // iOS keyboard height (0 when closed): the sticky generate footer is pinned
  // to the bottom of a fixed 92dvh sheet the keyboard overlays, so translate
  // it up to stay reachable while a form input is focused.
  const keyboardInset = useKeyboardInset();
  const { health } = useHealth();
  // Preset sizes are stored in cm and labelled in the user's units.
  const units = useArmStore((s) => s.arm.units);
  const chatAvailable = !!health?.chat;

  // null = "auto": chat when the server can run it, form otherwise. An explicit
  // segment tap (or an entry-card request) pins the lane.
  const [lane, setLane] = useState<CreateLane | null>(null);
  const effectiveLane: CreateLane = lane ?? (chatAvailable ? 'chat' : 'form');

  // ---- form state (the old Flash prompt builder, preserved) ----
  const [genMode, setGenMode] = useState<GenMode>('text');
  const [style, setStyle] = useState('Fine line');
  const [subject, setSubject] = useState<FlashSubject>('auto');
  const [motifs, setMotifs] = useState<string[]>([]);
  const [composition, setComposition] = useState<FlashComposition>('centered');
  const [tone, setTone] = useState<FlashTone>('neutral');
  // undefined = derive from the style (prompt.ts LINE_WEIGHT_FOR_STYLE).
  const [lineWeight, setLineWeight] = useState<FlashLineWeight | undefined>(undefined);
  const [sizeKey, setSizeKey] = useState<string>('standard');
  const [userPrompt, setUserPrompt] = useState('');
  const [photoSource, setPhotoSource] = useState<{ url: string; blob: Blob } | null>(null);
  const [strength, setStrength] = useState(STRENGTH_DEFAULT);
  // The variant count is STORE state (persisted, default 6 so a full first
  // batch fills the 2-up grid and matches e2e) — not useState. Local state
  // silently reset to the most expensive default whenever this screen
  // remounted (route bounce after a run, Studio-hosted panel), re-arming a
  // user who chose 1 to control spend at "generate 6". The last-used count
  // now survives runs, sheet reopens and remounts.
  const variants = useSettingsStore((s) => s.lastVariantCount);
  const setVariants = useSettingsStore((s) => s.setLastVariantCount);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // Set when picking a composition auto-switched the size preset, so the
  // override is explained right on the size control it changed (which may be
  // scrolled away — composition lives in the collapsed advanced section).
  // Cleared the moment the user picks a size themselves.
  const [sizeSetByComposition, setSizeSetByComposition] = useState<FlashComposition | null>(
    null,
  );
  const photoInputRef = useRef<HTMLInputElement>(null);

  const [refs, setRefs] = useState<Array<{ url: string; blob: Blob }>>([]);
  const [refError, setRefError] = useState<string | null>(null);

  // Route changes unmount this whole screen (App.tsx mounts screens per
  // route) — revoke the preview object URLs on the way out so they stop
  // accumulating across pieces↔studio bounces. The generation run itself is
  // store-owned (genJobsStore) and unaffected by this unmount.
  const objectUrlsRef = useRef<string[]>([]);
  objectUrlsRef.current = [
    ...(photoSource ? [photoSource.url] : []),
    ...refs.map((r) => r.url),
  ];
  useEffect(
    () => () => {
      for (const url of objectUrlsRef.current) URL.revokeObjectURL(url);
    },
    [],
  );

  // Chat lane thread: resolved lazily (resolve creates a thread if needed, so
  // don't touch it until the chat lane actually shows). `chatMode` picks
  // between the single-piece intake conversation and a whole-sleeve planning
  // one — two SEPARATE resumable threads (assistantUiStore's
  // activeIntakeThreadId / activeSleeveThreadId), so flipping back and forth
  // never loses either conversation. Defaults to 'piece': opening the create
  // panel must stay exactly what it's always been unless the user explicitly
  // asks for a sleeve.
  const [chatMode, setChatMode] = useState<'piece' | 'sleeve'>('piece');
  const activeIntakeThreadId = useAssistantUiStore((s) => s.activeIntakeThreadId);
  const activeSleeveThreadId = useAssistantUiStore((s) => s.activeSleeveThreadId);
  const [chatThreadId, setChatThreadId] = useState<string | null>(null);
  useEffect(() => {
    if (open && effectiveLane === 'chat' && chatAvailable) {
      setChatThreadId(chatMode === 'sleeve' ? resolveSleeveThreadId() : resolveIntakeThreadId());
    }
  }, [open, effectiveLane, chatAvailable, chatMode, activeIntakeThreadId, activeSleeveThreadId]);

  // Conversation history + "new thread" moved to the shared ChatThreadControls
  // (components/SleeveChatControls.tsx) — the Studio plan tab's sleeve chat
  // uses the exact same handlers, so they exist exactly once.

  // Apply parent open-requests (entry cards, "photo → linework" shortcut).
  useEffect(() => {
    if (!request) return;
    setLane(request.lane);
    if (request.mode) setGenMode(request.mode);
    if (request.chatMode) setChatMode(request.chatMode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.seq]);

  const sizePreset = sizePresetByKey(sizeKey);

  const constraints = useMemo(
    () => ({
      widthCm: sizePreset.widthCm,
      heightCm: sizePreset.heightCm,
      orientation: sizePreset.orientation,
      fill: FILL_FOR_STYLE[style] ?? DEFAULT_FILL,
      lineWeight,
      background: 'transparent' as const,
      composition,
      tone,
      subject,
    }),
    [sizePreset, style, composition, tone, subject, lineWeight],
  );

  const fullPrompt = useMemo(
    () =>
      genMode === 'photo'
        ? buildLineworkPrompt({ text: userPrompt, style, constraints })
        : buildPrompt({ text: userPrompt, style, motifs, constraints }),
    [genMode, userPrompt, style, motifs, constraints],
  );

  // The active flash run, if any — the STORE, not local state, decides whether
  // the CTA is armed. This is the double-spend gate: the job outlives route
  // changes, so bouncing pieces↔studio mid-run can't re-arm the button.
  const flashJob = useGenJobsStore((s) =>
    s.jobs.find((j) => j.kind === 'flash' && j.status === 'running'),
  );
  const flashRunError = useGenJobsStore(
    (s) => s.jobs.find((j) => j.kind === 'flash' && j.status === 'error')?.error,
  );
  // Form-local validation problems (bad file, missing photo) — distinct from
  // run errors, which live on the job.
  const [formError, setFormError] = useState<string | null>(null);

  const photoMissing = genMode === 'photo' && !photoSource;
  // Same gating pattern as photoMissing: an empty text prompt (with no motif
  // anchors either) would fire a real paid multi-variant run on a generic
  // prompt — disable generate and say why under the button.
  const promptMissing =
    genMode === 'text' && userPrompt.trim() === '' && motifs.length === 0;
  const generating = !!flashJob;

  // Normalize the picked source photo (EXIF-correct + downscale to keep the
  // request small) and stash it. Replaces any previous source.
  const handleSetPhotoSource = async (files: File[]) => {
    const image = files.find((f) => f.type.startsWith('image/'));
    if (!image) {
      setFormError('unsupported file — use a JPG or PNG');
      return;
    }
    try {
      const norm = await normalizeImage(image, { maxEdge: UPLOAD_MAX_EDGE });
      setPhotoSource((prev) => {
        if (prev) URL.revokeObjectURL(prev.url);
        return { url: URL.createObjectURL(norm.blob), blob: norm.blob };
      });
      setFormError(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  // Normalize each picked reference (EXIF-correct + downscaled — vision only
  // needs a description, so references scale harder than design uploads) and
  // attach the normalized blob. Failures surface in refError instead of being
  // dropped silently.
  const handleAddRefs = async (incoming: File[]) => {
    const room = Math.max(0, 6 - refs.length);
    if (room === 0) return;
    const batch = incoming.filter((f) => f.type.startsWith('image/')).slice(0, room);
    if (batch.length === 0) {
      if (incoming.length > 0) setRefError('unsupported file — use a JPG or PNG');
      return;
    }
    setRefError(null);
    let firstError: string | null = null;
    const attached: Array<{ url: string; blob: Blob }> = [];
    for (const f of batch) {
      try {
        const norm = await normalizeImage(f, { maxEdge: REFERENCE_MAX_EDGE });
        attached.push({ url: URL.createObjectURL(norm.blob), blob: norm.blob });
      } catch (err) {
        firstError ??=
          (err instanceof Error ? err.message : String(err)) + ` (${f.name})`;
      }
    }
    if (attached.length > 0) setRefs((cur) => [...cur, ...attached]);
    if (firstError) setRefError(firstError);
  };

  const toggleMotif = (m: string) =>
    setMotifs((cur) => (cur.includes(m) ? cur.filter((x) => x !== m) : [...cur, m]));

  const runGenerate = () => {
    if (generating) return; // store gate — see flashJob above
    if (genMode === 'photo' && !photoSource) {
      setFormError('attach a source photo first');
      return;
    }
    if (genMode === 'text' && userPrompt.trim() === '' && motifs.length === 0) {
      setFormError('describe your tattoo first');
      return;
    }
    setFormError(null);
    // Photo mode sends the source photo as the single reference (n=1); text
    // mode sends the vibe refs and asks for the chosen variant count. The
    // actual serial loop lives in lib/ai/flashRun.ts as a background job so
    // it survives this panel (and this whole screen) unmounting.
    const isPhoto = genMode === 'photo';
    startFlashRun({
      mode: genMode,
      userPrompt,
      fullPrompt,
      style,
      motifs,
      constraints,
      references: isPhoto
        ? photoSource
          ? [photoSource.blob]
          : []
        : refs.map((r) => r.blob),
      variants: isPhoto ? 1 : variants,
      strength: isPhoto ? strength : undefined,
    });
    // Mobile: the results live behind this sheet — drop it NOW so the
    // skeletons are what the user watches, not a frozen form.
    if (isMobile) onClose();
  };

  // ---- lanes ----

  const lanePill = (
    <div
      className="pill-group pill-group-sm"
      role="tablist"
      aria-label="create with"
    >
      <button
        type="button"
        role="tab"
        aria-selected={effectiveLane === 'chat'}
        aria-pressed={effectiveLane === 'chat'}
        data-testid="open-assistant"
        onClick={() => setLane('chat')}
      >
        chat
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={effectiveLane === 'form'}
        aria-pressed={effectiveLane === 'form'}
        onClick={() => setLane('form')}
      >
        form
      </button>
    </div>
  );

  const chatLane = chatAvailable ? (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col gap-2 px-4 pt-2">
        <div className="flex items-center justify-between">
          <span className="eyebrow">design chat</span>
          {/* History + "new" — the shared controls (`elevated` because on
              mobile the history sheet opens from INSIDE the create sheet;
              both are BottomSheets and the nested one needs the higher tier). */}
          <ChatThreadControls
            chatMode={chatMode}
            chatThreadId={chatThreadId}
            onThreadChange={setChatThreadId}
            elevated
          />
        </div>
        {/* One piece vs. a whole coordinated arm — different server system
            prompt and tool set (server/assistant.ts's AssistantMode), so this
            is a mode switch, not a filter. Same pill-group pattern as the
            chat|form lane picker above. Hidden in the Studio host (stage 4):
            the sleeve conversation's one home there is the plan tab's chat
            subview — one home per surface. */}
        {!hosted && (
          <div className="pill-group pill-group-sm" role="tablist" aria-label="plan a">
            <button
              type="button"
              role="tab"
              aria-selected={chatMode === 'piece'}
              onClick={() => setChatMode('piece')}
            >
              one piece
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={chatMode === 'sleeve'}
              data-testid="chat-mode-sleeve"
              onClick={() => setChatMode('sleeve')}
            >
              a whole sleeve
            </button>
          </div>
        )}
      </div>
      {chatThreadId && (
        <AssistantConversation
          threadId={chatThreadId}
          embedded
          onPlaced={onPlaced}
          onStartFresh={() =>
            void confirmAndStartNewThread(chatMode, chatThreadId).then(
              (id) => id && setChatThreadId(id),
            )
          }
        />
      )}
    </div>
  ) : (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      <Sparkles size={22} strokeWidth={1.4} className="text-[var(--text-3)]" />
      <p className="text-xs leading-relaxed text-[var(--text-2)]">
        the assistant needs an openai key on the server — the quick form still works
      </p>
      <button
        type="button"
        className="text-[12px] font-medium text-[var(--accent)] underline-offset-2 hover:underline"
        onClick={() => setLane('form')}
      >
        quick form
      </button>
    </div>
  );

  const formLane = (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-4 py-4">
        {/* 1 · describe */}
        <div>
          <div className="mb-2 flex items-center">
            <span className="eyebrow">describe it</span>
          </div>
          <textarea
            className="input resize-none"
            rows={3}
            value={userPrompt}
            onChange={(e) => setUserPrompt(e.target.value)}
            spellCheck={false}
            placeholder={
              genMode === 'photo'
                ? 'optional extra direction for the linework'
                : 'describe your tattoo…'
            }
          />
        </div>

        {/* 2 · mode */}
        <div>
          <div className="mb-2 flex items-center">
            <span className="eyebrow">mode</span>
            <HelpIcon text={HELP.mode} label="mode" />
          </div>
          <div
            role="tablist"
            aria-label="generation mode"
            className="grid grid-cols-2 gap-1 rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={genMode === 'text'}
              onClick={() => setGenMode('text')}
              className={
                'rounded px-2 py-1.5 text-[11px] transition-colors ' +
                (genMode === 'text'
                  ? 'bg-[var(--accent)] text-[var(--bg-0)]'
                  : 'text-[var(--text-2)] hover:text-[var(--text-0)]')
              }
            >
              text → image
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={genMode === 'photo'}
              onClick={() => setGenMode('photo')}
              className={
                'rounded px-2 py-1.5 text-[11px] transition-colors ' +
                (genMode === 'photo'
                  ? 'bg-[var(--accent)] text-[var(--bg-0)]'
                  : 'text-[var(--text-2)] hover:text-[var(--text-0)]')
              }
            >
              photo → linework
            </button>
          </div>

          {genMode === 'photo' && (
            <div className="mt-2">
              <input
                ref={photoInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                data-testid="photo-source-input"
                onChange={(e) => {
                  const snapshot = e.target.files ? Array.from(e.target.files) : [];
                  e.target.value = '';
                  if (snapshot.length > 0) void handleSetPhotoSource(snapshot);
                }}
              />
              {photoSource ? (
                <div className="flex items-start gap-3">
                  <img
                    src={photoSource.url}
                    alt="source photo"
                    className="h-20 w-20 rounded-md border border-[var(--border)] object-cover"
                    draggable={false}
                  />
                  <button
                    type="button"
                    className="chip chip-action"
                    onClick={() => {
                      setPhotoSource((prev) => {
                        if (prev) URL.revokeObjectURL(prev.url);
                        return null;
                      });
                    }}
                  >
                    <X size={11} strokeWidth={1.6} />
                    remove
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="photo-dropzone"
                  onClick={() => photoInputRef.current?.click()}
                  className="flex w-full items-center justify-center rounded-md border border-dashed border-[var(--border-strong)] px-3 py-6 text-[11px] leading-relaxed text-[var(--text-2)] hover:text-[var(--text-0)]"
                >
                  choose a photo to convert into clean tattoo linework
                </button>
              )}
            </div>
          )}
        </div>

        {/* 3 · style */}
        <div>
          <div className="mb-2 flex items-center">
            <span className="eyebrow">style</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {STYLES.map((s) => (
              <button
                key={s}
                onClick={() => setStyle(s)}
                className={
                  'chip chip-action ' +
                  (style === s ? 'chip-accent' : 'hover:border-[var(--border-strong)]')
                }
              >
                {s}
              </button>
            ))}
          </div>
        </div>

        {/* 4 · size */}
        <div>
          <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="eyebrow">size</span>
            {sizeSetByComposition && (
              <span className="numeric text-[10px] text-[var(--accent)]">
                {`${sizeSetByComposition} composition → ${sizePresetLabel(sizePreset, units)}`}
              </span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {SIZE_PRESETS.map((p) => (
              <button
                key={p.key}
                onClick={() => {
                  setSizeKey(p.key);
                  setSizeSetByComposition(null);
                }}
                className={
                  'flex h-11 items-center justify-center rounded-md border px-2 text-center text-[11px] transition-colors ' +
                  (sizeKey === p.key
                    ? 'border-[var(--accent)] bg-[var(--bg-2)] text-[var(--text-0)]'
                    : 'border-[var(--border)] bg-[var(--bg-2)] text-[var(--text-1)] hover:border-[var(--border-strong)]')
                }
              >
                {sizePresetLabel(p, units)}
              </button>
            ))}
          </div>
          <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--text-3)]">
            {sizePreset.description}
          </p>
        </div>

        {/* advanced ▾ */}
        <div>
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            aria-expanded={advancedOpen}
            className="flex items-center gap-1 text-[11px] text-[var(--text-2)] hover:text-[var(--text-0)]"
          >
            <ChevronDown
              size={13}
              strokeWidth={1.6}
              className={
                'transition-transform ' + (advancedOpen ? 'rotate-180' : '')
              }
            />
            advanced
          </button>

          {advancedOpen && (
            <div className="mt-4 flex flex-col gap-5">
              {/* subject */}
              <div>
                <div className="mb-2 flex items-center">
                  <span className="eyebrow">subject</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {SUBJECTS.map((s) => (
                    <button
                      key={s.id}
                      // Suggestions swap per subject, but selected motifs stay:
                      // the motif render below keeps off-subject picks visible
                      // and removable, so wiping them here just lost work.
                      onClick={() => setSubject(s.id)}
                      className={
                        'chip chip-action ' +
                        (subject === s.id
                          ? 'chip-accent'
                          : 'hover:border-[var(--border-strong)]')
                      }
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
                <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--text-3)]">
                  what the piece depicts — auto lets your words drive it
                </p>
                {subject === 'portrait' && genMode === 'text' && (
                  <div className="mt-2 flex items-start gap-2 rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-2.5 text-[10px] leading-relaxed text-[var(--text-2)]">
                    <AlertCircle size={13} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                    <span>
                      Text can't reproduce a specific real face. To tattoo an actual photo of
                      someone (your kids, a pet), switch to{' '}
                      <button
                        className="font-medium text-[var(--accent)] underline"
                        onClick={() => setGenMode('photo')}
                      >
                        Photo → linework
                      </button>{' '}
                      and upload their picture.
                    </span>
                  </div>
                )}
                {subject === 'portrait' && genMode === 'photo' && (
                  <p className="mt-2 text-[10px] leading-relaxed text-[var(--text-3)]">
                    likeness, proportions and expression from your photo will be preserved.
                  </p>
                )}
              </div>

              {/* motif */}
              <div>
                <div className="mb-2 flex items-center">
                  <span className="eyebrow">motif</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(SUBJECT_MOTIFS[subject] ?? SUBJECT_MOTIFS.auto).map((m) => (
                    <button
                      key={m}
                      onClick={() => toggleMotif(m)}
                      className={
                        'chip chip-action ' +
                        (motifs.includes(m)
                          ? 'chip-accent'
                          : 'hover:border-[var(--border-strong)]')
                      }
                    >
                      {m}
                    </button>
                  ))}
                  {/* Any selected motif not in the current suggestion set still shows so
                      it's visible + removable (e.g. picked under another subject). */}
                  {motifs
                    .filter((m) => !(SUBJECT_MOTIFS[subject] ?? []).includes(m))
                    .map((m) => (
                      <button
                        key={m}
                        onClick={() => toggleMotif(m)}
                        className="chip chip-action chip-accent"
                      >
                        {m}
                      </button>
                    ))}
                </div>
                <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--text-3)]">
                  optional subject anchors — your prompt stays the primary driver
                </p>
              </div>

              {/* tone */}
              <div>
                <div className="mb-2 flex items-center">
                  <span className="eyebrow">tone</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {TONES.map((t) => (
                    <button
                      key={t}
                      onClick={() => setTone(t)}
                      className={
                        'chip chip-action ' +
                        (tone === t ? 'chip-accent' : 'hover:border-[var(--border-strong)]')
                      }
                    >
                      {t}
                    </button>
                  ))}
                </div>
                <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--text-3)]">
                  how angular and how ornate — not the subject's gender
                </p>
              </div>

              {/* line weight — its own axis so "bold and ornate" is sayable */}
              <div>
                <div className="mb-2 flex items-center">
                  <span className="eyebrow">line weight</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    onClick={() => setLineWeight(undefined)}
                    className={
                      'chip chip-action ' +
                      (lineWeight === undefined
                        ? 'chip-accent'
                        : 'hover:border-[var(--border-strong)]')
                    }
                  >
                    auto
                  </button>
                  {LINE_WEIGHTS.map((w) => (
                    <button
                      key={w}
                      onClick={() => setLineWeight(w)}
                      className={
                        'chip chip-action ' +
                        (lineWeight === w ? 'chip-accent' : 'hover:border-[var(--border-strong)]')
                      }
                    >
                      {w}
                    </button>
                  ))}
                </div>
                <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--text-3)]">
                  auto follows the style — fine for single-needle work, bold for traditional
                </p>
              </div>

              {/* composition */}
              <div>
                <div className="mb-2 flex items-center">
                  <span className="eyebrow">composition</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {COMPOSITIONS.map((c) => (
                    <button
                      key={c}
                      onClick={() => {
                        setComposition(c);
                        // Auto-match the size preset to the composition so users
                        // get an aspect ratio that actually supports their layout
                        // intent. The swap is announced beside the size control
                        // (sizeSetByComposition) instead of silently changing
                        // it, and they can still override afterwards.
                        if (c === 'wrapping') {
                          if (sizeKey !== 'long-wrap') {
                            setSizeKey('long-wrap');
                            setSizeSetByComposition(c);
                          }
                        } else if (c === 'banner') {
                          if (sizeKey !== 'banner') {
                            setSizeKey('banner');
                            setSizeSetByComposition(c);
                          }
                        } else if (sizeKey === 'long-wrap' || sizeKey === 'banner') {
                          setSizeKey('standard');
                          setSizeSetByComposition(c);
                        }
                      }}
                      className={
                        'chip chip-action ' +
                        (composition === c
                          ? 'chip-accent'
                          : 'hover:border-[var(--border-strong)]')
                      }
                    >
                      {c}
                    </button>
                  ))}
                </div>
                <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--text-3)]">
                  how the piece sits on the body — picks a matching size preset
                </p>
              </div>

              {/* variant count moved out of here: it drives cost + wait time,
                  so it lives as a segmented control in the sticky footer next
                  to the generate button it describes. */}

              {/* references (text mode) */}
              {genMode === 'text' && (
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <span className="eyebrow">references</span>
                    <span className="text-[10px] text-[var(--text-3)]">
                      {refs.length}/6 · attached to next generation
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-1.5">
                    {refs.map((r, i) => (
                      <div
                        key={i}
                        className="group relative aspect-square overflow-hidden rounded-md border border-[var(--border)] bg-[var(--bg-2)]"
                      >
                        <img
                          src={r.url}
                          alt={`reference ${i + 1}`}
                          className="h-full w-full object-cover"
                          draggable={false}
                        />
                        <button
                          aria-label={`remove reference ${i + 1}`}
                          onClick={() => {
                            URL.revokeObjectURL(r.url);
                            setRefs((cur) => cur.filter((_, j) => j !== i));
                          }}
                          className="tap-target touch-show absolute right-0.5 top-0.5 hidden h-5 w-5 items-center justify-center rounded bg-black/65 text-white group-hover:flex"
                        >
                          <X size={10} strokeWidth={2} />
                        </button>
                      </div>
                    ))}
                    {refs.length < 6 && (
                      <label
                        className="flex aspect-square cursor-pointer items-center justify-center rounded-md border border-dashed border-[var(--border-strong)] text-[var(--text-2)] hover:text-[var(--text-0)]"
                        aria-label="add reference image"
                      >
                        <Plus size={14} />
                        <input
                          type="file"
                          accept="image/*"
                          multiple
                          className="hidden"
                          onChange={(e) => {
                            // FileList is LIVE — snapshot before clearing input.value.
                            const snapshot = e.target.files
                              ? Array.from(e.target.files)
                              : [];
                            e.target.value = '';
                            if (snapshot.length === 0) return;
                            void handleAddRefs(snapshot);
                          }}
                        />
                      </label>
                    )}
                  </div>
                  {refError && (
                    <p className="mt-1.5 inline-flex items-center gap-1 text-[10px] leading-relaxed text-[var(--warning)]">
                      <AlertCircle size={11} strokeWidth={1.6} />
                      {refError}
                    </p>
                  )}
                  <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--text-3)]">
                    the server describes each reference and weaves it into your prompt
                  </p>
                </div>
              )}

              {/* fidelity (photo mode) */}
              {genMode === 'photo' && (
                <div>
                  <div className="mb-2 flex items-center">
                    <span className="eyebrow">fidelity to photo</span>
                    <HelpIcon text={HELP.strength} label="fidelity to photo" />
                  </div>
                  <input
                    type="range"
                    min={STRENGTH_MIN}
                    max={STRENGTH_MAX}
                    step={0.05}
                    value={strength}
                    onChange={(e) => setStrength(Number(e.target.value))}
                    className="w-full"
                    aria-label="fidelity to photo"
                  />
                  <p className="mt-1 text-[10px] leading-relaxed text-[var(--text-3)]">
                    higher keeps the photo closer ·{' '}
                    <span className="numeric">{strength.toFixed(2)}</span>
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Sticky footer */}
      <div
        className="shrink-0 border-t border-[var(--border)] bg-[var(--bg-1)] p-3"
        style={
          isMobile
            ? {
                paddingBottom: 'calc(0.75rem + env(safe-area-inset-bottom))',
                // Keep the generate CTA above the iOS keyboard (which overlays
                // the fixed sheet without resizing it). bg is already opaque,
                // so overlapping the form while translated is fine.
                transform: keyboardInset > 0 ? `translateY(-${keyboardInset}px)` : undefined,
              }
            : undefined
        }
      >
        {/* Variant count sits with the button it prices, not buried in
            advanced — same pill-group idiom as the lane switch above. */}
        {genMode === 'text' && (
          <div className="mb-2 flex items-center justify-between">
            <span className="eyebrow">variants</span>
            <div className="pill-group pill-group-sm" role="tablist" aria-label="variant count">
              {VARIANT_CHOICES.map((n) => (
                <button
                  key={n}
                  type="button"
                  role="tab"
                  aria-selected={variants === n}
                  aria-pressed={variants === n}
                  onClick={() => setVariants(n)}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
        )}
        <button
          className={
            'btn btn-primary w-full justify-center ' + (isMobile ? 'h-11' : 'h-10')
          }
          onClick={runGenerate}
          disabled={generating || photoMissing || promptMissing}
        >
          {generating ? (
            <Loader2 size={14} strokeWidth={1.6} className="animate-spin" />
          ) : (
            <Sparkles size={14} strokeWidth={1.5} />
          )}
          {flashJob
            ? // Run state straight off the job — matches the RunChip's copy, and
              // shows even when the run was started before a route bounce.
              `generating ${Math.min(flashJob.done + 1, flashJob.total)}/${flashJob.total}…`
            : genMode === 'photo'
              ? 'convert photo'
              : `generate ${variants} · ${runEstimate(variants)}`}
        </button>
        {(formError ?? flashRunError) && (
          <p className="mt-1.5 inline-flex items-start gap-1 text-[10px] leading-relaxed text-[var(--warning)]">
            <AlertCircle size={11} strokeWidth={1.6} className="mt-0.5 shrink-0" />
            <span className="max-w-full break-words line-clamp-3">
              {formError ?? humanize(flashRunError ?? '')}
            </span>
          </p>
        )}
        {photoMissing && !formError && !flashRunError && (
          <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--text-3)]">
            attach a source photo to enable conversion.
          </p>
        )}
        {promptMissing && !formError && !flashRunError && (
          <p className="mt-1.5 text-[10px] leading-relaxed text-[var(--text-3)]">
            describe your tattoo above (or pick a motif) to enable generation.
          </p>
        )}
      </div>
    </div>
  );

  const content = (
    <>
      {/* Header: grab handle (mobile) + lane pill + close */}
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--border)] px-3">
        {/* Was hardcoded "new piece", which the sleeve conversation flatly
            isn't — a sleeve plan is ten pieces and a composition, and the
            header was the one bit of chrome still insisting otherwise. */}
        <span className="eyebrow">
          {effectiveLane === 'chat' && chatMode === 'sleeve' ? 'sleeve plan' : 'new piece'}
        </span>
        {lanePill}
        <div className="flex-1" />
        {/* Hosted (Studio add sheet/modal): the host owns the close chrome. */}
        {!hosted && (
          <button
            type="button"
            onClick={onClose}
            aria-label={isMobile ? 'close drawer' : 'close create panel'}
            className={
              'flex shrink-0 items-center justify-center rounded-md text-[var(--text-2)] transition-colors hover:bg-[var(--bg-3)] hover:text-[var(--text-0)] ' +
              (isMobile ? 'h-11 w-11' : 'h-9 w-9')
            }
          >
            <X size={16} strokeWidth={1.6} />
          </button>
        )}
      </div>
      {/* One-line explanation of the chat|form fork — only when the fork
          actually exists (keyless servers have no chat lane, and the pill
          already routes to the form). */}
      {chatAvailable && (
        <p className="shrink-0 border-b border-[var(--border)] px-3 py-1 text-[10px] leading-relaxed text-[var(--text-3)]">
          {effectiveLane === 'chat'
            ? 'talk it through — the assistant turns the conversation into a piece you can generate'
            : 'set the options yourself — generate flash variants directly'}
        </p>
      )}
      {/* BOTH lanes stay mounted; the inactive one hides (same keepMounted
          pattern as BottomSheet). A chat↔form flip used to unmount the
          conversation — composer draft, scroll position and busy flag all
          gone. display:none loses nothing, and generation can't double-arm
          across a flip because the CTAs read store state either way
          (genJobsStore for the form, assistantUiStore.busyByThread for chat). */}
      <div className={(effectiveLane === 'chat' ? 'flex ' : 'hidden ') + 'min-h-0 flex-1 flex-col'}>
        {chatLane}
      </div>
      <div className={(effectiveLane === 'form' ? 'flex ' : 'hidden ') + 'min-h-0 flex-1 flex-col'}>
        {formLane}
      </div>
    </>
  );

  // Hosted: the Studio add sheet/modal owns the
  // shell — render the content bare into the host's flex column.
  if (hosted) {
    return content;
  }

  // Mobile shell is the shared BottomSheet (backdrop, drag-dismiss, back
  // gesture, keyboard/safe-area). keepMounted keeps the panel hidden — not
  // unmounted — when closed, so drafts + the chat thread survive closing the
  // sheet mid-thought. The backdrop also retires the old bug where the strip
  // of screen above the sheet silently opened the collections sheet under it.
  if (isMobile) {
    return (
      <BottomSheet open={open} onClose={onClose} label="create" height="full" keepMounted>
        {content}
      </BottomSheet>
    );
  }

  return (
    <section
      className={
        (open ? 'flex' : 'hidden') +
        ' h-full min-h-0 flex-col border-r border-[var(--border)] bg-[var(--bg-1)]'
      }
    >
      {content}
    </section>
  );
}

/**
 * Inline help icon. Click toggles a small popover next to the setting label.
 * Closes on outside click or Escape. Intentionally not a tooltip — touch users
 * need a press target. Only two survive the slim-down (mode + fidelity); every
 * other setting explains itself with a caption line.
 */
function HelpIcon({ text, label }: { text: string; label: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div ref={ref} className="relative inline-flex items-center">
      <button
        type="button"
        aria-label={`help: ${label}`}
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className="ml-1 inline-flex h-4 w-4 items-center justify-center rounded-full text-[var(--text-3)] hover:text-[var(--text-1)]"
      >
        <HelpCircle size={12} strokeWidth={1.6} />
      </button>
      {open && (
        <div
          role="tooltip"
          className="absolute left-5 top-1/2 z-40 w-64 -translate-y-1/2 rounded-md border border-[var(--border)] bg-[var(--bg-2)] px-3 py-2 text-[11px] leading-relaxed text-[var(--text-1)] shadow-soft"
        >
          {text}
        </div>
      )}
    </div>
  );
}
