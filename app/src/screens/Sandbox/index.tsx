import { useMemo, useState } from 'react';
import { Plus, Trash2, RotateCcw } from 'lucide-react';
import { Arm3D } from '../../components/Arm3D';
import type { Arm, Layer } from '../../lib/types';

/**
 * Isolation playground for the Arm3D component.
 *
 * Everything the component needs is built up here from local React state —
 * NO Zustand reads, NO server, NO blobs. Tweak the sliders/controls to
 * iterate on the 3D rendering surface without having to navigate through
 * the studio (which couples it to design state and unrelated UI).
 *
 * Add a new "scene" entry to the SCENES array below to capture a known
 * good configuration you want to test against — they show up as buttons.
 */

const PALETTE = ['#e7563a', '#6e8fd9', '#4ea672', '#d4a24a', '#b06ad9', '#3aa8c8'];

function makeArm(overrides: Partial<Arm['circumference'] & Arm['length']> = {}): Arm {
  return {
    side: 'left',
    units: 'cm',
    circumference: {
      shoulder: overrides.shoulder ?? 38,
      bicep: overrides.bicep ?? 32,
      elbow: overrides.elbow ?? 28,
      forearm: overrides.forearm ?? 26,
      wrist: overrides.wrist ?? 17.5,
    },
    length: {
      shoulderToElbow: overrides.shoulderToElbow ?? 33,
      elbowToWrist: overrides.elbowToWrist ?? 26.5,
    },
  };
}

function fakeLayer(i: number, partial: Partial<Layer> = {}): Layer {
  return {
    id: `sb-${i}-${Math.random().toString(36).slice(2, 6)}`,
    name: partial.name ?? `piece ${i}`,
    angleDeg: partial.angleDeg ?? 0,
    y: partial.y ?? 6,
    widthCm: partial.widthCm ?? 10,
    heightCm: partial.heightCm ?? 12,
    rotation: partial.rotation ?? 0,
    wrapCorrection: partial.wrapCorrection ?? 0.6,
    opacity: partial.opacity ?? 1,
    fillMode: partial.fillMode ?? 'blackwork',
    locked: false,
    hidden: false,
    swatch: partial.swatch ?? PALETTE[i % PALETTE.length],
  };
}

type Scene = { id: string; label: string; arm: Arm; layers: Layer[] };
const SCENES: Scene[] = [
  {
    id: 'empty',
    label: 'empty arm',
    arm: makeArm(),
    layers: [],
  },
  {
    id: 'sleeve',
    label: 'full sleeve (4 pieces)',
    arm: makeArm(),
    layers: [
      fakeLayer(0, { name: 'shoulder', angleDeg: -25, y: 3, widthCm: 14, heightCm: 12, rotation: -8 }),
      fakeLayer(1, { name: 'bicep', angleDeg: 20, y: 18, widthCm: 11, heightCm: 18, rotation: 12, fillMode: 'greywash' }),
      fakeLayer(2, { name: 'forearm', angleDeg: 0, y: 42, widthCm: 16, heightCm: 8 }),
      fakeLayer(3, { name: 'wrist', angleDeg: 0, y: 55, widthCm: 8, heightCm: 4 }),
    ],
  },
  {
    id: 'wide',
    label: 'big shoulder, small wrist',
    arm: makeArm({ shoulder: 50, wrist: 13 }),
    layers: [fakeLayer(0, { name: 'taper test', angleDeg: 0, y: 10, widthCm: 20, heightCm: 25 })],
  },
  {
    id: 'thin',
    label: 'thin arm',
    arm: makeArm({ shoulder: 28, bicep: 25, elbow: 22, forearm: 21, wrist: 14 }),
    layers: [],
  },
  {
    id: 'muscular',
    label: 'muscular bicep',
    arm: makeArm({ shoulder: 44, bicep: 40, elbow: 30, forearm: 32, wrist: 18 }),
    layers: [
      fakeLayer(0, { name: 'bicep band', angleDeg: 0, y: 14, widthCm: 16, heightCm: 6, swatch: '#1f1f1f' }),
    ],
  },
];

export function Sandbox() {
  const [arm, setArm] = useState<Arm>(SCENES[1].arm);
  const [layers, setLayers] = useState<Layer[]>(SCENES[1].layers);
  const [elbowDeg, setElbowDeg] = useState(0);
  const [wristFlexDeg, setWristFlexDeg] = useState(0);
  const [forearmRotDeg, setForearmRotDeg] = useState(0);

  const loadScene = (s: Scene) => {
    setArm(s.arm);
    setLayers(s.layers);
  };

  const updateCirc = (
    key: keyof Arm['circumference'],
    v: number,
  ) =>
    setArm((cur) => ({
      ...cur,
      circumference: { ...cur.circumference, [key]: v },
    }));
  const updateLen = (key: keyof Arm['length'], v: number) =>
    setArm((cur) => ({ ...cur, length: { ...cur.length, [key]: v } }));

  const addLayer = () =>
    setLayers((cur) => [
      ...cur,
      fakeLayer(cur.length, {
        angleDeg: -30 + Math.random() * 60,
        y: 5 + cur.length * 12,
        widthCm: 8 + Math.random() * 6,
        heightCm: 8 + Math.random() * 8,
      }),
    ]);
  const removeLayer = (id: string) => setLayers((cur) => cur.filter((l) => l.id !== id));
  const updateLayer = (id: string, patch: Partial<Layer>) =>
    setLayers((cur) => cur.map((l) => (l.id === id ? { ...l, ...patch } : l)));

  const totalLength = useMemo(
    () => arm.length.shoulderToElbow + arm.length.elbowToWrist,
    [arm.length],
  );

  return (
    <div className="grid h-full grid-cols-[360px_1fr] bg-[var(--bg-1)]">
      {/* Controls */}
      <aside className="flex h-full flex-col overflow-y-auto border-r border-[var(--border)] p-4">
        <div className="mb-1 flex items-baseline justify-between">
          <h1 className="text-md font-medium tracking-tightish">Arm3D sandbox</h1>
          <span className="numeric text-[10px] text-[var(--text-3)]">{totalLength.toFixed(1)}cm</span>
        </div>
        <p className="mb-4 text-[11px] leading-snug text-[var(--text-2)]">
          Iterate on the standalone 3D component without the studio context.
          Synthetic inputs, no stores, no server.
        </p>

        <section className="mb-5">
          <div className="eyebrow mb-2">scenes</div>
          <div className="flex flex-wrap gap-1.5">
            {SCENES.map((s) => (
              <button key={s.id} className="chip" onClick={() => loadScene(s)}>
                {s.label}
              </button>
            ))}
          </div>
        </section>

        <section className="mb-5 flex flex-col gap-2">
          <div className="flex items-baseline justify-between">
            <div className="eyebrow">elbow flex</div>
            <div className="flex gap-1">
              {[0, 45, 90, 135].map((d) => (
                <button
                  key={d}
                  className="chip h-5 px-1.5 text-[10px]"
                  aria-pressed={elbowDeg === d}
                  onClick={() => setElbowDeg(d)}
                >
                  {d}°
                </button>
              ))}
            </div>
          </div>
          <input
            type="range"
            min={0}
            max={150}
            step={1}
            value={elbowDeg}
            onChange={(e) => setElbowDeg(Number(e.target.value))}
            className="w-full accent-[var(--accent)]"
          />
          <div className="flex items-center justify-between text-[10px] text-[var(--text-3)]">
            <span>0° straight</span>
            <span className="numeric text-[var(--text-1)]">{elbowDeg}°</span>
            <span>150° tight</span>
          </div>
        </section>

        <section className="mb-5 flex flex-col gap-2">
          <div className="flex items-baseline justify-between">
            <div className="eyebrow">wrist flex</div>
            <button
              className="chip h-5 px-1.5 text-[10px]"
              onClick={() => setWristFlexDeg(0)}
              title="reset to neutral"
            >
              reset
            </button>
          </div>
          <input
            type="range"
            min={-60}
            max={60}
            step={1}
            value={wristFlexDeg}
            onChange={(e) => setWristFlexDeg(Number(e.target.value))}
            className="w-full accent-[var(--accent)]"
          />
          <div className="flex items-center justify-between text-[10px] text-[var(--text-3)]">
            <span>−60° back</span>
            <span className="numeric text-[var(--text-1)]">{wristFlexDeg}°</span>
            <span>+60° palm</span>
          </div>
        </section>

        <section className="mb-5 flex flex-col gap-2">
          <div className="flex items-baseline justify-between">
            <div className="eyebrow">forearm rotation</div>
            <div className="flex gap-1">
              <button
                className="chip h-5 px-1.5 text-[10px]"
                aria-pressed={forearmRotDeg === 0}
                onClick={() => setForearmRotDeg(0)}
                title="palm forward (anatomical neutral)"
              >
                palm fwd
              </button>
              <button
                className="chip h-5 px-1.5 text-[10px]"
                aria-pressed={Math.abs(forearmRotDeg) === 180}
                onClick={() => setForearmRotDeg(180)}
                title="rotate 180° — palm back"
              >
                palm back
              </button>
            </div>
          </div>
          <input
            type="range"
            min={-180}
            max={180}
            step={1}
            value={forearmRotDeg}
            onChange={(e) => setForearmRotDeg(Number(e.target.value))}
            className="w-full accent-[var(--accent)]"
          />
          <div className="flex items-center justify-between text-[10px] text-[var(--text-3)]">
            <span>−180°</span>
            <span className="numeric text-[var(--text-1)]">{forearmRotDeg}°</span>
            <span>+180°</span>
          </div>
        </section>

        <section className="mb-5">
          <div className="eyebrow mb-2">side</div>
          <div className="pill-group inline-flex">
            {(['left', 'right'] as const).map((s) => (
              <button
                key={s}
                aria-pressed={arm.side === s}
                onClick={() => setArm((cur) => ({ ...cur, side: s }))}
              >
                {s}
              </button>
            ))}
          </div>
        </section>

        <section className="mb-5">
          <div className="eyebrow mb-2">circumference (cm)</div>
          {(['shoulder', 'bicep', 'elbow', 'forearm', 'wrist'] as const).map((k) => (
            <NumField
              key={k}
              label={k}
              value={arm.circumference[k]}
              onChange={(v) => updateCirc(k, v)}
              min={5}
              max={70}
              step={0.5}
            />
          ))}
        </section>

        <section className="mb-5">
          <div className="eyebrow mb-2">length (cm)</div>
          <NumField
            label="shoulder → elbow"
            value={arm.length.shoulderToElbow}
            onChange={(v) => updateLen('shoulderToElbow', v)}
            min={10}
            max={60}
            step={0.5}
          />
          <NumField
            label="elbow → wrist"
            value={arm.length.elbowToWrist}
            onChange={(v) => updateLen('elbowToWrist', v)}
            min={10}
            max={50}
            step={0.5}
          />
        </section>

        <section>
          <div className="mb-2 flex items-baseline justify-between">
            <span className="eyebrow">layers · {layers.length}</span>
            <button className="chip" onClick={addLayer}>
              <Plus size={11} strokeWidth={1.6} />
              add
            </button>
          </div>
          <div className="flex flex-col gap-2">
            {layers.map((l) => (
              <div
                key={l.id}
                className="flex flex-col gap-2 rounded-md border border-[var(--border)] bg-[var(--bg-2)] p-2"
              >
                <div className="flex items-center gap-2">
                  <span
                    className="inline-block h-2 w-2 rounded-full"
                    style={{ background: l.swatch }}
                  />
                  <input
                    className="input flex-1 text-[11px]"
                    value={l.name}
                    onChange={(e) => updateLayer(l.id, { name: e.target.value })}
                  />
                  <button
                    className="chip h-6 px-1.5"
                    onClick={() => removeLayer(l.id)}
                    aria-label="remove layer"
                  >
                    <Trash2 size={11} strokeWidth={1.6} />
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <MiniField label="ang" value={l.angleDeg} onChange={(v) => updateLayer(l.id, { angleDeg: v })} />
                  <MiniField label="y" value={l.y} onChange={(v) => updateLayer(l.id, { y: v })} />
                  <MiniField label="w" value={l.widthCm} onChange={(v) => updateLayer(l.id, { widthCm: v })} />
                  <MiniField label="h" value={l.heightCm} onChange={(v) => updateLayer(l.id, { heightCm: v })} />
                  <MiniField label="rot" value={l.rotation} onChange={(v) => updateLayer(l.id, { rotation: v })} />
                  <MiniField label="wrap" value={l.wrapCorrection} step={0.05} onChange={(v) => updateLayer(l.id, { wrapCorrection: v })} />
                </div>
              </div>
            ))}
            {layers.length === 0 && (
              <p className="text-[10px] text-[var(--text-3)]">
                no layers — the cylinder will render plain skin
              </p>
            )}
          </div>
        </section>

        <button
          className="btn mt-6"
          onClick={() => loadScene(SCENES[1])}
          title="reset to default sleeve scene"
        >
          <RotateCcw size={13} strokeWidth={1.6} />
          reset
        </button>
      </aside>

      {/* Preview */}
      <main className="relative h-full overflow-hidden">
        <Arm3D
          arm={arm}
          layers={layers}
          // Synthetic layers don't have imageBlobId, so the internal hook
          // never fires — no server calls, no account dependency.
          images={undefined}
          elbowDegOverride={elbowDeg}
          wristFlexDeg={wristFlexDeg}
          forearmRotDeg={forearmRotDeg}
          fill
        />
      </main>
    </div>
  );
}

function NumField({
  label,
  value,
  onChange,
  min,
  max,
  step,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  step: number;
}) {
  return (
    <div className="mb-2 flex flex-col gap-1">
      <div className="flex items-baseline justify-between text-[10px] text-[var(--text-2)]">
        <span>{label}</span>
        <span className="numeric text-[var(--text-1)]">{value.toFixed(1)}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-[var(--accent)]"
      />
    </div>
  );
}

function MiniField({
  label,
  value,
  onChange,
  step = 0.5,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  step?: number;
}) {
  return (
    <label className="flex items-center gap-1 text-[10px] text-[var(--text-3)]">
      <span className="w-6 uppercase">{label}</span>
      <input
        type="number"
        step={step}
        value={Number.isFinite(value) ? Number(value.toFixed(2)) : 0}
        onChange={(e) => onChange(Number(e.target.value))}
        className="input numeric h-6 flex-1 px-1.5 text-[10px]"
      />
    </label>
  );
}
