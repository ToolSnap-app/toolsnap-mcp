// Font decoding for pdf_text_extract: turns the bytes of a shown string into
// Unicode using the font's /ToUnicode CMap, or its /Encoding /Differences glyph
// names when there is no CMap. Fonts with neither keep the old behaviour (each
// byte read as latin1), so PDFs that already extracted well do not change.

import { Lexer, LATIN1, isName, isStr, isOp, type PdfDict, type PdfDocument, type PdfValue } from "./pdf-objects.js";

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

function utf16be(s: string): string {
  let out = "";
  for (let i = 0; i + 1 < s.length; i += 2) out += String.fromCharCode((s.charCodeAt(i) << 8) | s.charCodeAt(i + 1));
  if (s.length === 1) out += s; // malformed single byte: keep it
  return out;
}

/** Parse a ToUnicode CMap program (codespace, bfchar, bfrange). */
export function parseCMap(src: string): CMap {
  const cmap: CMap = { ranges: [], map: new Map() };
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
          if (isStr(a) && isStr(b)) cmap.map.set(key(a.bytes.length, bytesToInt(a.bytes)), utf16be(b.bytes));
          else if (isStr(a) && isName(b)) cmap.map.set(key(a.bytes.length, bytesToInt(a.bytes)), glyphToUnicode(b.name) ?? "");
        }
        break;
      case "endbfrange":
        for (let i = 0; i + 2 < stack.length; i += 3) {
          const a = stack[i], b = stack[i + 1], d = stack[i + 2];
          if (!isStr(a) || !isStr(b)) continue;
          const len = a.bytes.length;
          const lo = bytesToInt(a.bytes), hi = bytesToInt(b.bytes);
          if (hi < lo || hi - lo > 65535) continue;
          if (isStr(d)) {
            // Increment the last UTF-16 unit of the destination for each code.
            const base = utf16be(d.bytes);
            const head = base.slice(0, -1);
            const last = base.charCodeAt(base.length - 1);
            for (let c = lo; c <= hi; c++) cmap.map.set(key(len, c), head + String.fromCharCode(last + (c - lo)));
          } else if (Array.isArray(d)) {
            for (let c = lo; c <= hi && c - lo < d.length; c++) {
              const e = d[c - lo];
              if (isStr(e)) cmap.map.set(key(len, c), utf16be(e.bytes));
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
  const cacheKey = font;
  const hit = cache.get(cacheKey);
  if (hit) return hit;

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
      const cmap = parseCMap(LATIN1.decode(data));
      if (cmap.map.size > 0) dec = cmapDecoder(cmap, isType0, fallback, width);
    }
  } else if (isType0) {
    // Composite font without ToUnicode: codes are CIDs, not characters. With a
    // predefined UCS2 CMap name we could map them; otherwise emit nothing rather
    // than pairs of latin1 garbage.
    dec = cmapDecoder({ ranges: [], map: new Map() }, true, () => "", width);
  }
  cache.set(cacheKey, dec);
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
  if (!Array.isArray(widths)) return () => missing || DEFAULT_WIDTH;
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
    return out;
  }
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (m) return String.fromCodePoint(parseInt(m[1], 16));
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
