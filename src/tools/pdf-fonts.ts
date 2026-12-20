// Font decoding for pdf_text_extract: turns the bytes of a shown string into
// Unicode using the font's /ToUnicode CMap, or its /Encoding /Differences glyph
// names when there is no CMap. Fonts with neither keep the old behaviour (each
// byte read as latin1), so PDFs that already extracted well do not change.

import { Lexer, LATIN1, isName, isStr, isOp, PdfBudgetError, type Budget, type PdfDict, type PdfDocument, type PdfValue } from "./pdf-objects.js";

export interface Glyph {
  /** Unicode text for this code ("" when unknown). */
  text: string;
  /** Advance width in glyph space (thousandths of an em). */
  w: number;
  /** Single-byte code 32: word spacing (Tw) applies to it. */
  space: boolean;
}

export interface FontDecoder {
  /** Split the raw bytes of a string operand (latin1, one char per byte) into glyphs. */
  glyphs(bytes: string): Glyph[];
}

/** Widths when the font gives none: a typical Latin average. */
const DEFAULT_WIDTH = 500;

function rawDecoder(width: (code: number) => number, text: (code: number) => string): FontDecoder {
  return {
    glyphs(bytes) {
      const out: Glyph[] = [];
      for (let i = 0; i < bytes.length; i++) {
        const c = bytes.charCodeAt(i);
        out.push({ text: text(c), w: width(c), space: c === 32 });
      }
      return out;
    },
  };
}

export const RAW_DECODER: FontDecoder = rawDecoder(() => DEFAULT_WIDTH, (c) => String.fromCharCode(c));

interface CMap {
  /** Code lengths in bytes, from the codespace ranges (sorted, ascending). */
  ranges: { len: number; lo: number; hi: number }[];
  map: Map<number, string>; // key: (len << 24) | code  — distinct per code length
}

const key = (len: number, code: number) => len * 0x100000000 + code;

function bytesToInt(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) n = n * 256 + s.charCodeAt(i);
  return n;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function utf16be(s: string): string {
  let out = "";
  for (let i = 0; i + 1 < s.length; i += 2) out += String.fromCharCode((s.charCodeAt(i) << 8) | s.charCodeAt(i + 1));
  if (s.length % 2 === 1) out += s[s.length - 1]; // malformed odd length: keep the last byte
  return out.replace(LONE_SURROGATE, "\uFFFD");
}

/** Code points of a string (surrogate pairs joined). */
function lastCodePoint(s: string): { head: string; cp: number } {
  const cps = [...s];
  const last = cps.pop() ?? "";
  return { head: cps.join(""), cp: last.codePointAt(0) ?? 0 };
}

/** One CMap holds at most this many entries; ranges beyond it are ignored. */
const MAX_CMAP_ENTRIES = 70_000;

/** Parse a ToUnicode CMap program (codespace, bfchar, bfrange). */
export function parseCMap(src: string, budget?: Budget): CMap {
  const cmap: CMap = { ranges: [], map: new Map() };
  // Entries are counted per CMap (a legitimate one never needs more than a
  // 2-byte code space) and, through the budget, across the whole document.
  // Attempts are counted, not distinct keys: ranges that rewrite the same
  // codes again and again cost CPU all the same.
  let attempts = 0;
  const set = (k: number, v: string): boolean => {
    if (++attempts > MAX_CMAP_ENTRIES) return false;
    budget?.cmapEntry();
    cmap.map.set(k, v);
    return true;
  };
  const lx = new Lexer(src);
  const stack: PdfValue[] = [];
  for (;;) {
    const v = lx.next();
    if (v === undefined) break;
    if (!isOp(v)) {
      stack.push(v);
      continue;
    }
    switch (v.op) {
      case "endcodespacerange":
        for (let i = 0; i + 1 < stack.length; i += 2) {
          const a = stack[i], b = stack[i + 1];
          if (isStr(a) && isStr(b) && a.bytes.length > 0) {
            cmap.ranges.push({ len: a.bytes.length, lo: bytesToInt(a.bytes), hi: bytesToInt(b.bytes) });
          }
        }
        break;
      case "endbfchar":
        for (let i = 0; i + 1 < stack.length; i += 2) {
          const a = stack[i], b = stack[i + 1];
          if (isStr(a) && isStr(b)) set(key(a.bytes.length, bytesToInt(a.bytes)), utf16be(b.bytes));
          else if (isStr(a) && isName(b)) set(key(a.bytes.length, bytesToInt(a.bytes)), glyphToUnicode(b.name) ?? "");
        }
        break;
      case "endbfrange":
        for (let i = 0; i + 2 < stack.length; i += 3) {
          const a = stack[i], b = stack[i + 1], d = stack[i + 2];
          if (!isStr(a) || !isStr(b)) continue;
          const len = a.bytes.length;
          const lo = bytesToInt(a.bytes), hi = bytesToInt(b.bytes);
          if (hi < lo || hi - lo > 65535 || attempts >= MAX_CMAP_ENTRIES) continue;
          if (isStr(d)) {
            // Increment the destination's last code point for each code (whole
            // code points, so a surrogate pair or a byte carry stays valid).
            const { head, cp } = lastCodePoint(utf16be(d.bytes));
            for (let c = lo; c <= hi; c++) {
              const next = cp + (c - lo);
              const ch = next <= 0x10ffff && (next < 0xd800 || next > 0xdfff) ? String.fromCodePoint(next) : "\uFFFD";
              if (!set(key(len, c), head + ch)) break;
            }
          } else if (Array.isArray(d)) {
            for (let c = lo; c <= hi && c - lo < d.length; c++) {
              const e = d[c - lo];
              if (isStr(e) && !set(key(len, c), utf16be(e.bytes))) break;
            }
          }
        }
        break;
    }
    if (v.op.startsWith("end") || v.op.startsWith("begin") || v.op === "def") stack.length = 0;
  }
  cmap.ranges.sort((x, y) => x.len - y.len);
  return cmap;
}

function cmapDecoder(
  cmap: CMap,
  twoByteDefault: boolean,
  fallback: (code: number) => string,
  width: (code: number) => number,
): FontDecoder {
  const lens = cmap.ranges.length
    ? [...new Set(cmap.ranges.map((r) => r.len))]
    : [twoByteDefault ? 2 : 1];
  if (!twoByteDefault) {
    // Simple fonts always use one byte per code, whatever codespace the CMap
    // declares (Distiller often writes <0000><FFFF> with 2-byte keys).
    return {
      glyphs(bytes: string): Glyph[] {
        const out: Glyph[] = [];
        for (let i = 0; i < bytes.length; i++) {
          const code = bytes.charCodeAt(i);
          const u = cmap.map.get(key(1, code)) ?? cmap.map.get(key(2, code));
          out.push({ text: u ?? fallback(code), w: width(code), space: code === 32 });
        }
        return out;
      },
    };
  }
  return {
    glyphs(bytes: string): Glyph[] {
      const out: Glyph[] = [];
      let i = 0;
      while (i < bytes.length) {
        let len = lens[0];
        for (const l of lens) {
          if (i + l > bytes.length) continue;
          const code = bytesToInt(bytes.slice(i, i + l));
          if (cmap.ranges.length === 0 || cmap.ranges.some((r) => r.len === l && code >= r.lo && code <= r.hi)) {
            len = l;
            break;
          }
        }
        const code = bytesToInt(bytes.slice(i, i + len));
        const u = cmap.map.get(key(len, code));
        out.push({ text: u ?? (len === 1 ? fallback(code) : ""), w: width(code), space: len === 1 && code === 32 });
        i += len;
      }
      return out;
    },
  };
}

/** Build (and cache) a decoder for a font dictionary. */
export async function fontDecoder(doc: PdfDocument, fontRef: PdfValue | undefined, cache: Map<unknown, FontDecoder>): Promise<FontDecoder> {
  const font = doc.dictOf(fontRef);
  if (!font) return RAW_DECODER;
  const hit = cache.get(font);
  if (hit) return hit;
  let dec: FontDecoder;
  try {
    dec = await buildDecoder(doc, font);
  } catch (e) {
    // One broken font costs its own text, not the document's.
    if (e instanceof PdfBudgetError) throw e;
    dec = RAW_DECODER;
  }
  cache.set(font, dec);
  return dec;
}

async function buildDecoder(doc: PdfDocument, font: PdfDict): Promise<FontDecoder> {

  const subtype = doc.resolve(font.map.get("Subtype"));
  const isType0 = isName(subtype, "Type0");
  const enc = simpleEncoding(doc, font);
  const fallback = (code: number) => enc?.get(code) ?? String.fromCharCode(code);

  const width = isType0 ? compositeWidths(doc, font) : simpleWidths(doc, font);
  let dec: FontDecoder = rawDecoder(width, fallback);

  const tu = doc.resolve(font.map.get("ToUnicode"));
  if (tu && typeof tu === "object" && !Array.isArray(tu) && tu.kind === "stream") {
    const data = await doc.decodeStream(tu);
    if (data) {
      const cmap = parseCMap(LATIN1.decode(data), doc.budget);
      if (cmap.map.size > 0) dec = cmapDecoder(cmap, isType0, fallback, width);
    }
  } else if (isType0) {
    // Composite font without ToUnicode: codes are CIDs, not characters. With a
    // predefined UCS2 CMap name we could map them; otherwise emit nothing rather
    // than pairs of latin1 garbage.
    dec = cmapDecoder({ ranges: [], map: new Map() }, true, () => "", width);
  }
  return dec;
}

/** Widths of a simple font: /FirstChar + /Widths, else /MissingWidth. */
function simpleWidths(doc: PdfDocument, font: PdfDict): (code: number) => number {
  const first = doc.num(font.map.get("FirstChar"));
  const widths = doc.resolve(font.map.get("Widths"));
  const desc = doc.dictOf(font.map.get("FontDescriptor"));
  const missing = desc && desc.map.has("MissingWidth") ? doc.num(desc.map.get("MissingWidth")) : DEFAULT_WIDTH;
  const subtype = doc.resolve(font.map.get("Subtype"));
  // Type3 widths are in glyph space scaled by /FontMatrix; approximate as 1000-unit.
  const scale = isName(subtype, "Type3") ? fontMatrixScale(doc, font) : 1;
  if (!Array.isArray(widths)) {
    // The standard 14 fonts may omit /Widths (FPDF does): use their metrics,
    // or word gaps would be measured against a 500-unit guess.
    const std = standardWidths(doc, font);
    if (std) return std;
    return () => missing || DEFAULT_WIDTH;
  }
  const arr = widths.map((w) => doc.num(w));
  return (code) => {
    const w = arr[code - first];
    return w !== undefined && w > 0 ? w * scale : missing || DEFAULT_WIDTH;
  };
}

function fontMatrixScale(doc: PdfDocument, font: PdfDict): number {
  const m = doc.resolve(font.map.get("FontMatrix"));
  return Array.isArray(m) && m.length >= 1 ? doc.num(m[0]) * 1000 || 1 : 1;
}

/** Widths of a Type0 font: descendant /DW and /W. */
function compositeWidths(doc: PdfDocument, font: PdfDict): (code: number) => number {
  const desc = doc.resolve(font.map.get("DescendantFonts"));
  const cid = doc.dictOf(Array.isArray(desc) ? desc[0] : desc);
  if (!cid) return () => 1000;
  const dw = cid.map.has("DW") ? doc.num(cid.map.get("DW")) : 1000;
  const table = new Map<number, number>();
  const w = doc.resolve(cid.map.get("W"));
  if (Array.isArray(w)) {
    let i = 0;
    while (i < w.length && table.size < 100_000) {
      const start = doc.num(w[i]);
      const next = doc.resolve(w[i + 1]);
      if (Array.isArray(next)) {
        next.forEach((x, k) => table.set(start + k, doc.num(x)));
        i += 2;
      } else {
        const end = doc.num(next);
        const width = doc.num(w[i + 2]);
        for (let c = start; c <= end && c - start < 65536; c++) table.set(c, width);
        i += 3;
      }
    }
  }
  // With Identity-H the code is the CID; other CMaps are rare in practice.
  return (code) => table.get(code) ?? dw;
}

/** Code -> Unicode from /Encoding /Differences (only the codes it overrides). */
function simpleEncoding(doc: PdfDocument, font: PdfDict): Map<number, string> | null {
  const encV = doc.resolve(font.map.get("Encoding"));
  const encD = doc.dictOf(encV);
  if (!encD) return null;
  const diffs = doc.resolve(encD.map.get("Differences"));
  if (!Array.isArray(diffs)) return null;
  const map = new Map<number, string>();
  let code = 0;
  for (const raw of diffs) {
    const d = doc.resolve(raw);
    if (typeof d === "number") code = d;
    else if (isName(d)) {
      const u = glyphToUnicode(d.name);
      if (u !== undefined) map.set(code, u);
      code++;
    }
  }
  return map.size ? map : null;
}

// A compact subset of the Adobe Glyph List: the names PDF producers actually
// put in /Differences for Latin text. Single letters map to themselves.
const GLYPHS: Record<string, string> = {
  space: " ", exclam: "!", quotedbl: '"', numbersign: "#", dollar: "$", percent: "%",
  ampersand: "&", quotesingle: "'", quoteright: "’", quoteleft: "‘", parenleft: "(",
  parenright: ")", asterisk: "*", plus: "+", comma: ",", hyphen: "-", period: ".",
  slash: "/", zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6",
  seven: "7", eight: "8", nine: "9", colon: ":", semicolon: ";", less: "<", equal: "=",
  greater: ">", question: "?", at: "@", bracketleft: "[", backslash: "\\",
  bracketright: "]", asciicircum: "^", underscore: "_", grave: "`", braceleft: "{",
  bar: "|", braceright: "}", asciitilde: "~", quotedblleft: "“", quotedblright: "”",
  quotedblbase: "„", quotesinglbase: "‚", endash: "–", emdash: "—", bullet: "•",
  ellipsis: "…", dagger: "†", daggerdbl: "‡", section: "§", paragraph: "¶",
  copyright: "©", registered: "®", trademark: "™", degree: "°", plusminus: "±",
  multiply: "×", divide: "÷", minus: "−", fi: "fi", fl: "fl", ff: "ff", ffi: "ffi", ffl: "ffl",
  dotlessi: "ı", germandbls: "ß", ae: "æ", AE: "Æ", oe: "œ", OE: "Œ", oslash: "ø",
  Oslash: "Ø", euro: "€", sterling: "£", yen: "¥", cent: "¢", periodcentered: "·",
  exclamdown: "¡", questiondown: "¿", guillemotleft: "«", guillemotright: "»",
  nbspace: " ", sfthyphen: "-", florin: "ƒ", perthousand: "‰", circumflex: "ˆ", tilde: "˜",
};
const ACCENTS: Record<string, string> = {
  acute: "\u0301", grave: "\u0300", circumflex: "\u0302", dieresis: "\u0308", tilde: "\u0303",
  ring: "\u030a", cedilla: "\u0327", caron: "\u030c",
};

export function glyphToUnicode(name: string): string | undefined {
  if (name.length === 1) return name;
  const g = GLYPHS[name];
  if (g !== undefined) return g;
  let m = /^uni([0-9A-Fa-f]{4})+$/.exec(name);
  if (m) {
    let out = "";
    for (let i = 3; i < name.length; i += 4) out += String.fromCharCode(parseInt(name.slice(i, i + 4), 16));
    return out.replace(LONE_SURROGATE, "\uFFFD");
  }
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (m) {
    const cp = parseInt(m[1], 16);
    return cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : undefined;
  }
  // Accented Latin letters: "eacute", "Udieresis", "ccedilla"…
  m = /^([A-Za-z])(acute|grave|circumflex|dieresis|tilde|ring|cedilla|caron)$/.exec(name);
  if (m) return (m[1] + ACCENTS[m[2]]).normalize("NFC");
  // Suffixed variants: "a.sc", "one.oldstyle", "f_i".
  const dot = name.indexOf(".");
  if (dot > 0) return glyphToUnicode(name.slice(0, dot));
  if (name.includes("_")) {
    const parts = name.split("_").map(glyphToUnicode);
    if (parts.every((p) => p !== undefined)) return parts.join("");
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Standard 14 font metrics (ASCII 32-126, from Adobe's Core14 AFM files)
// ---------------------------------------------------------------------------

const STD_WIDTHS: Record<string, number[]> = {
  "Helvetica": [278,278,355,556,556,889,667,222,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,222,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584],
  "Helvetica-Bold": [278,333,474,556,556,889,722,278,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,278,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584],
  "Times-Roman": [250,333,408,500,500,833,778,333,333,333,500,564,250,333,250,278,500,500,500,500,500,500,500,500,500,500,278,278,564,564,564,444,921,722,667,667,722,611,556,722,722,333,389,722,611,889,722,722,556,722,667,556,611,722,722,944,722,722,611,333,278,333,469,500,333,444,500,444,500,444,333,500,500,278,278,500,278,778,500,500,500,500,333,389,278,500,500,722,500,500,444,480,200,480,541],
  "Times-Bold": [250,333,555,500,500,1000,833,333,333,333,500,570,250,333,250,278,500,500,500,500,500,500,500,500,500,500,333,333,570,570,570,500,930,722,667,722,722,667,611,778,778,389,500,778,667,944,722,778,611,778,722,556,667,722,722,1000,722,722,667,333,278,333,581,500,333,500,556,444,556,444,333,500,556,278,333,556,278,833,556,500,556,556,444,389,333,556,500,722,500,500,444,394,220,394,520],
  "Times-Italic": [250,333,420,500,500,833,778,333,333,333,500,675,250,333,250,278,500,500,500,500,500,500,500,500,500,500,333,333,675,675,675,500,920,611,611,667,722,611,611,722,722,333,444,667,556,833,667,722,611,722,611,500,556,722,611,833,611,556,556,389,278,389,422,500,333,500,500,444,500,444,278,500,500,278,278,444,278,722,500,500,500,500,389,389,278,500,444,667,444,444,389,400,275,400,541],
  "Times-BoldItalic": [250,389,555,500,500,833,778,333,333,333,500,570,250,333,250,278,500,500,500,500,500,500,500,500,500,500,333,333,570,570,570,500,832,667,667,667,722,667,667,722,778,389,500,667,611,889,722,722,611,722,667,556,611,722,667,889,667,611,611,333,278,333,570,500,333,500,500,444,500,444,333,500,556,278,278,500,278,778,556,500,500,500,389,389,278,556,444,667,500,444,389,348,220,348,570],
};

/** Map a /BaseFont (subset prefix, Arial/TimesNewRoman aliases) to a standard metric set. */
function standardFamily(base: string): string | "Courier" | null {
  const n = base.replace(/^[A-Z]{6}\+/, "").replace(/[\s_]/g, "");
  const bold = /bold|black|heavy/i.test(n);
  const italic = /italic|oblique/i.test(n);
  if (/^courier/i.test(n)) return "Courier";
  if (/^(helvetica|arial)/i.test(n)) return bold ? "Helvetica-Bold" : "Helvetica";
  if (/^times/i.test(n)) return bold ? (italic ? "Times-BoldItalic" : "Times-Bold") : italic ? "Times-Italic" : "Times-Roman";
  return null;
}

function standardWidths(doc: PdfDocument, font: PdfDict): ((code: number) => number) | null {
  const base = doc.resolve(font.map.get("BaseFont"));
  if (!isName(base)) return null;
  const fam = standardFamily(base.name);
  if (!fam) return null;
  if (fam === "Courier") return () => 600;
  const table = STD_WIDTHS[fam];
  const enc = simpleEncoding(doc, font);
  return (code) => {
    const ch = enc?.get(code) ?? String.fromCharCode(code);
    const c = ch.length === 1 ? ch.charCodeAt(0) : -1;
    return c >= 32 && c <= 126 ? table[c - 32] : DEFAULT_WIDTH;
  };
}
