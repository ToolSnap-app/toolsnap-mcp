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
import { BLANK_INK, hasWords, readingScore } from "../ocr/ocr.js";
import { greyScan } from "./_ocr-fixtures.js";
import { displayToUser, toPageImage } from "../ocr/pdf.js";
import { engineDir, installEngine, PACKAGES, removeEngine, untar, ENGINE_LAYOUT } from "../ocr/engine.js";

// --- page ranges
check(parsePages(undefined, 30).join() === Array.from({ length: MAX_PAGES_PER_CALL }, (_, i) => i + 1).join(), "default: the first pages up to the limit");
check(parsePages("", 3).join() === "1,2,3", "default on a short document: all of it");
check(parsePages("3,1-2, 7-8", 10).join() === "1,2,3,7,8", "lists and ranges, sorted and unique");
check(parsePages("5-99", 7).join() === "5,6,7", "a range past the end stops at the last page");

// --- which reading of a sparse page is kept. Real readings (text, confidence) of scanned books of 1906 and 1923, all three with little text.
const asWords = (r: [string, number][]) => r.map(([text, confidence]) => ({ text, confidence }));
const titleAuto = asWords([["4", 73], ["-", 74], ["ALVAREZ", 96], ["QUINTERO", 96], ["D", 91], ["LA", 96], ["REAL", 95], ["ACADEMIA", 95], ["ESPAÑOLA", 94], ["GANAS", 96], ["DE", 93], ["RENIR", 90], ["ENTREMES", 91], ["MADRID", 96], ["1923", 89]]);
const titleBlock = asWords([["al", 56], ["A", 62], ["Y;", 0], ["4944", 91], ["SERAFÍN", 91], ["Y", 96], ["JOAQUÍN", 96], ["ÁLVAREZ", 96], ["QUINTERO", 96], ["r", 67], ["DE", 96], ["LA", 96], ["REAL", 96], ["ACADEMIA", 96], ["ESPAÑOLA", 96], ["Es", 7], ["ENTREMÉS", 91], ["»|", 56], ["MADRID", 96], ["1923", 95]]);
check(titleBlock.map((w) => w.text).join(" ").length > titleAuto.map((w) => w.text).join(" ").length && !titleBlock.some((w) => w.text === "GANAS"), "the longer reading of this title page is the one without the title");
check(readingScore(titleAuto) > 0 && readingScore(titleAuto) > readingScore(titleBlock.filter((w) => w.confidence < 60)), "noise counts against a reading, words read well count for it");
const oneTitle = asWords([["LA", 95], ["CASA", 95], ["DE", 95], ["LA", 93], ["JUERGA", 91], ["Py", 19]]);
const oneTitleNoise = asWords([["RST", 29], ["ET", 3], ["HF", 35], ["v", 57], ["RTE", 31], ["AZ", 41], ["EU", 28], ["E", 40], ["4", 48], ["4", 82], ["7", 56], ["A", 29], ["7", 56], [">", 49], ["a", 36], ["NATA", 10], ["A", 20], ["AAA", 30], ["-", 81], ["VIE", 46], ["—", 38], ["TA", 32], ["—", 51], ["»", 41], ["Y", 35], ["ri", 36], ["3", 46], [",", 80], ["ve", 40], ["Un", 47], ["-", 28], ["«", 59], ["ne", 55], ["r", 56], ["ve", 58], ["S", 0], ["9", 0], ["=", 39], ["WT", 43], ["5", 28], ["5", 30], ["-", 68], ["i", 37], ["dos", 55], ["pi", 44], ["E", 26], ["h", 16], ["~", 49], ["f", 91], ["—", 34], ["LE", 31], ["“UA", 41], ["4", 52], ["-", 90], ["-", 87], [">", 25], ["+", 71], ["—", 32], ["T0n", 0], ["~", 48], ["s", 48], [",", 58], [".", 48], ["’", 29], ["-", 32], ["E", 13], ["4", 75], [".", 3], [">", 59], ["y", 47], [".", 43], ["Lae", 23], ["ES", 20], ["ea", 9], ["-", 0], [":", 15], ["¿", 24], ["w", 56], ["4", 16], ["y", 55], ["+", 47], ["E", 50], ["Fa", 44], [",", 4], ["an", 54], ["A", 45], ["Ls", 50], ["E", 44], ["al", 50], [":", 23], ["7", 75], ["FT", 29], [":", 89], ["»", 87], ["q", 64], ["o", 21], ["_", 0], ["E", 9], ["\\", 90], ["a", 77], ["+A", 45], [".", 63], [".", 0], ["~", 88], [">)", 72], ["e:", 8], ["t", 70], ["La", 4], ["SE", 23], ["A", 71], ["E", 61], ["E", 66], ["dar", 44], ["J", 23], [".", 30], ["Ea", 8], ["%", 67], ["¥", 81], ["é", 40], ["or", 53], ["Ja", 72], ["a", 59], [".\\", 19], ["-", 48], [".", 36], ["’", 82], ["Es", 0], [".", 61], [":", 17], ["y", 63], ["JO", 23], ["Bh", 5], [".", 67], [";", 40], ["de,", 34], ["40077", 61], ["Rate", 38], ["7", 38], ["J", 44], ["ds", 47], ["x", 76], ["|", 79], ["i$", 17], ["by", 27], ["v", 75], ["—", 61], ["-", 48], ["o.", 29], ["\\", 86], ["RK", 0], ["A", 40], ["ad", 73], ["-", 47], ["-", 36], ["a", 11], ["ped", 45], ["*", 86], ["~", 88], ["“", 39], ["A;", 35], ["De,", 62], ["Y", 57], ["’", 73], ["—", 57], ["©", 32], [".", 35], ["A", 1], ["y", 8], ["e", 34], ["MA", 54], [",", 79], ["1", 64], ["\\", 72], ["a", 35], ["—", 45], ["1", 51], ["2", 58], ["s", 46], ["Le", 51], ["4", 93], [",", 74], ["e's,", 37], ["a", 53], ["7", 24], ["BA.", 34], ["+", 61], ["\\", 91], ["a", 56], ["Y", 56], ["—", 43], ["PA", 51], [">", 42], ["--.", 0], ["ake", 18], [".", 86], ["i", 47], ["]", 56], [">", 45], ["21", 24], ["-", 0], ["E", 39], [";", 37], ["-", 81], ["NE", 69], ["E", 52], ["k", 55], ["’", 2], ["..", 30], ["NAL", 46], ["y", 51], [":", 56], ["As", 35], ["r", 66], ["De", 7], ["-—", 46], [".", 48], ["Ha", 29], [":", 82], ["3", 24], ["1", 55], ["N", 32], [".", 79], ["Ba", 4], ["a", 41], [":", 54], ["o", 20], ["-", 18], ["\\", 70], ["hd", 40], ["LL.", 10], ["A", 22], ["“HPN", 0], ["A", 31], ["o", 12], ["ve", 56], [">", 69], ["-", 88], ["Bi", 0], ["Lr", 22], [">", 27], ["2", 13], ["SD", 21], ["a", 34], ["—", 67], ["7", 13], ["CT", 46], ["'", 65], ["*", 0], ["4", 93], ["—", 4], ["-", 72], ["—", 45], ["“I", 35], ["TE", 30], [",", 64], [".", 4], ["|", 15], [",", 29], ["ca", 44], ["UN", 25], ["RRs.", 23], ["”", 63], ["|", 57], ["4", 71], ["-", 5], ["7", 28], ["Y", 54], [":", 0], ["BE", 31], [">", 92], ["a", 35], ["an", 5], ["Aaa", 38], [",", 50], [".", 55], [".", 42], ["®", 38], ["7", 82], ["E", 25], ["5", 46], ["$", 60], ["$", 85], ["'", 3], [".", 19], [".", 0], ["2", 81], ["E", 37], [">", 39], ["$", 82], [">", 80], ["~", 63], ["1", 32], ["AS", 29], ["¿", 50], [",", 72], ["E", 31], [";", 53], ["»", 41], ["y", 19], ["d", 24], ["TARE!", 16], ["4", 69], ["»", 0], ["4", 42], ["“3", 46], [".", 38], ["¢", 38], [".", 82], ["“e", 42], ["Le", 40], ["\\", 92], ["A", 23], [",", 0], ["a", 76], ["3", 58], [">", 84], ["y", 33], ["EUA:", 39], ["ENTES", 38], ["4", 91], ["re", 63], ["3", 73], ["e", 39], ["E", 42], ["=", 24], ["f", 84], ["y", 44], ["o", 52], ["5", 21], ["o", 26], [":", 0], [":", 25], [",", 83], ["J", 39], ["‘", 87], ["1", 44], ["5", 41], ["¢", 31], ["eS", 25], ["3%", 12], ["5", 9], [";", 54], ["Aa", 38], ["Be", 40], ["x", 55], ["Ree", 9], ["Py", 32], ["NT", 48], ["3", 33], ["VA", 35], [":", 77], [";", 23], ["y", 44], ["q", 66], ["1", 48], ["¢", 47], ["ATR", 27], ["A", 47], ["i", 43], ["be", 56], ["SE", 24], ["’A", 32], ["Y", 45], ["-", 12], ["4", 56], ["|", 72], ["y", 61], ["3", 65], ["A", 11], ["Ao", 41], ["i", 8], ["Vo", 44], ["Y", 47], ["ME", 47], ["rt", 25], ["e", 60], ["§", 55], ["-", 24], ["EA", 41], ["RA", 42], ["adr", 28], ["Pl", 55], ["ANAL", 30], ["a", 26], ["PUNA:", 35], ["j", 89], ["a", 18], ["Y", 85], ["y", 57], [".", 0], ["Ae’", 34], ["BRR", 32], ["40", 3], ["«", 36], [".", 46], ["LX", 57], ["-", 69], ["<", 20], ["|", 41], [":", 13], ["a", 45], ["uy", 33], [";", 19], ["3", 25], [">", 47], ["-", 46], ["O.", 13], ["Un.", 3], ["e", 17], ["En»", 49], ["NA", 61], ["y", 66], ["e", 57], ["|", 56], ["4", 57], ["¢", 67], ["ka", 87], ["Ya", 38], ["Ah", 57], ["'", 3], [":", 0], [",", 20], ["a", 45], ["L", 81], ["Na", 23], ["OW", 42], ["pa", 31], ["AL", 41], ["A", 24], ["LAA", 40], ["VOLTA", 16], ["TAE", 16], ["-", 54], ["©", 67], ["t", 0], ["Ma", 61], ["Eo", 24], [">", 20], ["*", 87], ["A", 35], ["Y", 74], ["‘", 0]]);
check(oneTitleNoise.length > oneTitle.length && readingScore(oneTitle) > readingScore(oneTitleNoise), "a page with only its title keeps the title, not a longer reading of the grain");
const blankBack = asWords([["t", 73], [",", 89], ["_", 28], [".", 60], [",", 28], [";", 0], [".", 60], ["E", 0], ["N", 90], [".", 23], ["i", 76], [".", 65], [".", 88], [".", 39], [".", 63], ["-", 57], [".", 73], [":", 0], ["La", 79], ["\"", 25], ["'", 40], [".", 0], [".", 89], ["|", 49], ["L", 70], ["|", 57], ["|", 51], ["i", 32], ["|", 60], ["o", 30], ["-", 9], ["|", 95], ["i", 55], ["i", 41], ["-", 63], ["|", 44], ["J", 52], ["A", 96], ["-", 64], ["-", 0], ["a", 70]]);
const blankAuto = asWords([[">.", 51]]);
check(readingScore(blankAuto) > readingScore(blankBack), "on the blank back of a sheet the reading with less noise wins");
check(!hasWords(blankAuto) && !hasWords([]), "loose letters and punctuation are no words: that page is blank or illegible, never read");
check(hasWords(oneTitle) && hasWords(asWords([["12", 91]])), "one title, or a page number, is something read");
check(!hasWords(asWords([["La", 31], [".", 96], ["|", 95]])), "a guess below the page's confidence bar is no word either");
// A short table of single figures (drawn, 200 dpi): the reading that skips them must not win for being cleaner.
const marks = asWords([["Maria", 96], ["Lopez", 96], ["5", 96], ["4", 94], ["A", 96], ["Juan", 96], ["Perez", 96], ["2", 96], ["yá", 39], ["B", 93], ["Ana", 96], ["Ruiz", 96], ["9", 96], ["0", 92], ["Cc", 57], ["Luis", 95], ["Gil", 95], ["6", 96], ["3", 96], ["D", 92], ["Eva", 96], ["Mora", 96], ["3", 96], ["6", 96], ["A", 95], ["Pablo", 96], ["Sanz", 96], ["0", 93], ["9", 96], ["B", 93], ["Rosa", 96], ["Vidal", 96], ["7", 57], ["73", 43], ["C", 77], ["Hugo", 96], ["Marin", 96], ["4", 95], ["5", 96], ["D", 93]]);
const marksLost = asWords([["Maria", 95], ["Lopez", 96], ["Juan", 96], ["Perez", 96], ["Ana", 96], ["Ruiz", 96], ["Luis", 96], ["Gil", 92], ["Eva", 95], ["Mora", 95], ["Pablo", 95], ["Sanz", 96], ["Rosa", 96], ["Vidal", 96], ["Hugo", 96], ["Marin", 96]]);
check(readingScore(marks) > readingScore(marksLost), "a short table keeps its single figures, although the reading without them has no noise");
const grid = asWords([["2", 96], ["5", 97], ["8", 96], ["1", 96], ["-", 82], ["9", 96], ["2", 96], ["5", 96], ["8", 96], ["1", 96], ["6", 96], ["9", 96], ["2", 96], ["5", 96], ["8", 96], ["3", 96], ["6", 96], ["9", 95], ["2", 96], ["5", 97]]);
check(hasWords(grid) && readingScore(grid) > 0, "a grid of single figures read clearly is something read");
const blankPencil = asWords([["{", 91], ["J", 38], [":", 75], ["f", 79], ["|", 56], ["1", 61], ["i", 43], ["y", 73], ["í", 27], ["!", 92], ["|", 59], ["i", 78], ["|", 94], ["{", 64], ["i", 84], ["{", 65], ["i", 80], ["{", 87], ["1", 64], ["Á", 79], ["i", 61], ["1", 36], ["x", 27]]);
check(!hasWords(blankPencil) && !hasWords(grid.slice(0, 5)), "a few loose letters on a blank sheet are not");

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
