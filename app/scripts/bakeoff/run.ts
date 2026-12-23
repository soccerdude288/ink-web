/**
 * Model bake-off runner.
 *
 * There is no published benchmark for "photo → tattoo linework with the
 * likeness preserved", and the general-purpose image leaderboards don't
 * measure line quality, stencil-readiness, or whether a piece survives at skin
 * scale. So the only honest way to choose is to run the app's real prompts
 * through the candidates and look at the output.
 *
 * Usage (from app/):
 *   npx tsx scripts/bakeoff/run.ts --plan       # what would run; spends nothing
 *   npx tsx scripts/bakeoff/run.ts --run        # actually generate
 *   npx tsx scripts/bakeoff/run.ts --run --only gpt-image-2,gpt-image-1
 *   npx tsx scripts/bakeoff/run.ts --run --text-only
 *   npx tsx scripts/bakeoff/run.ts --run --cases fineline,wrap-band
 *   npx tsx scripts/bakeoff/run.ts --run --photo-only --photos cat,portrait
 *
 * Results land in app/.bakeoff/<timestamp>/ with an index.html contact sheet:
 * cases down the page, candidates across, so differences are visible in one
 * glance rather than by opening files one at a time.
 *
 * Re-running is cheap: an image already on disk for the same run dir is never
 * regenerated, so a failed candidate can be retried without paying for the
 * ones that already succeeded (pass --resume <dir>).
 */

import sharp from 'sharp';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve, extname } from 'node:path';
import { CANDIDATES, byId, type Candidate } from './candidates';
import { TEXT_CASES, PHOTO_PROMPTS, photoCase, referenceCase, type TestCase } from './cases';

const APP_DIR = resolve(import.meta.dirname, '../..');
const BAKEOFF_DIR = join(APP_DIR, '.bakeoff');
const INPUTS_DIR = join(BAKEOFF_DIR, 'inputs');

// --- env: reuse the app's .env so the harness needs no separate config ------
function loadEnv() {
  for (const f of ['.env.local', '.env']) {
    const p = join(APP_DIR, f);
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function inputPhotos(): string[] {
  if (!existsSync(INPUTS_DIR)) return [];
  return readdirSync(INPUTS_DIR)
    .filter((f) => MIME[extname(f).toLowerCase()])
    .sort();
}

async function buildCases(opts: {
  textOnly: boolean;
  photoOnly: boolean;
  photos?: string[];
  photoPrompts?: string[];
  withReferences: boolean;
}): Promise<TestCase[]> {
  const cases: TestCase[] = [];
  if (!opts.photoOnly) cases.push(...TEXT_CASES);
  if (opts.textOnly) return cases;

  let files = inputPhotos();
  if (opts.photos) files = files.filter((f) => opts.photos!.some((p) => f.includes(p)));
  const prompts = opts.photoPrompts
    ? PHOTO_PROMPTS.filter((p) => opts.photoPrompts!.some((x) => p.id.includes(x)))
    : PHOTO_PROMPTS;

  for (const f of files) {
    for (const p of prompts) cases.push(photoCase(p, f));
    // The reference row needs a vision call to build its prompt, so it is
    // constructed here rather than declared statically. Cheap (gpt-4o-mini,
    // 80 tokens) and it happens once per image, not once per candidate.
    if (opts.withReferences) {
      const key = process.env.OPENAI_API_KEY?.trim();
      if (!key) throw new Error('reference cases need OPENAI_API_KEY');
      cases.push(
        await referenceCase(f, readFileSync(join(INPUTS_DIR, f)), MIME[extname(f).toLowerCase()], key),
      );
    }
  }
  return cases;
}

/**
 * Objective tonality metrics.
 *
 * Added after the very first bake-off image came back as cream-white foliage
 * on a correctly-transparent background: the prompt's TRANSPARENCY block is
 * enormous and works, but nothing in it ever says the INK must be dark, so the
 * model rendered a light-toned botanical illustration. It would be close to
 * invisible on skin. That is not a judgement call you should have to make by
 * squinting at thirty thumbnails, so measure it.
 *
 *   bgPct   — what the chromakey would remove (already-transparent, or close
 *             enough to the perimeter colour to be keyed out)
 *   inkPct  — of the MARK-MAKING that survives keying, how much is dark enough
 *             to read as tattoo ink
 *   lightPct— how much of it is pale enough to be effectively invisible on skin
 *
 * The background must be classified the same way server/imaging.ts classifies
 * it, not simply as "opaque". A model that returns black lines on an opaque
 * white field is producing a GOOD tattoo — the white is background and gets
 * keyed. Scoring that white as "light ink" says the opposite, which is exactly
 * the mistake the first version of this function made.
 */
async function metrics(png: Buffer) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const total = w * h;

  // Same 8-point perimeter estimate the server's chromakey uses.
  const samples: Array<[number, number]> = [
    [0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1],
    [Math.floor(w / 2), 0], [Math.floor(w / 2), h - 1],
    [0, Math.floor(h / 2)], [w - 1, Math.floor(h / 2)],
  ];
  let br = 0, bg = 0, bb = 0, opaqueSamples = 0;
  for (const [x, y] of samples) {
    const i = (y * w + x) * 4;
    if (data[i + 3] < 16) continue;
    br += data[i]; bg += data[i + 1]; bb += data[i + 2]; opaqueSamples++;
  }
  const hasKeyableBg = opaqueSamples >= 6;
  if (hasKeyableBg) { br /= opaqueSamples; bg /= opaqueSamples; bb /= opaqueSamples; }
  const T_FADE = 70; // matches server/imaging.ts

  let background = 0, ink = 0, light = 0, subject = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 16) { background++; continue; }
    if (hasKeyableBg) {
      const dr = data[i] - br, dg = data[i + 1] - bg, db = data[i + 2] - bb;
      if (Math.sqrt(dr * dr + dg * dg + db * db) < T_FADE) { background++; continue; }
    }
    subject++;
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    if (lum < 80) ink++;
    else if (lum > 175) light++;
  }
  const pct = (n: number, d: number) => (d ? Math.round((100 * n) / d) : 0);
  return { bgPct: pct(background, total), inkPct: pct(ink, subject), lightPct: pct(light, subject) };
}

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const flag = (name: string) => process.argv.includes(`--${name}`);

async function main() {
  loadEnv();

  const textOnly = flag('text-only');
  const photoOnly = flag('photo-only');
  const only = arg('only')?.split(',').map((s) => s.trim()).filter(Boolean);
  const caseFilter = arg('cases')?.split(',').map((s) => s.trim()).filter(Boolean);

  const candidates: Candidate[] = only
    ? only.map((id) => {
        const c = byId(id);
        if (!c) throw new Error(`unknown candidate "${id}" — known: ${CANDIDATES.map((x) => x.id).join(', ')}`);
        return c;
      })
    : CANDIDATES;

  let cases = await buildCases({
    textOnly,
    photoOnly,
    photos: arg('photos')?.split(',').map((x) => x.trim()).filter(Boolean),
    photoPrompts: arg('photo-prompts')?.split(',').map((x) => x.trim()).filter(Boolean),
    withReferences: !flag('no-references'),
  });
  if (caseFilter) {
    cases = cases.filter((tc) => caseFilter.some((f) => tc.id.includes(f)));
    if (cases.length === 0) throw new Error(`no cases matched --cases ${caseFilter.join(',')}`);
  }
  const photos = inputPhotos();

  // ---- plan ----------------------------------------------------------------
  const pairs = cases.flatMap((tc) =>
    candidates.filter((c) => c.modes.includes(tc.mode)).map((c) => ({ tc, c })),
  );

  console.log(`\ncandidates (${candidates.length}):`);
  for (const c of candidates) console.log(`  ${c.id.padEnd(22)} ${c.rationale}`);

  console.log(`\ncases (${cases.length}):`);
  for (const tc of cases) console.log(`  [${tc.mode}] ${tc.id.padEnd(34)} ${tc.probes}`);

  if (!photoOnly && photos.length === 0 && !textOnly) {
    console.log(
      `\n  note: no photos in ${INPUTS_DIR} — photo→linework cases skipped.` +
        `\n        drop a few .jpg/.png files there and re-run to include them.`,
    );
  }

  console.log(`\n${pairs.length} images would be generated.`);
  console.log(
    '  cost: not estimated here on purpose — per-image pricing moves and this\n' +
      '        harness refuses to print a number it cannot verify. Check the\n' +
      "        provider's pricing page; usage returned per call is recorded in\n" +
      '        results.json so you can price the run exactly after the fact.',
  );

  // Recompute metrics over an existing run without regenerating anything —
  // needed whenever the scoring changes, which it already has once.
  const remeasure = arg('remeasure');
  if (remeasure) {
    const dir = resolve(remeasure);
    const rp = join(dir, 'results.json');
    const parsed = JSON.parse(readFileSync(rp, 'utf8'));
    for (const row of parsed.rows) {
      if (!row.ok || !row.file) continue;
      Object.assign(row, await metrics(readFileSync(join(dir, row.file))));
      console.log(`${row.caseId} × ${row.candidateId}: bg ${row.bgPct}% ink ${row.inkPct}% light ${row.lightPct}%`);
    }
    writeFileSync(rp, JSON.stringify(parsed, null, 2));
    writeFileSync(join(dir, 'index.html'), sheet(parsed.cases as TestCase[], candidates, parsed.rows));
    console.log(`\nrewrote ${join(dir, 'index.html')}\n`);
    return;
  }

  if (!flag('run')) {
    console.log('\ndry run (no --run) — nothing generated, nothing spent.\n');
    return;
  }

  // ---- run -----------------------------------------------------------------
  const runDir = arg('resume')
    ? resolve(arg('resume')!)
    : join(BAKEOFF_DIR, new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
  mkdirSync(runDir, { recursive: true });
  console.log(`\nwriting to ${runDir}\n`);

  type Row = {
    caseId: string;
    candidateId: string;
    mode: string;
    ok: boolean;
    ms?: number;
    bytes?: number;
    file?: string;
    error?: string;
    usage?: unknown;
    bgPct?: number;
    inkPct?: number;
    lightPct?: number;
  };
  const resultsPath = join(runDir, 'results.json');
  const rows: Row[] = existsSync(resultsPath)
    ? (JSON.parse(readFileSync(resultsPath, 'utf8')).rows as Row[])
    : [];

  const save = () =>
    writeFileSync(
      resultsPath,
      JSON.stringify({ generatedAt: new Date().toISOString(), rows, cases, candidates: candidates.map((c) => ({ id: c.id, label: c.label, rationale: c.rationale })) }, null, 2),
    );

  let n = 0;
  for (const { tc, c } of pairs) {
    n++;
    const file = `${tc.id}__${c.id}.png`;
    const outPath = join(runDir, file);
    const tag = `[${n}/${pairs.length}] ${tc.id} × ${c.id}`;

    if (existsSync(outPath)) {
      console.log(`${tag} — already on disk, skipping`);
      continue;
    }

    let source: { buffer: Buffer; mime: string } | undefined;
    if (tc.mode === 'photo' && tc.sourceFile) {
      source = {
        buffer: readFileSync(join(INPUTS_DIR, tc.sourceFile)),
        mime: MIME[extname(tc.sourceFile).toLowerCase()],
      };
    }

    try {
      process.stdout.write(`${tag} … `);
      const r = await c.run(
        { prompt: tc.prompt, widthCm: tc.widthCm, heightCm: tc.heightCm, source },
        tc.mode,
      );
      writeFileSync(outPath, r.png);
      const m = await metrics(r.png);
      rows.push({ caseId: tc.id, candidateId: c.id, mode: tc.mode, ok: true, ms: r.ms, bytes: r.png.length, file, usage: r.usage, ...m });
      console.log(
        `ok ${(r.ms / 1000).toFixed(1)}s  bg ${m.bgPct}%  ink ${m.inkPct}%  light ${m.lightPct}%`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      rows.push({ caseId: tc.id, candidateId: c.id, mode: tc.mode, ok: false, error: message });
      console.log(`FAILED — ${message}`);
    }
    save();
  }

  writeFileSync(join(runDir, 'index.html'), sheet(cases, candidates, rows));
  save();
  console.log(`\ndone. open ${join(runDir, 'index.html')}\n`);
}

// --- contact sheet ----------------------------------------------------------
function sheet(
  cases: TestCase[],
  candidates: Candidate[],
  rows: Array<{
    caseId: string;
    candidateId: string;
    ok: boolean;
    ms?: number;
    file?: string;
    error?: string;
    bgPct?: number;
    inkPct?: number;
    lightPct?: number;
  }>,
): string {
  const find = (caseId: string, candId: string) => rows.find((r) => r.caseId === caseId && r.candidateId === candId);
  const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);

  const body = cases
    .map((tc) => {
      const cells = candidates
        .filter((c) => c.modes.includes(tc.mode))
        .map((c) => {
          const r = find(tc.id, c.id);
          const warn = (r?.inkPct ?? 100) < 25 ? ' warn' : '';
          const inner = r?.ok && r.file
            ? `<img src="${esc(r.file)}" loading="lazy"><div class="meta${warn}">` +
              `${((r.ms ?? 0) / 1000).toFixed(1)}s · bg ${r.bgPct}% · ink ${r.inkPct}% · light ${r.lightPct}%` +
              `${warn ? '<br>low ink — would barely read on skin' : ''}</div>`
            : `<div class="fail">${esc(r?.error ?? 'not run')}</div>`;
          return `<figure><figcaption>${esc(c.label)}</figcaption>${inner}</figure>`;
        })
        .join('');
      return `<section>
  <h2>${esc(tc.id)} <span class="mode">${tc.mode}</span></h2>
  <p class="probes">${esc(tc.probes)}</p>
  ${tc.referenceDescription !== undefined
    ? `<p class="refdesc"><strong>the whole image became this sentence:</strong> ${esc(tc.referenceDescription || '(empty)')}</p>`
    : ''}
  ${tc.sourceFile ? `<p class="src">source: <code>${esc(tc.sourceFile)}</code></p>` : ''}
  <details><summary>prompt</summary><pre>${esc(tc.prompt)}</pre></details>
  <div class="row">${cells}</div>
</section>`;
    })
    .join('\n');

  return `<!doctype html><meta charset="utf-8"><title>ink. model bake-off</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0; padding: 24px; background: Canvas; color: CanvasText; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .lede { opacity: .7; margin: 0 0 28px; max-width: 70ch; }
  section { border-top: 1px solid color-mix(in srgb, CanvasText 15%, transparent); padding: 20px 0; }
  h2 { font-size: 15px; margin: 0 0 2px; font-family: ui-monospace, monospace; }
  .mode { font-size: 11px; opacity: .6; text-transform: uppercase; letter-spacing: .08em; }
  .probes { margin: 0 0 10px; opacity: .75; max-width: 80ch; }
  .refdesc { margin: 0 0 8px; max-width: 90ch; font-size: 13px; padding: 8px 10px; border-radius: 6px;
             background: color-mix(in srgb, #c0392b 10%, transparent); }
  .src { margin: 0 0 8px; font-size: 12px; opacity: .6; }
  details { margin-bottom: 12px; }
  summary { cursor: pointer; font-size: 12px; opacity: .6; }
  pre { white-space: pre-wrap; font-size: 11px; opacity: .8; background: color-mix(in srgb, CanvasText 6%, transparent); padding: 10px; border-radius: 6px; max-width: 100ch; }
  .row { display: flex; gap: 14px; overflow-x: auto; padding-bottom: 6px; }
  figure { margin: 0; flex: 0 0 260px; }
  figcaption { font-size: 11px; font-family: ui-monospace, monospace; opacity: .8; margin-bottom: 6px; }
  img { width: 260px; height: 340px; object-fit: contain;
        background: repeating-conic-gradient(#0002 0 25%, transparent 0 50%) 50%/16px 16px;
        border: 1px solid color-mix(in srgb, CanvasText 15%, transparent); border-radius: 6px; }
  .meta { font-size: 11px; opacity: .6; margin-top: 4px; font-family: ui-monospace, monospace; }
  .meta.warn { opacity: 1; color: #c0392b; }
  .fail { width: 260px; height: 340px; display: grid; place-items: center; text-align: center; padding: 12px;
          font-size: 11px; color: #c0392b; border: 1px dashed #c0392b66; border-radius: 6px; }
</style>
<h1>ink. — model bake-off</h1>
<p class="lede">Same prompts the app actually sends, same sizes, one row per case.
Backgrounds are shown on a checkerboard so you can see what is genuinely transparent.
Judge line quality, stencil-readiness, and whether it survives at skin scale — not prettiness.
<br><strong>bg</strong> = what the server's chromakey would remove. <strong>ink</strong> = of the mark-making
that survives keying, how much is dark enough to read as tattoo ink; under 25% is flagged, because a
light-toned piece is close to invisible on skin no matter how pretty the drawing is.</p>
${body}`;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
