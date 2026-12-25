// pdf_ocr without its engine: page ranges, image clean-up, the geometry that
// puts the invisible words back on the printed ones, the installer's checks
// (nothing is written when a download does not match), and the tool's answer
// when the engine is missing (an install line, never a download).
import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { check, done, initialized, startClient, tmpDir } from "./_support.js";
import { CHECK_BELOW, MAX_PICTURE_CHARS, MAX_PICTURE_PAGES, needsCheck, parsePages, MAX_PAGES_PER_CALL, ocrLimits, PAGE_SECONDS, CALL_SECONDS, LAYER_SECONDS, OPEN_SECONDS, pdfOcrTool, MAX_OUTPUT_PDF_BYTES, MAX_PDF_BYTES } from "../ocr/tool.js";
import { busiestWindow, clean, dotDensity, findSpread, inkRatio, isWhite, lighten, median3, prepare, PRINT_CONTRAST, printRatio, quarterTurn, rotate, SCREEN_DOTS, skewAngle, straightenSpread, stretch, type Gray } from "../ocr/image.js";
import { BLANK_INK, hasWords, readingScore } from "../ocr/ocr.js";
import { greyScan, photocopy, unpng } from "./_ocr-fixtures.js";
import { displayToUser, toPageImage } from "../ocr/pdf.js";
import { cutRows, shrink, STRIP_HEIGHT, STRIP_WIDTH, stripsOf, toPng } from "../ocr/picture.js";
import { weakZones, zoneNotes } from "../ocr/zones.js";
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
check(/go to you, and so to the service that runs you/.test((props.page_images as { description: string }).description) && !/never leaves/.test(pdfOcrTool.description), "page_images says where the pictures go");
check(pdfOcrTool.description.includes("pages_to_check") && pdfOcrTool.description.includes(`at most ${MAX_PICTURE_PAGES} per call`), "the description names pages_to_check and the limit of page_images");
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

// Letters of 16 × 25 pixels in lines, about what 11-point print is at 300 dpi.
const LETTERS = ["#..##..######..##..#", "######....##....####", "#...#...#...#...####", "#####..##..##..#####"];
function isLetter(x: number, y: number, w: number, h: number): boolean {
  const row = (y - 48) % 48, col = (x - 48) % 24;
  if (x < 48 || y < 48 || x >= w - 48 || y >= h - 48 || row >= 25 || col >= 16 || (x - 48) % 168 >= 144) return false;
  return LETTERS[(Math.floor(x / 24) * 7 + Math.floor(y / 48) * 3) % LETTERS.length][Math.floor(row / 5) * 4 + Math.floor(col / 4)] === "#";
}
const letterPage = (w: number, h: number, ink = 0, paper = 255): Gray => ({ width: w, height: h, px: Uint8Array.from({ length: w * h }, (_, i) => (isLetter(i % w, Math.floor(i / w), w, h) ? ink : paper)) });

// --- a dot screen under the text is taken out, and only there
{
  const w = 1200, h = 960, letter = (x: number, y: number) => isLetter(x, y, w, h);
  const page = (ink = 0, paper = 255) => letterPage(w, h, ink, paper);
  const inBox = (x: number, y: number) => y >= 384 && y < 720;
  const copied = (f: (g: Gray) => void, g: Gray): Gray => {
    const c = { ...g, px: g.px.slice() };
    f(c);
    return c;
  };
  const same = (a: Gray, b: Gray, from = 0, to = h) => a.px.subarray(from * w, to * w).every((v, i) => v === b.px[from * w + i]);
  const most = (g: Gray) => dotDensity(g).mean.reduce((m, v) => Math.max(m, v), 0);

  const plain = page();
  check(most(plain) < SCREEN_DOTS / 2, `letters are no dots (${most(plain).toFixed(0)} per tile, a screen has ${SCREEN_DOTS})`);
  let share = -1;
  const cleaned = copied((g) => (share = clean(g)), plain);
  check(share === 0 && same(cleaned, copied(median3, plain)), "a page without a screen is left as the median leaves it, to the pixel");
  const grey = { width: w, height: h, px: greyScan(w, h, (i) => (letter(i % w, Math.floor(i / w)) ? 200 : 0), { grain: 8 }) };
  check(same(copied(clean, grey), copied(median3, grey)), "a grey scan with grain too");

  // How much of the paper between the letters stays white, and how much of the letters black, inside the box.
  const inside = (g: Gray) => {
    let paper = 0, white = 0, ink = 0, black = 0;
    for (let y = 400; y < 700; y++)
      for (let x = 4; x < w - 4; x++) {
        const at = [-4, 0, 4].flatMap((dy) => [-4, 0, 4].map((dx) => letter(x + dx, y + dy)));
        if (!at.includes(true)) (paper++, (white += g.px[y * w + x] >= 192 ? 1 : 0));
        else if (letter(x, y) && letter(x - 1, y) && letter(x + 1, y) && letter(x, y - 1) && letter(x, y + 1)) (ink++, (black += g.px[y * w + x] < 128 ? 1 : 0));
      }
    return { white: white / paper, black: black / ink };
  };
  const dots = (pitch: number, size: number) => (g: Gray): Gray => ({ ...g, px: g.px.map((v, i) => (inBox(i % w, Math.floor(i / w)) && i % w % pitch < size && Math.floor(i / w) % pitch < size ? 0 : v)) });
  // A photocopy at 200 dpi, rendered at 300: bilinear, as PDFium does.
  const sw = w / 1.5, sh = h / 1.5, small = Uint8Array.from({ length: sw * sh }, (_, i) => (letter(Math.floor((i % sw) * 1.5 + 0.75), Math.floor(Math.floor(i / sw) * 1.5 + 0.75)) ? 0 : 255));
  const copy = photocopy(sw, sh, small, (x, y) => (inBox(x * 1.5, y * 1.5) ? 0.25 : 0));
  const enlarged = Uint8Array.from({ length: w * h }, (_, i) => {
    const x = Math.max(0, Math.min(sw - 1.001, ((i % w) + 0.5) / 1.5 - 0.5)), y = Math.max(0, Math.min(sh - 1.001, (Math.floor(i / w) + 0.5) / 1.5 - 0.5));
    const k = Math.floor(y) * sw + Math.floor(x), fx = x % 1, fy = y % 1;
    return Math.round((copy[k] * (1 - fx) + copy[k + 1] * fx) * (1 - fy) + (copy[k + sw] * (1 - fx) + copy[k + sw + 1] * fx) * fy);
  });
  for (const [name, screened] of [
    ["a photocopy with a shade of 25 %", { ...plain, px: enlarged }],
    ["dots of 3 pixels every 6", dots(6, 3)(plain)],
  ] as const) {
    const before = inside(copied(median3, screened)), g = copied((c) => (share = clean(c)), screened), after = inside(g);
    const pc = (v: number) => `${(100 * v).toFixed(1)} %`;
    check(most(screened) > SCREEN_DOTS, `${name}: a screen (${most(screened).toFixed(0)} dots per tile)`);
    check(before.white < 0.97 && after.white > 0.995 && after.black > 0.97, `${name}: white paper ${pc(before.white)} → ${pc(after.white)}, black letters ${pc(before.black)} → ${pc(after.black)}`);
    check(share > 0.3 && share <= 0.75 && same(g, copied(median3, screened), 0, 384 - 4 * 48) && same(g, copied(median3, screened), 720 + 4 * 48), `${name}: the page away from the box is as the median leaves it (${pc(share)} treated)`);
  }
  const night = { ...plain, px: photocopy(w, h, page(255, 255).px, (x, y) => (letter(x, y) ? 0 : 0.55)) };
  check(most(night) > SCREEN_DOTS && same(copied(clean, night), copied(median3, night)), "light print on a dark screen is left alone");
  const empty = { ...plain, px: photocopy(w, h, new Uint8Array(w * h).fill(255), () => 0.5) };
  clean(empty);
  check(empty.px.filter((v) => v >= 192).length > 0.99 * w * h, "a dark screen with no print on it turns white");
}

// --- an even ground under the text (a grey box, table rows, the shade of a scanner) turns white where Tesseract would take it for ink
{
  const w = 1200, h = 1584, ROWS = [0, 384, 1008];
  /** Tesseract tells ink from paper at one level for the whole page: Otsu's. */
  const otsu = ({ px }: Gray): number => {
    let level = 0, best = -1;
    const hist = new Float64Array(256);
    for (const v of px) hist[v]++;
    for (let t = 0; t < 255; t++) {
      let a = 0, sa = 0, b = 0, sb = 0;
      for (let v = 0; v < 256; v++) v <= t ? ((a += hist[v]), (sa += v * hist[v])) : ((b += hist[v]), (sb += v * hist[v]));
      const between = a && b ? a * b * (sa / a - sb / b) ** 2 : -1;
      if (between > best) [best, level] = [between, t];
    }
    return level;
  };
  type At = (x: number, y: number) => number;
  const page = (at: At): Gray => ({ width: w, height: h, px: Uint8Array.from({ length: w * h }, (_, i) => at(i % w, Math.floor(i / w))) });
  // One line in three, one word in two: about 3 % of ink, as on a page of print.
  const letter = (x: number, y: number) => isLetter(x, y, w, h) && (Math.floor((x - 48) / 168) + Math.floor(y / 48)) % 2 === 0 && Math.floor(y / 48) % 3 === 0;
  const inBox = (x: number, y: number) => y >= ROWS[1] && y < ROWS[2] && x >= 24 && x < w - 24;
  const print = (ground: At): At => (x, y) => (letter(x, y) ? 0 : ground(x, y));
  /** Shares of the paper read as white, and of the ink read as black, between two rows, once the page has been through `prepare`. */
  const read = (g: Gray, ink: (x: number, y: number) => boolean, from = ROWS[1] + 8, to = ROWS[2] - 8) => {
    const out = prepare({ ...g, px: g.px.slice() }).image, level = otsu(out);
    let paper = 0, white = 0, black = 0, dark = 0;
    for (let y = from; y < to; y++) for (let x = 40; x < w - 40; x++) ink(x, y) ? (black++, (dark += out.px[y * w + x] <= level ? 1 : 0)) : (paper++, (white += out.px[y * w + x] > level ? 1 : 0));
    return { white: white / paper, black: dark / black };
  };
  const pc = (v: number) => `${(100 * v).toFixed(1)} %`;
  const treated = (g: Gray) => {
    const px = g.px.slice(), share = lighten({ ...g, px });
    return { share, px, same: px.every((v, i) => v === g.px[i]) };
  };
  const box = (level: number): At => (x, y) => (inBox(x, y) ? level : 255);
  const rows: At = (_x, y) => (Math.floor((y + 12) / 48) % 3 === 0 ? 191 : 255);
  const spine: At = (x) => Math.round(250 - 130 * Math.exp(-x / 260));
  for (const [name, ground] of [
    ["a box at 70 % of the light", box(178)],
    ["a box at 50 %", box(128)],
    ["a box at 30 %", box(77)],
    ["one row in three of a table", rows],
    ["the shade along the spine", spine],
  ] as const) {
    const g = page(print(ground)), r = read(g, letter);
    check(treated(g).share > 0.05 && r.white > 0.99 && r.black > 0.99, `${name}: its ground is read as paper (${pc(r.white)}), its letters as ink (${pc(r.black)})`);
  }
  const boxed = page(print(box(178))), after = treated(boxed).px;
  check(after.every((v, i) => (Math.floor(i / w) >= ROWS[1] - 24 && Math.floor(i / w) < ROWS[2] + 24) || v === boxed.px[i]), "the page away from the box is left as it is, to the pixel");
  const scanned = { width: w, height: h, px: greyScan(w, h, (i) => (letter(i % w, Math.floor(i / w)) ? 200 : inBox(i % w, Math.floor(i / w)) ? 65 : 0), { grain: 3 }) };
  clean(scanned);
  const s = read(scanned, letter);
  check(s.white > 0.99 && s.black > 0.95, `a box on a grey scan with grain: paper ${pc(s.white)}, letters ${pc(s.black)}`);
  // With less than 1 % of ink the 1st percentile of the page is the grey of the box: the stretch would turn it black.
  const few = page((x, y) => (y < 432 || y >= 672 ? 255 : letter(x, y) ? 0 : 178)), f = read(few, letter, 440, 664);
  check(few.px.filter((v) => v === 0).length < 0.01 * w * h && f.white > 0.99 && f.black > 0.99, `a box on a page with little print: paper ${pc(f.white)}, letters ${pc(f.black)}`);

  // Tesseract's level counts on the page once stretched: with the blackest 1 % cut off, a light grey form is at risk too.
  const inked = (x: number, y: number) => letter(x, y) && y < 1000;
  const pale = page((x, y) => (inked(x, y) ? (y % 5 < 3 ? 45 : 100) : y >= 150 && y < 1000 ? 208 : 240));
  const l = read(pale, inked, 200, 900);
  check(l.white > 0.99 && l.black > 0.99, `a grey form on a grey scan: paper ${pc(l.white)}, letters ${pc(l.black)}`);

  // A white title in the box turns dark, thin or wider than a cell of the measure; the white field of a form in it stays paper.
  const bar = (x: number, y: number, stroke: number) => y >= 420 && y < 600 && x >= 120 && x < 1000 && (x - 120) % (stroke * 3) < stroke;
  for (const stroke of [8, 28]) {
    const g = page((x, y) => (bar(x, y, stroke) ? 255 : inBox(x, y) && y < 620 ? 140 : print(box(140))(x, y)));
    const t = read(g, (x, y) => bar(x, y, stroke), 424, 596);
    check(t.white > 0.97 && t.black > 0.97, `a white title with strokes of ${stroke} pixels on a box with dark text is read as ink (${pc(t.black)}) on paper (${pc(t.white)})`);
  }
  const inField = (x: number, y: number) => y >= 516 && y < 588 && x >= 200 && x < 900;
  const form = page(print((x, y) => (inField(x, y) ? 255 : box(178)(x, y)))), field = read(form, letter, 500, 604);
  check(field.white > 0.98 && field.black > 0.99, `a white field in a grey form stays paper (${pc(field.white)}), with its letters (${pc(field.black)})`);

  // What is left alone, to the pixel.
  const noise = Uint8Array.from({ length: 4096 }, (_, i) => (i * 7919 + ((i * i) >> 3)) % 61);
  for (const [name, at] of [
    ["a page with no ground", print(() => 255)],
    ["a box light enough for Tesseract", print(box(210))],
    ["a box light enough for Tesseract but for a corner, next to a picture", print((x, y) => (inBox(x, y) ? 212 - Math.max(0, 90 - Math.round(Math.hypot(x - 24, y - ROWS[1]) / 4)) : y >= 1104 && y < 1296 ? 100 + noise[(x * 31 + y * 17) % 4096] : 255))],
    ["white print on a dark screen of dots", (x, y) => (inBox(x, y) ? (letter(x, y) ? 255 : x % 6 < 4 && y % 6 < 4 ? 20 : 110) : print(() => 255)(x, y))],
    ["white print on a dark box, with no dark print on it", (x, y) => (inBox(x, y) ? (letter(x, y) ? 255 : 90) : print(() => 255)(x, y))],
    ["a grey bar with nothing on it", (x, y) => (inBox(x, y) ? 178 : print(() => 255)(x, y))],
    ["a picture, with no even ground", print((x, y) => (inBox(x, y) ? 140 + noise[(x * 31 + y * 17) % 4096] : 255))],
  ] as [string, At][]) {
    const t = treated(page(at));
    check(t.share === 0 && t.same, `${name} is left as it is`);
  }
}

// --- two book pages on one sheet, each with its own tilt
{
  const half = linesPage(600, 800);
  const sheet = (a: number, b: number): Gray => {
    const l = rotate(half, a), r = rotate(half, b), px = new Uint8Array(1200 * 800);
    for (let y = 0; y < 800; y++) (px.set(l.px.subarray(y * 600, (y + 1) * 600), y * 1200), px.set(r.px.subarray(y * 600, (y + 1) * 600), y * 1200 + 600));
    return { width: 1200, height: 800, px };
  };
  const page = (g: Gray, x0: number): Gray => ({ width: 600, height: 800, px: Uint8Array.from({ length: 600 * 800 }, (_, i) => g.px[Math.floor(i / 600) * 1200 + x0 + (i % 600)]) });
  const open = sheet(-1.5, 0.6), s = findSpread(open);
  check(!!s && Math.abs(s.split - 600) <= 40 && Math.abs(s.skews[0] + 1.5) <= 0.2 && Math.abs(s.skews[1] - 0.6) <= 0.2, `a spread is found, with the tilt of each page (${JSON.stringify(s)})`);
  if (s) {
    const flat = straightenSpread(open, s), [l, r] = [skewAngle(page(flat, 0)), skewAngle(page(flat, 600))];
    check(Math.abs(l) <= 0.2 && Math.abs(r) <= 0.2, `both pages come out level (${l}, ${r})`);
    // A mark on each page of the sheet comes back to where it was, also when the sheet lay upside down.
    for (const [mx, my] of [[150, 200], [1000, 640]]) {
      const marked: Gray = { width: 1200, height: 800, px: new Uint8Array(1200 * 800).fill(255) };
      for (let y = my - 2; y <= my + 2; y++) marked.px.fill(0, y * 1200 + mx - 2, y * 1200 + mx + 3);
      for (const quarter of [0, 2]) {
        const seen = quarter ? quarterTurn(quarterTurn(straightenSpread(marked, s))) : straightenSpread(marked, s);
        let n = 0, sx = 0, sy = 0;
        seen.px.forEach((v, i) => v < 128 && (n++, (sx += i % 1200), (sy += Math.floor(i / 1200))));
        const [x, y] = toPageImage({ width: 1200, height: 800, skew: 0, quarter, spread: s }, sx / n, sy / n);
        check(Math.hypot(x - mx, y - my) < 2, `a word on the ${mx < 600 ? "left" : "right"} page goes back to its place${quarter ? ", upside down too" : ""} (${x.toFixed(1)}, ${y.toFixed(1)})`);
        const [vx, vy] = toPageImage({ width: 1200, height: 800, skew: 0, quarter, spread: s }, 1, 0, false, [sx / n, sy / n]);
        const tilt = (Math.atan2(vy, vx) * 180) / Math.PI - (quarter ? 180 : 0), want = s.skews[mx < 600 ? 0 : 1];
        check(Math.abs(((tilt + 540) % 360) - 180 - want) < 0.01, `and lies at the angle of its page (${want})`);
      }
    }
  }
  check(findSpread(sheet(0.5, 0.5)) === null, "two pages with the same tilt are read as one sheet");
  check(findSpread(rotate(linesPage(1200, 800), 1)) === null, "a wide page with text across its middle is no spread");
  check(findSpread(linesPage(600, 800)) === null, "nor is an upright page");
}

// --- the part of a page to check, when the page as a whole reads well
{
  const page = letterPage(1200, 1600);
  const word = (x0: number, y0: number, confidence = 95) => ({ text: "word", confidence, bbox: { x0, y0, x1: x0 + 90, y1: y0 + 30 } });
  const all = [];
  for (let y = 46; y < 1540; y += 48) for (let x = 48; x < 1140; x += 100) all.push(word(x, y));
  check(weakZones(page, all).length === 0, "a page read from end to end has nothing to point out");
  const hole = weakZones(page, all.filter((w) => w.bbox.y0 < 500 || w.bbox.y0 > 1000));
  check(hole.length === 1 && hole[0].kind === "unread" && hole[0].y[0] >= 28 && hole[0].y[0] <= 36 && hole[0].y[1] >= 58 && hole[0].y[1] <= 66, `lines nobody read are pointed out (${JSON.stringify(hole)})`);
  check(weakZones(page, all.filter((w) => w.bbox.y0 < 500 || w.bbox.y0 > 560)).length === 0, "not a single line, which may be a rule or a signature");
  const shaky = weakZones(page, all.map((w) => (w.bbox.x0 < 500 && w.bbox.y0 > 480 && w.bbox.y0 < 980 ? { ...w, confidence: 45 } : w)));
  check(shaky.length === 1 && shaky[0].kind === "doubtful" && shaky[0].x[1] <= 45 && shaky[0].y[0] >= 28 && shaky[0].y[1] <= 64, `so is an area whose words read badly (${JSON.stringify(shaky)})`);
  const frame: Gray = { width: 1200, height: 1600, px: new Uint8Array(1200 * 1600).fill(255) };
  for (let y = 100; y < 1500; y++) for (const x of [100, 110, 1090, 1100]) frame.px.fill(0, y * 1200 + x, y * 1200 + x + 4);
  check(weakZones(frame, []).length === 0, "a frame around the page is not text");
  const fold: Gray = { width: 1200, height: 1600, px: frame.px.map((_, i) => (i % 1200 >= 530 && i % 1200 < 670 && i % 1200 % 8 < 4 ? 0 : 255)) };
  check(weakZones(fold, []).length === 0, "nor is the shade in the fold of a book");
  check(/\d+-\d+ % down/.test(zoneNotes(hole)[0] ?? "") && /missing here/.test(zoneNotes(hole)[0] ?? "") && /check it/.test(zoneNotes(shaky)[0]), "the notes say where, and what to do");
}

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

// --- which pages the assistant is told to look at
{
  check(needsCheck({ status: "ocr", confidence: CHECK_BELOW - 0.1 }) && !needsCheck({ status: "ocr", confidence: CHECK_BELOW }), `a page under ${CHECK_BELOW} is to be checked, one at it is not`);
  check(needsCheck({ status: "ocr", confidence: 96, weak: true }), "a page with an area that was not read is to be checked, whatever its confidence");
  check((["illegible", "timeout"] as const).every((status) => needsCheck({ status })), "a page nobody could read is to be checked");
  check((["blank", "has_text", "too_large", "failed", "not_processed"] as const).every((status) => !needsCheck({ status })), "the others are not");
}

// --- pictures of a page: strips cut between two lines, that a model sees at full size and that fit in one answer
{
  const ramp: Gray = { width: 37, height: 5, px: Uint8Array.from({ length: 185 }, (_, i) => (i * 7) % 256) };
  for (const bits of [4, 2] as const) {
    const back = unpng(toPng(ramp, bits)), step = 255 / ((1 << bits) - 1);
    check(back.width === 37 && back.height === 5 && back.px.every((p, i) => Math.abs(p - ramp.px[i]) <= step / 2 + 1), `a PNG of ${1 << bits} greys has the picture's pixels, also when a row does not fill its last byte`);
  }
  const small = shrink({ width: 400, height: 200, px: new Uint8Array(80_000).map((_, i) => (i % 2 ? 0 : 255)) }, 100);
  check(small.width === 100 && small.height === 50 && small.px.every((p) => Math.abs(p - 127) <= 1), "a smaller picture has the mean of its pixels");
  check(shrink(ramp, 1000) === ramp, "a picture is never made larger");

  // Lines of 30 rows every 50, where an even cut at a quarter, a half and three quarters of the page falls on a line.
  const W = 2550, H = 3300, inLine = (y: number) => y >= 110 && y < 3190 && (y - 110) % 50 < 30;
  const page: Gray = { width: W, height: H, px: new Uint8Array(W * H).map((_, i) => (inLine(Math.floor(i / W)) && i % W > 250 && i % W < 2300 && i % 9 < 4 ? 0 : 255)) };
  const cuts = cutRows(page);
  check([1, 2, 3].some((k) => inLine((H * k) / 4)) && cuts.length === 5 && cuts[0] === 0 && cuts[4] === H && cuts.slice(1, 4).every((y) => !inLine(y)), `a letter page is cut in four, never through a line (${cuts.join()})`);
  const strips = stripsOf([{ page, guide: page }], 700_000)!.map(unpng);
  check(strips.length === 4 && strips.every((s) => s.width === STRIP_WIDTH && s.height < STRIP_HEIGHT * 1.5 && s.bits === 4), `strips are ${STRIP_WIDTH} pixels wide (${strips.map((s) => `${s.width}x${s.height}`).join()})`);
  check(Math.abs(strips.reduce((sum, s) => sum + s.height, 0) - (H * STRIP_WIDTH) / W) <= 4, "and together they are the whole page");
  // The grain of a shade is on every row: the cut goes by the page once cleaned.
  const grain = { ...page, px: page.px.map((v, i) => (i * 7919) % 97 < 48 ? 0 : v) };
  check(stripsOf([{ page: grain, guide: page }], 5_000_000)!.length === 4 && cutRows(page).join() === cuts.join(), "a page with grain is cut by its clean copy");
  // Noise hardly compresses: fewer greys first, then smaller, and nothing rather than an answer that is too large.
  let seed = 1;
  const noise: Gray = { width: W, height: H, px: new Uint8Array(W * H).map(() => ((seed = (seed * 48271) % 2147483647), seed & 255)) };
  const sizeOf = (max: number) => stripsOf([{ page: noise, guide: page }], max);
  const roomy = sizeOf(5_000_000)!, tight = sizeOf(700_000)!;
  const bytes = tight.reduce((sum, b) => sum + b.length, 0);
  check(unpng(roomy[0]).bits === 4 && unpng(tight[0]).bits === 2 && bytes <= 700_000, `the worst page still fits (${bytes} bytes, ${unpng(tight[0]).width} pixels wide)`);
  check(sizeOf(50_000) === null, "with no room for it there are no strips, never half of a page");
  check(stripsOf([{ page, guide: page }, { page, guide: page }], 700_000)!.length === 8, "an open book gives the strips of both pages");
  check(MAX_PICTURE_CHARS < 1_000_000, "an answer with pictures stays under 1 MiB, which some clients refuse");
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
  // Pictures: what cannot be done is said before anything is read, and which pages leave is always asked for.
  const withCopy = await c.tool("pdf_ocr", { path: "scan.pdf", pages: "1", page_images: true, output_path: "a.pdf" });
  check(withCopy.isError && /without output_path/.test(withCopy.text), "page_images does not go with output_path");
  const noPages = await c.tool("pdf_ocr", { path: "scan.pdf", page_images: true });
  check(noPages.isError && /needs pages/.test(noPages.text), "page_images without pages is refused: it never sends the first ones by default");
  const noEngine = await c.tool("pdf_ocr", { path: "scan.pdf", pages: "1", page_images: true });
  check(noEngine.isError && /toolsnap ocr install/.test(noEngine.text), "nor without the engine");
  const outside = await c.tool("pdf_ocr", { path: "/etc/hosts" });
  check(outside.isError, "a file outside the shared folders is refused");
  check(!(await readdir(empty)).length, "the engine folder stays empty");
  await c.close();
}

done();
