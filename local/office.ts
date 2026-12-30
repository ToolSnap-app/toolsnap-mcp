// Word (.docx, .docm) and Excel (.xlsx, .xlsm) files as text, read here with
// nothing but Node: both are a zip with XML inside. Read only.
//
// What a reader of the document would see is what comes out: text deleted with
// tracked changes and hidden text are left out, the numbers Word draws itself
// ("4.2", "Article 5.") are worked out, dates are dates and not serial numbers.
// Whatever could not be read is said in `notes`: a document that looks whole
// and is not is worse than an error.

import { inflateRawSync } from "node:zlib";
import type { OfficeReader, OfficeSheet, OfficeText } from "../src/tools/input.js";

/** Most bytes one file may unpack to: a zip of a few KB can hold gigabytes. */
export const OFFICE_MAX_UNPACKED = 200_000_000;
/** Most cells of a workbook held in memory, the empty ones between those with a value included. */
export const EXCEL_MAX_CELLS = 5_000_000;
/** Most characters the cells of a workbook may add up to: many cells can repeat one long text that is stored once. */
export const EXCEL_MAX_CHARS = 100_000_000;
const MAX_ENTRIES = 50_000;

const damaged = (why: string) => new Error(`The file is damaged or is not a real Office file (${why}).`);

// --- The zip -------------------------------------------------------------------

class Zip {
  private readonly entries = new Map<string, { method: number; packed: number; at: number; flags: number }>();
  private left = OFFICE_MAX_UNPACKED;

  constructor(private readonly b: Buffer) {
    if (b.length >= 8 && b.readUInt32BE(0) === 0xd0cf11e0) {
      throw new Error("The file is protected with a password, or is in the old Office format (.doc, .xls) under a new name. Save an unprotected copy as .docx or .xlsx.");
    }
    try {
      let end = b.length - 22;
      const stop = Math.max(0, end - 0xffff);
      while (end >= stop && b.readUInt32LE(end) !== 0x06054b50) end--;
      if (end < stop) throw damaged("it is not a zip");
      const count = b.readUInt16LE(end + 10);
      let p = b.readUInt32LE(end + 16);
      if (p === 0xffffffff || count === 0xffff || count > MAX_ENTRIES) throw new Error("The file is too large to be read here.");
      for (let i = 0; i < count; i++) {
        if (b.readUInt32LE(p) !== 0x02014b50) throw damaged("its list of parts is broken");
        const len = b.readUInt16LE(p + 28);
        // Part names do not distinguish case.
        const name = b.toString("utf8", p + 46, p + 46 + len).replace(/\\/g, "/").toLowerCase();
        if (!this.entries.has(name)) this.entries.set(name, { flags: b.readUInt16LE(p + 8), method: b.readUInt16LE(p + 10), packed: b.readUInt32LE(p + 20), at: b.readUInt32LE(p + 42) });
        p += 46 + len + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
      }
    } catch (err) {
      if (err instanceof RangeError) throw damaged("it is cut short");
      throw err;
    }
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  /** A part as text, or null when the file does not have it. */
  text(name: string): string | null {
    const e = this.entries.get(name.toLowerCase());
    if (!e) return null;
    if (e.flags & 1) throw new Error("The file is protected with a password. Save an unprotected copy.");
    let raw: Buffer;
    try {
      if (this.b.readUInt32LE(e.at) !== 0x04034b50) throw damaged(`${name} is not where it should be`);
      const from = e.at + 30 + this.b.readUInt16LE(e.at + 26) + this.b.readUInt16LE(e.at + 28);
      if (from + e.packed > this.b.length) throw damaged("it is cut short");
      const packed = this.b.subarray(from, from + e.packed);
      if (e.method === 0) raw = packed;
      else if (e.method === 8) raw = inflateRawSync(packed, { maxOutputLength: Math.max(1, this.left) });
      else throw damaged(`${name} is packed in a way Office does not use`);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ERR_BUFFER_TOO_LARGE") throw tooBig();
      if (err instanceof RangeError || code?.startsWith("Z_")) throw damaged(`${name} cannot be unpacked`);
      throw err;
    }
    this.left -= raw.length;
    if (this.left < 0) throw tooBig();
    return raw[0] === 0xff && raw[1] === 0xfe ? new TextDecoder("utf-16le").decode(raw) : new TextDecoder("utf-8").decode(raw);
  }
}

const tooBig = () => new Error(`The file unpacks to more than ${OFFICE_MAX_UNPACKED / 1_000_000} MB: too large to be read here.`);

// --- The XML ---------------------------------------------------------------------
// Read by hand, always forwards: no entity is ever expanded beyond the five of
// XML and numeric ones, and nothing goes back over the text.

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/gi, (all, e: string) => {
    if (e[0] !== "#") return ENTITY[e] ?? all;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "\uFFFD";
  });
}

const blank = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;

/** The value of an attribute, by its name without prefix. */
function attr(raw: string, want: string): string | undefined {
  let i = 0;
  for (;;) {
    const eq = raw.indexOf("=", i);
    if (eq < 0) return undefined;
    let e = eq;
    while (e > i && blank(raw.charCodeAt(e - 1))) e--;
    let s = e;
    while (s > i && !blank(raw.charCodeAt(s - 1))) s--;
    let q = eq + 1;
    while (q < raw.length && blank(raw.charCodeAt(q))) q++;
    const end = raw[q] === '"' || raw[q] === "'" ? raw.indexOf(raw[q], q + 1) : -1;
    if (end < 0) return undefined;
    const name = raw.slice(s, e);
    if (name.slice(name.indexOf(":") + 1) === want) return decode(raw.slice(q + 1, end));
    i = end + 1;
  }
}

interface Handler {
  /** `name` without prefix. `empty`: there will be no `close`. */
  open(name: string, attrs: string, empty: boolean): void;
  close(name: string): void;
  text(s: string): void;
}

function scan(xml: string, h: Handler): void {
  const n = xml.length;
  let i = 0;
  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) return;
    if (lt > i) h.text(decode(xml.slice(i, lt)));
    const c = xml.charCodeAt(lt + 1);
    if (c === 33 || c === 63) {
      const [opens, closes] = c === 63 ? ["<?", "?>"] : xml.startsWith("<!--", lt) ? ["<!--", "-->"] : xml.startsWith("<![CDATA[", lt) ? ["<![CDATA[", "]]>"] : ["", ""];
      if (!opens) throw damaged("its XML declares its own types");
      const end = xml.indexOf(closes, lt + opens.length);
      if (end < 0) throw damaged("its XML is cut short");
      if (opens === "<![CDATA[") h.text(xml.slice(lt + 9, end));
      i = end + closes.length;
      continue;
    }
    let j = lt + 1;
    let quote = 0;
    for (; ; j++) {
      if (j >= n) throw damaged("its XML is cut short");
      const ch = xml.charCodeAt(j);
      if (quote) {
        if (ch === quote) quote = 0;
      } else if (ch === 34 || ch === 39) quote = ch;
      else if (ch === 62) break;
    }
    const closing = c === 47;
    const empty = xml.charCodeAt(j - 1) === 47;
    const from = lt + (closing ? 2 : 1);
    let to = from;
    let colon = from;
    for (; to < j; to++) {
      const ch = xml.charCodeAt(to);
      if (blank(ch) || ch === 47) break;
      if (ch === 58) colon = to + 1;
    }
    const name = xml.slice(colon, to);
    if (closing) h.close(name);
    else h.open(name, xml.slice(to, empty ? j - 1 : j), empty);
    i = j + 1;
  }
}

/** A handler that ignores the elements in `skip` with all they hold. */
function skipping(skip: Set<string>, h: Handler, onSkip?: (name: string) => void): Handler {
  let inside = "";
  let depth = 0;
  return {
    open(name, attrs, empty) {
      if (depth) {
        if (name === inside && !empty) depth++;
      } else if (!empty && skip.has(name)) {
        inside = name;
        depth = 1;
        onSkip?.(name);
      } else h.open(name, attrs, empty);
    },
    close(name) {
      if (!depth) h.close(name);
      else if (name === inside) depth--;
    },
    text(s) {
      if (!depth) h.text(s);
    },
  };
}

/** Spaces around line breaks out, in one pass whatever their number. */
const joinLines = (s: string, by: string) => (s.includes("\n") ? s.split("\n").map((l) => l.trim()).filter((l) => l || by === "\n").join(by) : s);

const off = (v: string | undefined) => v === "0" || v === "false" || v === "off";
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// --- Word: styles and numbering ------------------------------------------------------

interface Style {
  name: string;
  basedOn?: string;
  outline?: number;
  numId?: string;
  ilvl?: number;
}

function readStyles(xml: string | null): Map<string, Style> {
  const out = new Map<string, Style>();
  let cur: Style | null = null;
  if (xml) {
    scan(xml, {
      open(name, a, empty) {
        if (name === "style") {
          cur = { name: "" };
          out.set(attr(a, "styleId") ?? "", cur);
          if (empty) cur = null;
        } else if (!cur) return;
        else if (name === "name") cur.name = (attr(a, "val") ?? "").toLowerCase();
        else if (name === "basedOn") cur.basedOn = attr(a, "val");
        else if (name === "outlineLvl") cur.outline = Number(attr(a, "val"));
        else if (name === "numId") cur.numId = attr(a, "val");
        else if (name === "ilvl") cur.ilvl = Number(attr(a, "val"));
      },
      close(name) {
        if (name === "style") cur = null;
      },
      text() {},
    });
  }
  return out;
}

/** What a style says once the ones it is based on are looked at too. */
function resolveStyle(styles: Map<string, Style>, id: string | undefined): { names: string[]; outline?: number; numId?: string; ilvl?: number } {
  const out: { names: string[]; outline?: number; numId?: string; ilvl?: number } = { names: [] };
  for (let hops = 0; id !== undefined && hops < 20; hops++) {
    const s = styles.get(id);
    if (!s) break;
    out.names.push(s.name);
    out.outline ??= s.outline;
    out.numId ??= s.numId;
    out.ilvl ??= s.ilvl;
    id = s.basedOn;
  }
  return out;
}

interface Level {
  start: number;
  format: string;
  text: string;
  legal: boolean;
  /** From which level (1 to 9) a paragraph starts this count again; 0, never. By default, any above it. */
  restart?: number;
}

interface NumberedList {
  list: string;
  starts: Map<number, number>;
  own: Map<number, Level>;
}

const ROMAN: [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];

function numberAs(n: number, format: string): string {
  if (format === "none") return "";
  if (format === "decimalZero") return String(n).padStart(2, "0");
  if (/Letter$/.test(format) && n > 0) {
    // After z, Word repeats the letter: aa, bb, cc.
    const s = String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.min(20, Math.floor((n - 1) / 26) + 1));
    return format.startsWith("upper") ? s.toUpperCase() : s;
  }
  if (/Roman$/.test(format) && n > 0 && n < 5000) {
    let s = "";
    for (const [v, r] of ROMAN) for (; n >= v; n -= v) s += r;
    return format.startsWith("upper") ? s.toUpperCase() : s;
  }
  return String(n);
}

/** The numbers Word draws in front of a paragraph, which are not in its text. */
class Numbering {
  private readonly lists = new Map<string, Map<number, Level>>();
  private readonly nums = new Map<string, NumberedList>();
  private readonly counts = new Map<string, (number | undefined)[]>();
  private readonly started = new Set<string>();

  constructor(xml: string | null) {
    if (!xml) return;
    let levels: Map<number, Level> | null = null;
    let level: Level | null = null;
    let num: NumberedList | null = null;
    let override = 0;
    let list = "";
    // A list may only say "as the list style X", and another one hold what X is.
    const definedBy = new Map<string, string>();
    const asStyle = new Map<string, string>();
    scan(xml, {
      open: (name, a) => {
        const val = () => attr(a, "val");
        if (name === "abstractNum") this.lists.set((list = attr(a, "abstractNumId") ?? ""), (levels = new Map()));
        else if (name === "num") this.nums.set(attr(a, "numId") ?? "", (num = { list: "", starts: new Map(), own: new Map() }));
        else if (name === "styleLink" && levels) definedBy.set(val() ?? "", list);
        else if (name === "numStyleLink" && levels) asStyle.set(list, val() ?? "");
        else if (name === "abstractNumId" && num) num.list = val() ?? "";
        else if (name === "lvlOverride") override = Number(attr(a, "ilvl")) || 0;
        else if (name === "startOverride" && num) num.starts.set(override, Number(val()) || 0);
        else if (name === "lvl" && (levels || num)) (levels ?? num!.own).set(Number(attr(a, "ilvl")) || 0, (level = { start: 0, format: "decimal", text: "", legal: false }));
        else if (!level) return;
        else if (name === "start") level.start = Number(val()) || 0;
        else if (name === "numFmt") level.format = val() ?? "decimal";
        else if (name === "lvlText") level.text = (val() ?? "").slice(0, 200);
        else if (name === "lvlRestart") level.restart = Number(val());
        else if (name === "isLgl") level.legal = !off(val());
      },
      close(name) {
        if (name === "abstractNum") levels = null;
        else if (name === "num") num = null;
        else if (name === "lvl") level = null;
      },
      text() {},
    });
    for (const [from, style] of asStyle) {
      const to = this.lists.get(definedBy.get(style) ?? "");
      if (to && !this.lists.get(from)?.size) this.lists.set(from, to);
    }
  }

  next(numId: string, lvl: number): string {
    const num = this.nums.get(numId);
    const levels = num && this.lists.get(num.list);
    const at = (l: number) => num?.own.get(l) ?? levels?.get(l);
    const level = at(lvl);
    if (!num || !level || !(lvl >= 0 && lvl <= 8)) return "";
    const counts = this.counts.get(num.list) ?? [];
    this.counts.set(num.list, counts);
    // The lists of a document share the count unless one says where it starts.
    if (!this.started.has(numId)) {
      this.started.add(numId);
      for (const l of num.starts.keys()) counts.length = Math.min(counts.length, l);
    }
    const startOf = (l: number) => num.starts.get(l) ?? at(l)?.start ?? 1;
    for (let l = 0; l < lvl; l++) counts[l] ??= startOf(l);
    counts[lvl] = counts[lvl] === undefined ? startOf(lvl) : counts[lvl]! + 1;
    for (let l = lvl + 1; l < counts.length; l++) if (lvl < (at(l)?.restart ?? l)) counts[l] = undefined;
    if (level.format === "bullet") return "-";
    return level.text.replace(/%([1-9])/g, (_, d: string) => {
      const l = Number(d) - 1;
      return numberAs(counts[l] ?? startOf(l), level.legal ? "decimal" : (at(l)?.format ?? "decimal"));
    }).trim();
  }
}

// --- Word: the text ----------------------------------------------------------------------

/** Wingdings characters that mean something in a form; any other becomes "\uFFFD". */
const SYMBOL: Record<string, string> = { FE: "☑", FD: "☒", A8: "☐", "6F": "☐", FC: "✓", FB: "✗", "6E": "■", A7: "▪", B7: "·", E0: "→" };

/** Tracked deletions, the old formats kept with them, and the second copy of a drawing kept for old programs. */
const NOT_SHOWN = new Set(["del", "moveFrom", "Fallback", "pPrChange", "rPrChange", "sectPrChange", "tblPrChange", "trPrChange", "tcPrChange", "tblGridChange", "tblPrExChange"]);

/** Equations on one line: without this, a fraction loses its bar and "b/2a" reads "b2a". */
const MATH: Record<string, [string, string]> = { num: ["(", ")"], den: ["/(", ")"], sup: ["^(", ")"], sub: ["_(", ")"], rad: ["√(", ")"] };

interface Paragraph {
  text: string;
  style?: string;
  outline?: number;
  numId?: string;
  ilvl?: number;
  /** The end of the paragraph was deleted with tracked changes. */
  gone?: boolean;
}

interface Seen {
  images: number;
  hidden: number;
  changes: number;
}

interface WordContext {
  styles: Map<string, Style>;
  numbering: Numbering;
  seen: Seen;
  /** Called with "footnoteReference" or "endnoteReference" and its id: the mark to leave in the text. */
  mark(kind: string, id: string): string;
}

/** The lines of a part: a paragraph or a table row each. `only`: the lines inside each element of that name, by its id. */
function wordLines(xml: string, ctx: WordContext, only?: string): { lines: string[]; byId: Map<string, { attrs: string; lines: string[] }> } {
  const byId = new Map<string, { attrs: string; lines: string[] }>();
  const root: string[] = [];
  const sinks: string[][] = [root];
  const rows: { cells: string[]; gone: boolean }[] = [];
  const paragraphs: Paragraph[] = [];
  // `p`: how deep its paragraph is. A text box is a paragraph inside a run of another one.
  const runs: { text: string; hidden: boolean; p: number }[] = [];
  const ownRun = () => (runs.length && runs[runs.length - 1].p === paragraphs.length ? runs[runs.length - 1] : undefined);
  let props = 0; // inside pPr, rPr, trPr…: what is there is format, not text
  let inText = false;
  let box: { checked?: boolean } | null = null;
  const brackets: { open: string; close: string; on: boolean }[] = [];
  let operator = "";
  const put = (s: string) => {
    const run = ownRun();
    if (run) run.text += s;
    else if (paragraphs.length) paragraphs[paragraphs.length - 1].text += s;
  };
  const endParagraph = () => {
    const p = paragraphs.pop();
    if (!p) return;
    const style = resolveStyle(ctx.styles, p.style);
    const text = joinLines(p.text, "\n").replace(/[\^_]\(\)/g, "").trim();
    if (!text && p.gone) return;
    if (style.names.some((n) => /^toc \d/.test(n))) return; // the table of contents repeats every heading
    const numId = p.numId ?? style.numId;
    const number = numId && numId !== "0" ? ctx.numbering.next(numId, p.ilvl ?? style.ilvl ?? 0) : "";
    if (!text) return void sinks[sinks.length - 1].push("");
    let level = p.outline ?? style.outline;
    if (level === undefined) {
      const named = style.names.map((n) => /^heading ([1-9])$/.exec(n)?.[1] ?? (n === "title" ? "1" : undefined)).find(Boolean);
      if (named) level = Number(named) - 1;
    }
    const line = number ? `${number} ${text}` : text;
    const heading = level !== undefined && level >= 0 && level < 9 && sinks.length === 1;
    sinks[sinks.length - 1].push(heading ? `${"#".repeat(Math.min(6, level! + 1))} ${joinLines(line, " ")}` : line);
  };
  const isProps = (n: string) => n === "pPr" || n === "rPr" || n === "trPr" || n === "tcPr" || n === "tblPr" || n === "sectPr" || n === "sdtPr" || n === "numPr";
  const h: Handler = {
    open(name, a, empty) {
      const p = paragraphs[paragraphs.length - 1];
      if (name === only) {
        const own = { attrs: a, lines: [] as string[] };
        byId.set(attr(a, "id") ?? String(byId.size), own);
        if (!empty) sinks.push(own.lines);
        return;
      }
      if (isProps(name)) {
        if (!empty) props++;
        return;
      }
      if (props) {
        if (name === "pStyle" && p) p.style = attr(a, "val");
        else if (name === "outlineLvl" && p) p.outline = Number(attr(a, "val"));
        else if (name === "numId" && p) p.numId = attr(a, "val");
        else if (name === "ilvl" && p) p.ilvl = Number(attr(a, "val"));
        else if (name === "vanish" && ownRun() && !off(attr(a, "val"))) ownRun()!.hidden = true;
        else if (name === "del") {
          // An empty <del/> in the properties: the paragraph mark, or the whole table row.
          ctx.seen.changes++;
          if (p && !ownRun()) p.gone = true;
          else if (!p && rows.length) rows[rows.length - 1].gone = true;
        }
        return;
      }
      if (name in MATH && !empty) put(MATH[name][0]);
      const bracket = brackets[brackets.length - 1];
      if (name === "d" && !empty) brackets.push({ open: "(", close: ")", on: false });
      else if (name === "begChr" && bracket) bracket.open = attr(a, "val") ?? "";
      else if (name === "endChr" && bracket) bracket.close = attr(a, "val") ?? "";
      else if (name === "e" && bracket && !bracket.on) {
        bracket.on = true;
        put(bracket.open);
      } else if (name === "naryPr") operator = "∫";
      else if (name === "chr" && operator) operator = attr(a, "val") ?? "";
      switch (name) {
        case "p":
          paragraphs.push({ text: "" });
          if (empty) endParagraph();
          break;
        case "r":
          if (!empty) runs.push({ text: "", hidden: false, p: paragraphs.length });
          break;
        case "t":
          inText = !empty;
          break;
        case "tab":
        case "ptab":
          put("\t");
          break;
        case "br":
        case "cr":
          put("\n");
          break;
        case "noBreakHyphen":
          put("-");
          break;
        case "sym": {
          const code = (attr(a, "char") ?? "").toUpperCase().replace(/^F0/, "");
          put(/wingdings/i.test(attr(a, "font") ?? "") ? (SYMBOL[code] ?? "\uFFFD") : "\uFFFD");
          break;
        }
        case "ins":
        case "moveTo": // also the name of a stroke in a drawing, which has no author
          if (attr(a, "author") !== undefined) ctx.seen.changes++;
          break;
        case "footnoteReference":
        case "endnoteReference":
          put(ctx.mark(name, attr(a, "id") ?? ""));
          break;
        case "blip":
        case "imagedata":
          ctx.seen.images++;
          break;
        case "checkBox":
          box = {};
          break;
        case "default":
          if (box && box.checked === undefined) box.checked = !off(attr(a, "val"));
          break;
        case "checked":
          if (box) box.checked = !off(attr(a, "val"));
          break;
        case "tr":
          if (!empty) rows.push({ cells: [], gone: false });
          break;
        case "tc":
          if (empty) rows[rows.length - 1]?.cells.push("");
          else sinks.push([]);
          break;
      }
    },
    close(name) {
      if (name === only) {
        sinks.pop();
        if (!sinks.length) sinks.push(root);
      } else if (isProps(name)) props = Math.max(0, props - 1);
      else if (name in MATH && !props) put(MATH[name][1]);
      else if (name === "d") put(brackets.pop()?.close ?? "");
      else if (name === "naryPr") {
        put(operator);
        operator = "";
      }
      else if (name === "t") inText = false;
      else if (name === "p") endParagraph();
      else if (name === "checkBox") {
        if (box) put(box.checked ? "☒" : "☐");
        box = null;
      } else if (name === "r") {
        const run = runs.pop();
        if (!run) return;
        if (run.hidden && run.text.trim()) ctx.seen.hidden++;
        else put(run.text);
      } else if (name === "tc") {
        if (sinks.length > 1) rows[rows.length - 1]?.cells.push(sinks.pop()!.join(" ").replace(/\s+/g, " ").trim());
      } else if (name === "tr") {
        const row = rows.pop();
        if (row && !row.gone && row.cells.some(Boolean)) sinks[sinks.length - 1].push(row.cells.join(" | "));
      }
    },
    text(s) {
      if (inText) put(s);
    },
  };
  scan(xml, skipping(NOT_SHOWN, h, (name) => {
    if (name === "del" || name === "moveFrom") ctx.seen.changes++;
  }));
  return { lines: root, byId };
}

/** Where a part's relations say another one is. */
function relations(zip: Zip, part: string): Map<string, { type: string; target: string }> {
  const slash = part.lastIndexOf("/") + 1;
  const out = new Map<string, { type: string; target: string }>();
  const xml = zip.text(`${part.slice(0, slash)}_rels/${part.slice(slash)}.rels`);
  if (!xml) return out;
  scan(xml, {
    open(name, a) {
      if (name !== "Relationship" || attr(a, "TargetMode") === "External") return;
      const target = attr(a, "Target") ?? "";
      const steps = target.startsWith("/") ? [] : part.slice(0, slash).split("/").filter(Boolean);
      for (const s of target.split("/")) {
        if (s === "..") steps.pop();
        else if (s && s !== ".") steps.push(s);
      }
      out.set(attr(a, "Id") ?? "", { type: (attr(a, "Type") ?? "").split("/").pop() ?? "", target: steps.join("/") });
    },
    close() {},
    text() {},
  });
  return out;
}

function mainPart(zip: Zip, usual: string): string {
  for (const r of relations(zip, "").values()) if (r.type === "officeDocument") return r.target;
  return usual;
}

const tidy = (lines: string[]) => lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

export function readWord(bytes: Uint8Array): OfficeText {
  const zip = new Zip(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const main = mainPart(zip, "word/document.xml");
  const xml = zip.text(main);
  if (xml === null || !/<(?:[\w.-]+:)?document[\s>\/]/.test(xml.slice(0, 20_000))) throw damaged("it has no Word document inside");
  const rels = [...relations(zip, main).values()];
  const part = (type: string) => {
    const r = rels.find((x) => x.type === type);
    return r ? zip.text(r.target) : null;
  };
  const seen: Seen = { images: 0, hidden: 0, changes: 0 };
  const order: { kind: string; id: string }[] = [];
  const ctx: WordContext = {
    styles: readStyles(part("styles")),
    numbering: new Numbering(part("numbering")),
    seen,
    mark(kind, id) {
      let n = order.findIndex((o) => o.kind === kind && o.id === id);
      if (n < 0) n = order.push({ kind, id }) - 1;
      return `[^${n + 1}]`;
    },
  };
  const quiet: WordContext = { ...ctx, mark: () => "" };
  const out: OfficeText = { text: tidy(wordLines(xml, ctx).lines), more: [], notes: [] };

  const noteXml = { footnoteReference: part("footnotes"), endnoteReference: part("endnotes") } as Record<string, string | null>;
  const notes = Object.fromEntries(Object.entries(noteXml).map(([k, x]) => [k, x ? wordLines(x, quiet, k === "footnoteReference" ? "footnote" : "endnote").byId : null]));
  const texts = order.map((o, i) => `[^${i + 1}]: ${tidy(notes[o.kind]?.get(o.id)?.lines ?? []) || "(the text of this note could not be found)"}`);
  if (texts.length) out.more.push({ name: "footnotes", text: texts.join("\n") });

  const commentsXml = part("comments");
  if (commentsXml) {
    const comments = [...wordLines(commentsXml, quiet, "comment").byId.values()].map((c) => `[Comment by ${attr(c.attrs, "author") || "unknown"}] ${tidy(c.lines)}`);
    if (comments.length) out.more.push({ name: "comments", text: comments.join("\n") });
  }
  const edges = new Set<string>();
  for (const r of rels) {
    if (r.type !== "header" && r.type !== "footer") continue;
    const x = zip.text(r.target);
    const t = x ? tidy(wordLines(x, quiet).lines) : "";
    if (t) edges.add(`[Page ${r.type}] ${t}`);
  }
  if (edges.size) out.more.push({ name: "page headers and footers", text: [...edges].join("\n") });

  if (seen.changes) out.notes.push("It has tracked changes: read as if they were all accepted (deleted text is left out).");
  if (seen.hidden) out.notes.push(`It has hidden text (${plural(seen.hidden, "piece")}), left out.`);
  if (seen.images) out.notes.push(`It has ${plural(seen.images, "image")}: what they show was not read.`);
  return out;
}

// --- Excel -----------------------------------------------------------------------------------

type NumberKind = "date" | "time" | "datetime" | "elapsed" | "percent" | { pad: number } | null;

function builtinFormat(id: number): NumberKind {
  if (id === 9 || id === 10) return "percent";
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 54) || id === 57 || id === 58) return "date";
  if ((id >= 18 && id <= 21) || id === 45 || id === 47 || (id >= 32 && id <= 35) || id === 55 || id === 56) return "time";
  if (id === 22) return "datetime";
  if (id === 46) return "elapsed";
  return null;
}

/** What a number format makes of a number: only what changes its meaning. */
export function formatKind(code: string): NumberKind {
  let bare = "";
  let elapsed = false;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === ";") break; // the rest is for negatives, zero and text
    if (c === '"' || c === "[") {
      const end = code.indexOf(c === '"' ? '"' : "]", i + 1);
      if (end < 0) break;
      if (c === "[" && /^(h+|m+|s+)$/i.test(code.slice(i + 1, end))) elapsed = true;
      i = end;
    } else if (c === "\\" || c === "_" || c === "*") i++;
    else bare += c.toLowerCase();
  }
  if (elapsed) return "elapsed";
  if (bare === "general" || bare === "standard" || bare === "") return null;
  if (bare.includes("%")) return "percent";
  if (/^0{2,}$/.test(bare)) return { pad: bare.length };
  if (/[#0?@]/.test(bare.replace(/s\.0+/g, "s"))) return null;
  const time = /[hs]/.test(bare);
  const date = /[yd]/.test(bare) || (!time && bare.includes("m"));
  return date ? (time ? "datetime" : "date") : time ? "time" : null;
}

const two = (n: number) => String(n).padStart(2, "0");
/** Excel keeps 15 digits: 0.1+0.2 is 0.3 in it, and 0.30000000000000004 in the file. */
const plainNumber = (n: number) => String(Number(n.toPrecision(15)));

export function formatNumber(raw: string, kind: NumberKind, date1904: boolean): string {
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) return raw;
  if (kind === null) return plainNumber(n);
  if (kind === "percent") return `${plainNumber(n * 100)}%`;
  if (typeof kind === "object") return Number.isInteger(n) && n >= 0 ? plainNumber(n).padStart(kind.pad, "0") : plainNumber(n);
  if (n < 0 || n >= 2_958_466) return plainNumber(n); // Excel cannot show it as a date either
  const seconds = Math.round(n * 86_400);
  const days = Math.floor(seconds / 86_400);
  const rest = seconds % 86_400;
  const clock = `${two(Math.floor(rest / 3600))}:${two(Math.floor(rest / 60) % 60)}:${two(rest % 60)}`;
  if (kind === "elapsed") return `${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
  if (kind === "time" && days === 0) return clock;
  if (days === 0 && !date1904) return kind === "datetime" && rest ? clock : plainNumber(n); // day 0: no date
  // Excel believes that 1900 was a leap year: its day 60 never was, and the ones before are one off.
  let day: string;
  if (!date1904 && days === 60) day = "1900-02-29";
  else day = new Date(Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : days < 60 ? 31 : 30) + days * 86_400_000).toISOString().slice(0, 10);
  return rest ? `${day} ${clock}` : day;
}

/** Excel writes a character XML cannot hold as _x000D_. */
const unescapeExcel = (s: string) => (s.includes("_x") ? s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))) : s).replace(/\r\n?/g, "\n");

function sharedStrings(xml: string | null): string[] {
  const out: string[] = [];
  if (!xml) return out;
  let cur = "";
  let on = false;
  // rPh: how to pronounce Japanese text, next to the text itself.
  scan(xml, skipping(new Set(["rPh"]), {
    open(name, _a, empty) {
      if (name === "si") {
        cur = "";
        if (empty) out.push("");
      } else if (name === "t") on = !empty;
    },
    close(name) {
      if (name === "t") on = false;
      else if (name === "si") out.push(unescapeExcel(cur));
    },
    text(s) {
      if (on) cur += s;
    },
  }));
  return out;
}

/** For each cell style, what its number format does. */
function cellFormats(xml: string | null): NumberKind[] {
  const custom = new Map<number, NumberKind>();
  const out: NumberKind[] = [];
  let inXfs = false;
  if (!xml) return out;
  scan(xml, {
    open(name, a, empty) {
      if (name === "numFmt") custom.set(Number(attr(a, "numFmtId")), formatKind(attr(a, "formatCode") ?? ""));
      else if (name === "cellXfs") inXfs = !empty;
      else if (name === "xf" && inXfs) {
        const id = Number(attr(a, "numFmtId") ?? 0);
        out.push(custom.has(id) ? custom.get(id)! : builtinFormat(id));
      }
    },
    close(name) {
      if (name === "cellXfs") inXfs = false;
    },
    text() {},
  });
  return out;
}

/** 0 for "A7", 27 for "AB7"; -1 when there is no column. */
function columnOf(ref: string): number {
  let n = 0;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i) & ~32;
    if (c < 65 || c > 90) break;
    n = n * 26 + c - 64;
  }
  return n - 1;
}

function readSheet(xml: string, sheet: OfficeSheet, strings: string[], formats: NumberKind[], date1904: boolean, budget: { cells: number; chars: number }): void {
  let rowNo = 0;
  let cells: string[] = [];
  /** The column of each of `cells`; not kept when they are the first ones, with no gap. */
  let at: number[] = [];
  const placed: (number[] | undefined)[] = [];
  const used = new Uint8Array(16_384);
  const tooMany = () => new Error(`The workbook has more than ${EXCEL_MAX_CELLS.toLocaleString("en-US")} cells: export the sheet to CSV and use csv_query on it.`);
  let col = -1;
  let type = "";
  let style = 0;
  let value = "";
  let formula: string | null = null;
  let into: "" | "v" | "f" | "t" = "";
  let hasValue = false;
  scan(xml, skipping(new Set(["rPh", "extLst"]), {
    open(name, a, empty) {
      if (name === "row") {
        rowNo = Number(attr(a, "r")) || rowNo + 1;
        cells = [];
        at = [];
        col = -1;
        if (attr(a, "hidden") && !off(attr(a, "hidden"))) sheet.hidden_rows++;
      } else if (name === "c") {
        const said = columnOf(attr(a, "r") ?? "");
        col = Math.min(16_383, said >= 0 && said < 16_384 ? said : col + 1);
        type = attr(a, "t") ?? "n";
        style = Number(attr(a, "s") ?? 0);
        value = "";
        formula = null;
        hasValue = false;
      } else if (name === "v" || name === "t" || name === "f") {
        if (name === "f") formula = "";
        else hasValue = true;
        into = empty ? "" : name;
      } else if (name === "mergeCell") sheet.merged++;
    },
    close(name) {
      if (name === "v" || name === "t" || name === "f") into = "";
      else if (name === "c") {
        let out: string;
        if (formula !== null && (!hasValue || (value === "" && type !== "str"))) {
          // Saved by a program that did not calculate it: there is no result to give.
          sheet.no_result++;
          out = formula ? `=${formula}` : "=(formula)";
        } else if (type === "s") out = strings[Number(value)] ?? "";
        else if (type === "b") out = value === "1" ? "TRUE" : "FALSE";
        else if (type === "n") out = formatNumber(value, formats[style] ?? null, date1904);
        else if (type === "d") out = value.replace(/T00:00:00(\.0+)?Z?$/, "").replace("T", " ");
        else out = unescapeExcel(value);
        if (out === "") return;
        budget.chars -= out.length;
        if (budget.chars < 0) throw new Error(`The cells of the workbook hold more than ${EXCEL_MAX_CHARS / 1_000_000} million characters: too large to be read here.`);
        if (--budget.cells < 0) throw tooMany();
        cells.push(out);
        at.push(col);
        used[col] = 1;
      } else if (name === "row" && cells.length) {
        sheet.rows.push({ row: rowNo, cells });
        placed.push(at.every((c, i) => c === i) ? undefined : at);
        cells = [];
      }
    },
    text(s) {
      if (into === "f") formula += s;
      else if (into) value += s;
    },
  }));
  // Now that it is known which columns hold something, each value goes to its own.
  const place = new Uint16Array(16_384);
  for (let c = 0; c < used.length; c++) if (used[c]) place[c] = sheet.cols.push(c) - 1;
  sheet.rows.forEach((r, i) => {
    const where = placed[i];
    if (!where) return; // its columns are the first ones, and all of them are used
    const line: string[] = [];
    r.cells.forEach((v, k) => {
      const c = place[where[k]];
      while (line.length < c) line.push("");
      line[c] = v;
    });
    budget.cells -= line.length - r.cells.length;
    if (budget.cells < 0) throw tooMany();
    r.cells = line;
  });
}

export function readExcel(bytes: Uint8Array): OfficeSheet[] {
  const zip = new Zip(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const main = mainPart(zip, "xl/workbook.xml");
  const xml = zip.text(main);
  if (xml === null) throw damaged("it has no workbook inside");
  const rels = relations(zip, main);
  const part = (type: string) => {
    const r = [...rels.values()].find((x) => x.type === type);
    return r ? zip.text(r.target) : null;
  };
  const listed: { name: string; id: string; hidden: boolean }[] = [];
  let date1904 = false;
  scan(xml, {
    open(name, a) {
      if (name === "sheet") listed.push({ name: attr(a, "name") ?? `Sheet ${listed.length + 1}`, id: attr(a, "id") ?? "", hidden: /hidden/i.test(attr(a, "state") ?? "") });
      else if (name === "workbookPr") date1904 = attr(a, "date1904") !== undefined && !off(attr(a, "date1904"));
    },
    close() {},
    text() {},
  });
  if (!listed.length) throw damaged("it has no sheets");
  const strings = sharedStrings(part("sharedStrings"));
  const formats = cellFormats(part("styles"));
  const budget = { cells: EXCEL_MAX_CELLS, chars: EXCEL_MAX_CHARS };
  return listed.map(({ name, id, hidden }) => {
    const sheet: OfficeSheet = { name, hidden, cols: [], rows: [], hidden_rows: 0, merged: 0, no_result: 0, chart: false };
    const rel = rels.get(id);
    if (rel && rel.type !== "worksheet") sheet.chart = true;
    else {
      const x = rel ? zip.text(rel.target) : null;
      if (x === null) throw damaged(`the sheet "${name}" is missing`);
      readSheet(x, sheet, strings, formats, date1904, budget);
    }
    return sheet;
  });
}

export const officeReader: OfficeReader = { word: readWord, excel: readExcel };
