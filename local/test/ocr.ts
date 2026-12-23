// pdf_ocr without its engine: page ranges, image clean-up, the geometry that
// puts the invisible words back on the printed ones, the installer's checks
// (nothing is written when a download does not match), and the tool's answer
// when the engine is missing (an install line, never a download).
import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { check, done, initialized, startClient, tmpDir } from "./_support.js";
import { parsePages, MAX_PAGES_PER_CALL, ocrLimits, PAGE_SECONDS, CALL_SECONDS, LAYER_SECONDS, OPEN_SECONDS, pdfOcrTool, MAX_OUTPUT_PDF_BYTES, MAX_PDF_BYTES } from "../ocr/tool.js";
import { busiestWindow, inkRatio, isWhite, median3, prepare, PRINT_CONTRAST, printRatio, quarterTurn, rotate, skewAngle, stretch, type Gray } from "../ocr/image.js";
import { BLANK_INK } from "../ocr/ocr.js";
import { greyScan } from "./_ocr-fixtures.js";
import { displayToUser, toPageImage } from "../ocr/pdf.js";
import { engineDir, installEngine, PACKAGES, removeEngine, untar, ENGINE_LAYOUT } from "../ocr/engine.js";

// --- page ranges
check(parsePages(undefined, 30).join() === Array.from({ length: MAX_PAGES_PER_CALL }, (_, i) => i + 1).join(), "default: the first pages up to the limit");
check(parsePages("", 3).join() === "1,2,3", "default on a short document: all of it");
check(parsePages("3,1-2, 7-8", 10).join() === "1,2,3,7,8", "lists and ranges, sorted and unique");
check(parsePages("5-99", 7).join() === "5,6,7", "a range past the end stops at the last page");

// --- time limits (review A1)
check(ocrLimits({}).pageSeconds === PAGE_SECONDS && ocrLimits({}).callSeconds === CALL_SECONDS, `default limits: ${PAGE_SECONDS} s a page, ${CALL_SECONDS} s a call`);
check(ocrLimits({ TOOLSNAP_OCR_PAGE_SECONDS: "1", TOOLSNAP_OCR_CALL_SECONDS: "99999" }).pageSeconds === 5 && ocrLimits({ TOOLSNAP_OCR_CALL_SECONDS: "99999" }).callSeconds === 600, "limits from the environment stay within 5-600 s");
check(ocrLimits({ TOOLSNAP_OCR_PAGE_SECONDS: "abc" }).pageSeconds === PAGE_SECONDS, "a limit that is not a number is ignored");
check(PAGE_SECONDS < CALL_SECONDS, "a page's limit fits inside a call's");
check(OPEN_SECONDS < CALL_SECONDS && CALL_SECONDS + LAYER_SECONDS <= 55, `a whole call ends before the 60 s at which MCP clients give up (${CALL_SECONDS} + ${LAYER_SECONDS} s)`);
check(MAX_OUTPUT_PDF_BYTES < MAX_PDF_BYTES, "output_path takes smaller PDFs than reading alone (review M2)");
const props = (pdfOcrTool.inputSchema as { properties: Record<string, unknown> }).properties;
check("force_ocr" in props, "force_ocr is offered (review M3)");
for (const s of ["timeout", "not_processed", "too_large"]) check(pdfOcrTool.description.includes(s), `the description names the ${s} status`);
for (const bad of ["0", "3-1", "a", "1-", "-2"]) {
  let threw = false;
  try {
    parsePages(bad, 10);
  } catch {
    threw = true;
  }
  check(threw, `pages "${bad}" is refused`);
}
let past = false;
try {
  parsePages("11", 10);
} catch (e) {
  past = /has 10 pages/.test(String(e));
}
check(past, "a page past the end says how many there are");

// --- image clean-up: a page of horizontal "lines" tilted by 3 degrees is measured as such and straightened
function linesPage(w = 600, h = 800): Gray {
  const px = new Uint8Array(w * h).fill(255);
  for (let y = 60; y < h - 60; y += 24) for (let x = 60; x < w - 60; x++) if ((x >> 3) % 5) for (let d = 0; d < 6; d++) px[(y + d) * w + x] = 0;
  return { width: w, height: h, px };
}
const flat = linesPage();
const tilted = rotate(flat, 3);
const measured = skewAngle(tilted);
check(Math.abs(Math.abs(measured) - 3) <= 0.3, `skew of a page tilted 3 degrees measured as ${measured}`);
check(Math.abs(skewAngle(rotate(tilted, -measured))) <= 0.3, "rotate(image, -skew) straightens it");
check(skewAngle(flat) === 0, "a straight page measures 0");
const grey: Gray = { width: 4, height: 1, px: Uint8Array.from([90, 120, 200, 210]) };
stretch(grey);
check(grey.px[0] === 0 && grey.px[3] === 255, "contrast stretch takes a grey photocopy to black and white");
const q = quarterTurn({ width: 3, height: 2, px: Uint8Array.from([1, 2, 3, 4, 5, 6]) });
check(q.width === 2 && q.height === 3 && q.px.join() === "4,1,5,2,6,3", "quarter turn clockwise");

// --- the sample that tells which way up a page is: the part with most print, and never a dark picture
{
  const w = 1000, h = 1400;
  const page: Gray = { width: w, height: h, px: new Uint8Array(w * h).fill(255) };
  const fill = (x0: number, y0: number, x1: number, y1: number, on: (x: number, y: number) => boolean) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (on(x, y)) page.px[y * w + x] = 0;
  };
  fill(0, 0, 400, 400, () => true); // a black picture
  fill(500, 900, 1000, 1400, (x, y) => y % 20 < 4 && x % 5 < 3); // print
  const s = busiestWindow(page, 500);
  const dark = s.px.reduce((n, v) => n + (v < 128 ? 1 : 0), 0) / s.px.length;
  check(s.width === 500 && s.height === 500 && dark > 0.1 && dark < 0.14 && s.px.slice(0, 5).join() === "0,0,0,255,255", `the sample is the printed corner, not the picture (${(dark * 100).toFixed(0)} % ink)`);
  const small = busiestWindow({ width: 300, height: 120, px: new Uint8Array(300 * 120).fill(255) }, 500);
  check(small.width === 300 && small.height === 100, "a page smaller than the sample gives what it has");
  check(!isWhite(page) && isWhite({ width: 2, height: 1, px: Uint8Array.from([255, 255]) }) && !isWhite({ width: 2, height: 1, px: Uint8Array.from([255, 254]) }), "a page is white only if every pixel is");
}

// --- what counts as print: not the shade, the grain or the other side of a grey scan (third pass, R1)
{
  const w = 1200, h = 1600;
  const line = (i: number) => {
    const x = i % w, y = Math.floor(i / w);
    return y >= 800 && y < 824 && x >= 100 && x < 1000 && x % 8 < 4 ? 1 : 0; // one printed line, 0.6 % of the page
  };
  const page = (ink: (i: number) => number, o = {}): Gray => {
    const g = { width: w, height: h, px: greyScan(w, h, ink, o) };
    median3(g);
    return g;
  };
  const print = (g: Gray) => printRatio(g, PRINT_CONTRAST);
  for (const [name, g] of [
    ["a light that falls 60 levels", page(() => 0, { fall: 60 })],
    ["coarse grain", page(() => 0, { grain: 12 })],
    ["the other side showing through", page((i) => (Math.floor(i / w) % 30 < 12 && i % 8 < 4 ? 20 : 0))],
  ] as const) check(print(g) < BLANK_INK, `${name} is not print (${print(g).toFixed(5)})`);
  for (const [name, ink] of [["black", 200], ["light grey", 60]] as const) {
    const g = page((i) => line(i) * ink);
    check(print(g) > BLANK_INK * 5, `one ${name} line on grey paper is print (${print(g).toFixed(5)})`);
  }
  const clean = prepare(page((i) => line(i) * 200, { fall: 40, grain: 6 })).image;
  const ink = inkRatio(clean);
  check(ink > 0.003 && ink < 0.012 && clean.px.filter((v) => v > 250).length > clean.px.length * 0.97, `the paper around a single line turns white, not black (${(ink * 100).toFixed(2)} % ink)`);
  // Low contrast is not next to no print (fourth pass, S1): light print on amber keeps its ground, a wide pale stroke its inside.
  const text = (i: number) => (Math.floor(i / w) % 30 < 12 && i % 8 < 4 ? 1 : 0);
  const amber = prepare(page((i) => -60 * text(i), { paper: 190, fall: 0, grain: 1 })).image;
  check(inkRatio(amber) > 0.7, `white print on amber: the ground turns black, the print white (${(inkRatio(amber) * 100).toFixed(0)} % ink)`);
  const stroke = (i: number) => (Math.floor(i / w) >= 700 && Math.floor(i / w) < 850 && i % w >= 580 && i % w < 620 ? 1 : 0);
  const title = prepare(page((i) => 65 * stroke(i))).image;
  let inside = 0;
  for (let y = 705; y < 845; y++) for (let x = 585; x < 615; x++) if (title.px[y * w + x] < 128) inside++;
  check(inside > 140 * 30 * 0.98, `a pale stroke wider than a cell stays solid (${((inside / (140 * 30)) * 100).toFixed(0)} %)`);
}

// --- geometry: a point of the image Tesseract read goes back to the same spot of the page image
{
  const layer = { width: 600, height: 800, skew: 0, quarter: 1 };
  // In the turned image (800 wide, 600 high), the point (x', y') came from (y', 800 - x') of the page.
  const [x, y] = toPageImage(layer, 100, 50);
  check(x === 50 && y === 700, `quarter turn undone: (100,50) -> (${x},${y})`);
  const [vx, vy] = toPageImage(layer, 1, 0, false);
  check(vx === 0 && vy === -1, "reading direction of a page turned once points up in the page image");
  const [x2, y2] = toPageImage({ width: 600, height: 800, skew: 0, quarter: 2 }, 100, 50);
  check(x2 === 500 && y2 === 750, `half turn undone: (${x2},${y2})`);
  const [x0, y0] = toPageImage({ width: 600, height: 800, skew: 0 }, 123, 456);
  check(x0 === 123 && y0 === 456, "no skew, no turn: unchanged");
  const [cx, cy] = toPageImage({ width: 600, height: 800, skew: 2 }, 300, 400);
  check(Math.abs(cx - 300) < 1e-9 && Math.abs(cy - 400) < 1e-9, "the centre does not move with the deskew");
}
{
  const box = { x: 10, y: 20, width: 600, height: 800 };
  const at = (m: number[], x: number, y: number) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  // displayed top-left corner of a page rotated 90: the unrotated top-left (x, y + h)
  check(at(displayToUser(90, box), 800, 600).join() === "10,820", "/Rotate 90: displayed top-right is the unrotated top-left");
  check(at(displayToUser(0, box), 0, 0).join() === "10,20", "/Rotate 0: crop box origin");
  check(at(displayToUser(180, box), 0, 0).join() === "610,820", "/Rotate 180");
  check(at(displayToUser(270, box), 0, 0).join() === "10,820", "/Rotate 270");
}

// --- the engine's folder and its installer
check(engineDir({ TOOLSNAP_OCR_DIR: "/x/y" }, "linux", "/home/u") === path.resolve("/x/y", ENGINE_LAYOUT), "TOOLSNAP_OCR_DIR wins");
check(engineDir({}, "darwin", "/Users/u") === path.join("/Users/u", "Library", "Caches", "toolsnap", "ocr", ENGINE_LAYOUT), "macOS: ~/Library/Caches");
check(engineDir({ XDG_CACHE_HOME: "/c" }, "linux", "/home/u") === path.join("/c", "toolsnap", "ocr", ENGINE_LAYOUT), "Linux: XDG_CACHE_HOME");
check(engineDir({ LOCALAPPDATA: "C:\\L" }, "win32", "C:\\U").startsWith("C:\\L"), "Windows: LOCALAPPDATA");
check(PACKAGES.every((p) => p.url.startsWith("https://registry.npmjs.org/") && /^sha512-/.test(p.integrity) && p.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256))), "every source is a pinned npm tarball with sha512 and sha256 per file");

// a tiny tarball, built by hand
function tarOf(files: Record<string, string>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const [name, body] of Object.entries(files)) {
    const h = new Uint8Array(512);
    const put = (s: string, o: number) => h.set(new TextEncoder().encode(s), o);
    put(name, 0);
    put("0000644\0", 100);
    put(body.length.toString(8).padStart(11, "0") + "\0", 124);
    h[156] = 48;
    put("ustar\0", 257);
    blocks.push(h);
    const b = new Uint8Array(Math.ceil(body.length / 512) * 512);
    b.set(new TextEncoder().encode(body));
    blocks.push(b);
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((s, b) => s + b.length, 0));
  let o = 0;
  for (const b of blocks) (out.set(b, o), (o += b.length));
  return out;
}
const t = untar(tarOf({ "package/a.txt": "hello", "package/b/c.bin": "x".repeat(700) }));
check(new TextDecoder().decode(t.get("package/a.txt")) === "hello" && t.get("package/b/c.bin")?.length === 700, "untar reads regular files");

{
  const dir = path.join(await tmpDir(), "engine");
  let asked = 0;
  const fakeFetch = (async () => {
    asked++;
    return new Response(gzipSync(tarOf({ "package/tesseract-core-simd-lstm.wasm": "not the real one" })));
  }) as unknown as typeof fetch;
  let msg = "";
  try {
    await installEngine({ langs: ["eng"], dir, fetch: fakeFetch });
  } catch (e) {
    msg = String(e);
  }
  check(/integrity check failed/.test(msg) && /Nothing was installed/.test(msg), "a tarball that is not the pinned one is refused");
  check(asked === 1, "it stops at the first bad download");
  const left = await readdir(dir).catch(() => []);
  check(left.length === 0, "and writes nothing");
}

// --- ocr remove takes away its own files and nothing else (second review, N13)
{
  const dir = path.join(await tmpDir(), "engine");
  await mkdir(path.join(dir, "licenses"), { recursive: true });
  for (const f of ["pdfium.wasm", "NOTICE.txt", "eng.traineddata.gz.0a1b2c3d.tmp", "licenses/pdfium.LICENSE.md", "mine.txt"]) await writeFile(path.join(dir, f), "x");
  const { kept } = await removeEngine(dir);
  check(kept.join() === "mine.txt" && (await readdir(dir)).join() === "mine.txt", `the engine is removed, a file of the user's stays (${kept.join()})`);
  await writeFile(path.join(dir, "pdfium.wasm"), "x");
  await unlink(path.join(dir, "mine.txt"));
  check((await removeEngine(dir)).kept.length === 0 && (await readdir(path.dirname(dir))).length === 0, "with nothing else in it, the folder goes too");
  check((await removeEngine(dir)).kept.length === 0, "removing it twice is not an error");
}

// --- the tool through the built companion, with no engine installed
{
  const root = await tmpDir();
  const empty = path.join(await tmpDir(), "no-engine");
  await mkdir(empty);
  await writeFile(path.join(root, "scan.pdf"), "%PDF-1.4\n%%EOF\n");
  const c = startClient(["--offline", "--root", root], { env: { ...process.env, TOOLSNAP_OCR_DIR: empty } });
  await initialized(c);
  const list = await c.call("tools/list");
  const def = list.result.tools.find((x: { name: string }) => x.name === "pdf_ocr");
  check(!!def, "pdf_ocr is listed offline");
  check(def && def.inputSchema.required.includes("path") && /\.pdf/.test(def.inputSchema.properties.output_path.description), "its output_path is a .pdf");
  const r = await c.tool("pdf_ocr", { path: "scan.pdf" });
  check(r.isError && /toolsnap ocr install/.test(r.text) && /not installed/.test(r.text), "without the engine it answers with the install command");
  check(!/fetch|download(ed|ing)/i.test(r.text.replace(/optional download/, "")), "and does not try to download anything");
  const bad = await c.tool("pdf_ocr", { path: "scan.pdf", output_path: "out.txt" });
  check(bad.isError && /\.pdf/.test(bad.text), "output_path must end in .pdf");
  const outside = await c.tool("pdf_ocr", { path: "/etc/hosts" });
  check(outside.isError, "a file outside the shared folders is refused");
  check(!(await readdir(empty)).length, "the engine folder stays empty");
  await c.close();
}

done();
