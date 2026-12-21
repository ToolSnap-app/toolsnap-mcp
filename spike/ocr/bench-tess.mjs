// Fase OCR, brazo A: tesseract.js (WASM) on every case of the manifests.
// Pages are rendered with PDFium in WASM (@hyzyla/pdfium) at RENDER_DPI and
// handed to Tesseract as a greyscale PGM (Leptonica reads it; no PNG encoder
// needed). Writes out/<engine>/<id>.txt, .meta.json (seconds, rss) and
// .words.json (word boxes in PDF points, for the searchable-PDF test).
// Usage: node bench-tess.mjs <workdir> <engine-name> <langs: auto|eng+spa> [dpi]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { createWorker } from "tesseract.js";
import { PDFiumLibrary } from "@hyzyla/pdfium";

const [W, ENGINE, LANGS = "auto", DPI = "300", PSM = "3", PRE = "none", ONLY = ""] = process.argv.slice(2);
const RENDER_DPI = Number(DPI);
const outDir = path.join(W, "out", ENGINE);
mkdirSync(outDir, { recursive: true });
const cachePath = path.join(W, "tessdata-cache");
mkdirSync(cachePath, { recursive: true });

const cases = [];
for (const m of ["manifest-synthetic.json", "manifest-real.json"]) {
  const p = path.join(W, m);
  if (existsSync(p)) cases.push(...JSON.parse(readFileSync(p, "utf8")).cases);
}

function toPgm(o) {
  const { width, height, data } = o;
  const header = Buffer.from(`P5\n${width} ${height}\n255\n`, "ascii");
  const px = Buffer.alloc(width * height);
  for (let i = 0, j = 0; i < px.length; i++, j += 4) px[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
  if (PRE.includes("median")) median3(px, width, height);
  { let ink = 0; for (let i = 0; i < px.length; i += 7) if (px[i] < 128) ink++; inkRatio = ink / (px.length / 7); }
  if (PRE.includes("stretch")) stretch(px);
  let out = px, w = width, h = height;
  if (PRE.includes("deskew")) {
    const a = skewAngle(px, width, height);
    lastAngle = a;
    if (Math.abs(a) >= 0.3) out = rotate(px, width, height, -a);
  }
  return Buffer.concat([Buffer.from(`P5\n${w} ${h}\n255\n`, "ascii"), out]);
}

let lastAngle = 0, inkRatio = 0, fallbacks = 0;
// Skew by projection profile: on a 1/4 downsample, binarised, the angle in
// [-6, 6] degrees whose horizontal projection has the most variance.
function skewAngle(px, w, h) {
  const f = 4, sw = Math.floor(w / f), sh = Math.floor(h / f);
  const pts = [];
  for (let y = 0; y < sh; y++)
    for (let x = 0; x < sw; x++) if (px[y * f * w + x * f] < 128) pts.push(x, y);
  if (pts.length < 200) return 0;
  const score = (deg) => {
    const t = (deg * Math.PI) / 180, s = Math.sin(t), c = Math.cos(t);
    const bins = new Float64Array(sh * 2 + sw);
    for (let i = 0; i < pts.length; i += 2) bins[Math.round(pts[i + 1] * c - pts[i] * s + sw)]++;
    let sum = 0, sq = 0;
    for (const v of bins) { sum += v; sq += v * v; }
    return sq - (sum * sum) / bins.length;
  };
  let best = 0, bestS = -1;
  for (let d = -6; d <= 6; d += 0.5) { const v = score(d); if (v > bestS) { bestS = v; best = d; } }
  for (let d = best - 0.5; d <= best + 0.5; d += 0.1) { const v = score(d); if (v > bestS) { bestS = v; best = d; } }
  return Math.round(best * 10) / 10;
}
// Rotate about the centre by deg (bilinear), same canvas, white fill.
function rotate(px, w, h, deg) {
  const t = (deg * Math.PI) / 180, s = Math.sin(t), c = Math.cos(t), cx = w / 2, cy = h / 2;
  const out = Buffer.alloc(w * h, 255);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const dx = x - cx, dy = y - cy;
      const sx = c * dx + s * dy + cx, sy = -s * dx + c * dy + cy;
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      if (x0 < 0 || y0 < 0 || x0 >= w - 1 || y0 >= h - 1) continue;
      const fx = sx - x0, fy = sy - y0, i = y0 * w + x0;
      out[y * w + x] = (px[i] * (1 - fx) + px[i + 1] * fx) * (1 - fy) + (px[i + w] * (1 - fx) + px[i + w + 1] * fx) * fy;
    }
  return out;
}
// Contrast stretch: 1st percentile to 0, 99th to 255 (a grey photocopy background becomes white).
function stretch(px) {
  const h = new Uint32Array(256);
  for (const v of px) h[v]++;
  let lo = 0, hi = 255, acc = 0;
  const n = px.length;
  for (; lo < 255 && (acc += h[lo]) < n * 0.01; lo++);
  acc = 0;
  for (; hi > 0 && (acc += h[hi]) < n * 0.01; hi--);
  if (hi - lo < 16) return;
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.max(0, Math.min(255, Math.round(((v - lo) * 255) / (hi - lo))));
  for (let i = 0; i < n; i++) px[i] = lut[px[i]];
}
// 3x3 median: removes salt-and-pepper speckle.
function median3(px, w, h) {
  const src = Uint8Array.from(px), win = new Uint8Array(9);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      let k = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) win[k++] = src[(y + dy) * w + x + dx];
      win.sort();
      px[y * w + x] = win[4];
    }
}

const lib = await PDFiumLibrary.init();
const workers = new Map();
async function workerFor(langs) {
  if (!workers.has(langs)) {
    const t0 = performance.now();
    const w = await createWorker(langs.split("+"), 1, { langPath: path.join(W, "lang"), cacheMethod: "none", gzip: false });
    await w.setParameters({ tessedit_pageseg_mode: PSM });
    console.error(`worker ${langs} ready in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    workers.set(langs, w);
  }
  return workers.get(langs);
}

let peakRss = 0;
const tick = setInterval(() => (peakRss = Math.max(peakRss, process.memoryUsage().rss)), 50);
for (const c of cases) {
  if (ONLY && !ONLY.split(",").includes(c.id)) continue;
  const langs = LANGS === "auto" ? (c.lang === "es" ? "spa" : "eng") : LANGS;
  const worker = await workerFor(langs);
  const doc = await lib.loadDocument(readFileSync(path.join(W, c.pdf)));
  const texts = [], words = [];
  const t0 = performance.now();
  let renderMs = 0;
  for (const page of doc.pages()) {
    const r0 = performance.now();
    const img = await page.render({ scale: RENDER_DPI / 72, render: (o) => toPgm(o) });
    renderMs += performance.now() - r0;
    let { data } = await worker.recognize(Buffer.from(img.data), {}, { text: true, blocks: true });
    // Auto layout found almost nothing on a page with ink: read it as one block.
    if (PRE.includes("fallback") && data.text.trim().length < 200 && inkRatio > 0.02) {
      await worker.setParameters({ tessedit_pageseg_mode: "6" });
      ({ data } = await worker.recognize(Buffer.from(img.data), {}, { text: true, blocks: true }));
      await worker.setParameters({ tessedit_pageseg_mode: PSM });
      fallbacks++;
    }
    texts.push(data.text);
    const k = 72 / RENDER_DPI;
    for (const b of data.blocks ?? [])
      for (const p of b.paragraphs ?? [])
        for (const l of p.lines ?? [])
          for (const w of l.words ?? [])
            words.push({ page: page.number + 1, text: w.text, conf: Math.round(w.confidence), x0: w.bbox.x0 * k, y0: w.bbox.y0 * k, x1: w.bbox.x1 * k, y1: w.bbox.y1 * k });
    page.close();
  }
  const seconds = (performance.now() - t0) / 1000;
  const fb = fallbacks; fallbacks = 0;
  doc.destroy();
  writeFileSync(path.join(outDir, `${c.id}.txt`), texts.join("\n"));
  writeFileSync(path.join(outDir, `${c.id}.words.json`), JSON.stringify(words));
  writeFileSync(path.join(outDir, `${c.id}.meta.json`), JSON.stringify({ angle: lastAngle, fallbacks: fb, seconds, render_seconds: renderMs / 1000, langs, rss_mb: Math.round(peakRss / 1e6) }));
  console.error(`${c.id} ${langs} ${seconds.toFixed(1)} s (render ${(renderMs / 1000).toFixed(2)}) rss ${Math.round(peakRss / 1e6)} MB`);
}
clearInterval(tick);
for (const w of workers.values()) await w.terminate();
lib.destroy();
console.error(`peak rss ${Math.round(peakRss / 1e6)} MB`);
