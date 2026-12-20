// Minimal PDF object model for pdf_text_extract: a lexer for PDF objects and
// content streams, an object index (plain objects plus those packed inside
// /ObjStm object streams), and stream decoding (optional decryption + Flate).
//
// No xref parsing on purpose: the index is built by scanning for `N G obj`
// (last definition wins, which is what incremental updates mean), so a broken
// or missing xref table does not stop extraction. Dependency-free and limited
// to Web APIs, so it runs unchanged in a Worker and in Node.

export const LATIN1 = new TextDecoder("latin1");

export type PdfValue =
  | null
  | boolean
  | number
  | PdfName
  | PdfString
  | PdfRef
  | PdfValue[]
  | PdfDict
  | PdfStream
  | PdfOp;

export interface PdfName { kind: "name"; name: string }
/** A string's raw bytes, held as a latin1 string (one char per byte). */
export interface PdfString { kind: "str"; bytes: string }
export interface PdfRef { kind: "ref"; num: number; gen: number }
export interface PdfDict { kind: "dict"; map: Map<string, PdfValue> }
export interface PdfStream { kind: "stream"; dict: PdfDict; num: number; gen: number; start: number; end: number }
/** A bare keyword: a content-stream operator, or `R`/`obj`/`stream` in files. */
export interface PdfOp { kind: "op"; op: string }

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

export function isName(v: PdfValue | undefined, name?: string): v is PdfName {
  return !!v && typeof v === "object" && !Array.isArray(v) && v.kind === "name" && (name === undefined || v.name === name);
}
export function isDict(v: PdfValue | undefined): v is PdfDict {
  return !!v && typeof v === "object" && !Array.isArray(v) && v.kind === "dict";
}
export function isStream(v: PdfValue | undefined): v is PdfStream {
  return !!v && typeof v === "object" && !Array.isArray(v) && v.kind === "stream";
}
export function isRef(v: PdfValue | undefined): v is PdfRef {
  return !!v && typeof v === "object" && !Array.isArray(v) && v.kind === "ref";
}
export function isStr(v: PdfValue | undefined): v is PdfString {
  return !!v && typeof v === "object" && !Array.isArray(v) && v.kind === "str";
}
export function isOp(v: PdfValue | undefined): v is PdfOp {
  return !!v && typeof v === "object" && !Array.isArray(v) && v.kind === "op";
}

// ---------------------------------------------------------------------------
// Lexer / parser over a latin1 string (char index == byte index)
// ---------------------------------------------------------------------------

export class Lexer {
  pos: number;
  private depth = 0;
  constructor(public src: string, pos = 0, public end = src.length) {
    this.pos = pos;
  }

  skipWs(): void {
    const s = this.src;
    while (this.pos < this.end) {
      const c = s.charCodeAt(this.pos);
      if (WS.has(c)) {
        this.pos++;
      } else if (c === 0x25) {
        // comment to end of line
        while (this.pos < this.end) {
          const d = s.charCodeAt(this.pos);
          if (d === 0x0a || d === 0x0d) break;
          this.pos++;
        }
      } else {
        break;
      }
    }
  }

  /** Read one value. Returns undefined at end of input. */
  next(): PdfValue | undefined {
    this.skipWs();
    if (this.pos >= this.end) return undefined;
    const s = this.src;
    const c = s.charCodeAt(this.pos);

    if (c === 0x2f) return this.readName();
    if (c === 0x28) return { kind: "str", bytes: this.readLiteral() };
    if (c === 0x3c) {
      if (s.charCodeAt(this.pos + 1) === 0x3c) {
        this.pos += 2;
        if (++this.depth > MAX_NESTING) throw new PdfSyntaxError("PDF object nested too deeply.");
        try {
          return this.readDict();
        } finally {
          this.depth--;
        }
      }
      return { kind: "str", bytes: this.readHex() };
    }
    if (c === 0x5b) {
      this.pos++;
      if (++this.depth > MAX_NESTING) throw new PdfSyntaxError("PDF object nested too deeply.");
      try {
        return this.readArray();
      } finally {
        this.depth--;
      }
    }
    if (c === 0x5d || c === 0x3e || c === 0x29 || c === 0x7b || c === 0x7d) {
      // Stray delimiter: surface it as an operator so callers can skip it.
      this.pos++;
      return { kind: "op", op: String.fromCharCode(c) };
    }
    if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) {
      const start = this.pos;
      this.pos++;
      while (this.pos < this.end) {
        const d = s.charCodeAt(this.pos);
        if ((d >= 0x30 && d <= 0x39) || d === 0x2e || d === 0x2d) this.pos++;
        else break;
      }
      const n = parseFloat(s.slice(start, this.pos));
      return Number.isFinite(n) ? n : 0;
    }
    // Keyword / operator
    const start = this.pos;
    while (this.pos < this.end) {
      const d = s.charCodeAt(this.pos);
      if (WS.has(d) || DELIM.has(d)) break;
      this.pos++;
    }
    if (this.pos === start) this.pos++; // never stall
    const word = s.slice(start, this.pos);
    if (word === "true") return true;
    if (word === "false") return false;
    if (word === "null") return null;
    return { kind: "op", op: word };
  }

  /** Read a value, folding `num gen R` into a reference (file objects only). */
  nextObject(): PdfValue | undefined {
    const v = this.next();
    if (typeof v === "number" && Number.isInteger(v)) {
      const save = this.pos;
      const g = this.next();
      if (typeof g === "number" && Number.isInteger(g)) {
        const r = this.next();
        if (isOp(r) && r.op === "R") return { kind: "ref", num: v, gen: g };
      }
      this.pos = save;
    }
    return v;
  }


  private readArray(): PdfValue[] {
    const s = this.src;
    const arr: PdfValue[] = [];
    for (;;) {
      this.skipWs();
      if (this.pos >= this.end) return arr;
      if (s.charCodeAt(this.pos) === 0x5d) {
        this.pos++;
        return arr;
      }
      const v = this.next();
      if (v === undefined) return arr;
      if (isOp(v) && v.op === "R" && arr.length >= 2) {
        const gen = arr.pop();
        const num = arr.pop();
        if (typeof num === "number" && typeof gen === "number") {
          arr.push({ kind: "ref", num, gen });
          continue;
        }
        if (num !== undefined) arr.push(num);
        if (gen !== undefined) arr.push(gen);
      }
      arr.push(v);
    }
  }

  private readName(): PdfName {
    const s = this.src;
    this.pos++; // '/'
    let name = "";
    while (this.pos < this.end) {
      const d = s.charCodeAt(this.pos);
      if (WS.has(d) || DELIM.has(d)) break;
      if (d === 0x23 && this.pos + 2 < this.end) {
        const hex = s.slice(this.pos + 1, this.pos + 3);
        if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
          name += String.fromCharCode(parseInt(hex, 16));
          this.pos += 3;
          continue;
        }
      }
      name += s[this.pos++];
    }
    return { kind: "name", name };
  }

  private readDict(): PdfDict {
    const map = new Map<string, PdfValue>();
    const s = this.src;
    for (;;) {
      this.skipWs();
      if (this.pos >= this.end) break;
      if (s.charCodeAt(this.pos) === 0x3e && s.charCodeAt(this.pos + 1) === 0x3e) {
        this.pos += 2;
        break;
      }
      const k = this.next();
      if (k === undefined) break;
      if (!isName(k)) continue; // malformed: skip until a name
      const v = this.nextObject();
      if (v === undefined) break;
      map.set(k.name, v);
    }
    return { kind: "dict", map };
  }

  private readLiteral(): string {
    const s = this.src;
    let i = this.pos + 1;
    let depth = 1;
    let out = "";
    while (i < this.end && depth > 0) {
      const ch = s[i];
      if (ch === "\\") {
        const n = s[i + 1];
        switch (n) {
          case "n": out += "\n"; i += 2; continue;
          case "r": out += "\r"; i += 2; continue;
          case "t": out += "\t"; i += 2; continue;
          case "b": out += "\b"; i += 2; continue;
          case "f": out += "\f"; i += 2; continue;
          case "(": case ")": case "\\": out += n; i += 2; continue;
          case "\r": i += s[i + 2] === "\n" ? 3 : 2; continue; // line continuation
          case "\n": i += 2; continue;
          default: {
            if (n >= "0" && n <= "7") {
              let oct = "";
              let k = i + 1;
              while (k < this.end && oct.length < 3 && s[k] >= "0" && s[k] <= "7") oct += s[k++];
              out += String.fromCharCode(parseInt(oct, 8) & 0xff);
              i = k;
              continue;
            }
            if (n !== undefined) out += n;
            i += 2;
            continue;
          }
        }
      }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
      out += ch;
      i++;
    }
    this.pos = i;
    return out;
  }

  private readHex(): string {
    const s = this.src;
    let i = this.pos + 1;
    let hex = "";
    while (i < this.end && s.charCodeAt(i) !== 0x3e) {
      const c = s.charCodeAt(i);
      if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66)) hex += s[i];
      i++;
    }
    this.pos = i + 1;
    if (hex.length % 2 === 1) hex += "0";
    let out = "";
    for (let k = 0; k < hex.length; k += 2) out += String.fromCharCode(parseInt(hex.slice(k, k + 2), 16));
    return out;
  }
}

// ---------------------------------------------------------------------------
// Extraction budget: one place that bounds the work a single PDF can cause
// ---------------------------------------------------------------------------

/**
 * A PDF is attacker-controlled input to a free, anonymous tool running in a
 * 128 MB Worker. A few KB can describe gigabytes of work (Flate bombs, form
 * XObjects that call each other, CMap ranges, object-stream entries that all
 * point at the same big array). Every such amplifier charges this budget,
 * and running out ends the extraction with a clear error.
 */
export interface BudgetLimits {
  /** Inflated bytes of one stream. */
  streamBytes: number;
  /** Inflated bytes across the whole extraction. */
  totalBytes: number;
  /** Content-stream operators executed. */
  ops: number;
  /** Form XObject executions (each `Do` that runs a form). */
  formCalls: number;
  /** ToUnicode CMap entries across all fonts. */
  cmapEntries: number;
  /** Objects unpacked from /ObjStm streams. */
  objStmObjects: number;
}

export const DEFAULT_BUDGET: Readonly<BudgetLimits> = Object.freeze({
  streamBytes: 16 * 1024 * 1024,
  totalBytes: 64 * 1024 * 1024,
  ops: 3_000_000,
  formCalls: 20_000,
  cmapEntries: 1_000_000,
  objStmObjects: 500_000,
});

/** Thrown when a PDF exceeds the extraction budget. Never caught internally. */
export class PdfBudgetError extends Error {}

/** Hard nesting limit for arrays and dictionaries. */
const MAX_NESTING = 64;

export class PdfSyntaxError extends Error {}

export class Budget {
  bytes = 0;
  ops = 0;
  formCalls = 0;
  cmapEntries = 0;
  objStmObjects = 0;
  constructor(readonly limits: BudgetLimits = DEFAULT_BUDGET) {}

  private over(what: string, limit: number): never {
    throw new PdfBudgetError(
      `PDF too complex to extract: more than ${limit.toLocaleString("en-US")} ${what}. ` +
        "If you only need part of it, call again with `pages` (e.g. \"1-10\").",
    );
  }
  chargeBytes(n: number) {
    this.bytes += n;
    if (this.bytes > this.limits.totalBytes) this.over("bytes of decompressed streams", this.limits.totalBytes);
  }
  /** Room left for one stream's inflated bytes. */
  streamCap(): number {
    return Math.max(0, Math.min(this.limits.streamBytes, this.limits.totalBytes - this.bytes));
  }
  op() {
    if (++this.ops > this.limits.ops) this.over("content operators", this.limits.ops);
  }
  formCall() {
    if (++this.formCalls > this.limits.formCalls) this.over("form XObject calls", this.limits.formCalls);
  }
  cmapEntry() {
    if (++this.cmapEntries > this.limits.cmapEntries) this.over("font map entries", this.limits.cmapEntries);
  }
  objStmObject() {
    if (++this.objStmObjects > this.limits.objStmObjects) this.over("compressed objects", this.limits.objStmObjects);
  }
}

// ---------------------------------------------------------------------------
// Document: object index, resolution, stream decoding
// ---------------------------------------------------------------------------

export type Decrypt = (data: Uint8Array, num: number, gen: number) => Uint8Array;

/**
 * Inflate (zlib, then raw deflate) reading the output in chunks and stopping
 * as soon as it passes `cap` bytes: a Flate bomb never gets materialised.
 * Returns null when the data does not inflate (same as before: a stream that
 * errors at its end is dropped, not half-read).
 */
export async function inflateCapped(data: Uint8Array, cap: number): Promise<Uint8Array | null> {
  for (const format of ["deflate", "deflate-raw"] as const) {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const ds = new DecompressionStream(format);
      const writer = ds.writable.getWriter();
      const input = new Uint8Array(data.byteLength);
      input.set(data);
      writer.write(input).catch(() => {});
      writer.close().catch(() => {});
      reader = ds.readable.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > cap) {
          reader.cancel().catch(() => {});
          throw new PdfBudgetError(
            `PDF too complex to extract: a compressed stream expands past ${cap.toLocaleString("en-US")} bytes.`,
          );
        }
        chunks.push(value);
      }
      const out = new Uint8Array(total);
      let o = 0;
      for (const c of chunks) {
        out.set(c, o);
        o += c.byteLength;
      }
      return out;
    } catch (e) {
      if (e instanceof PdfBudgetError) throw e;
      reader?.cancel().catch(() => {});
    }
  }
  return null;
}

/** Decoded streams kept for reuse (fonts, forms drawn on many pages). */
const CACHE_ENTRY_MAX = 2 * 1024 * 1024;
const CACHE_TOTAL_MAX = 16 * 1024 * 1024;

export class PdfDocument {
  readonly text: string;
  private offsets = new Map<number, { off: number; gen: number }>(); // offset just after "obj"
  private compressed = new Map<number, { stm: number; pos: number }>(); // obj num -> its /ObjStm and that stream's file offset
  private cache = new Map<number, PdfValue | undefined>();
  private resolving = new Set<number>();
  private objStmCache = new Map<number, Map<number, PdfValue>>();
  private decodedCache = new Map<PdfStream, Uint8Array | null>();
  private decodedCacheBytes = 0;

  constructor(readonly bytes: Uint8Array, readonly decrypt: Decrypt | null, readonly budget: Budget = new Budget()) {
    this.text = LATIN1.decode(bytes);
    // Bounded counts and a digit lookbehind keep this linear on long digit runs.
    const re = /(?<!\d)(\d{1,10})\s+(\d{1,5})\s+obj\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.text)) !== null) {
      this.offsets.set(parseInt(m[1], 10), { off: m.index + m[0].length, gen: parseInt(m[2], 10) });
    }
  }

  num(v: PdfValue | undefined): number {
    const r = this.resolve(v);
    return typeof r === "number" ? r : 0;
  }

  /** The trailer's /Root, or the first /Type /Catalog object. */
  root(): PdfDict | null {
    const all = [...this.text.matchAll(/\/Root\s+(\d{1,10})\s+(\d{1,5})\s+R/g)];
    for (let i = all.length - 1; i >= 0; i--) {
      const v = this.get(parseInt(all[i][1], 10));
      if (isDict(v)) return v;
    }
    for (const n of [...this.offsets.keys(), ...this.compressed.keys()]) {
      const v = this.get(n);
      if (isDict(v) && isName(v.map.get("Type"), "Catalog")) return v;
    }
    return null;
  }

  resolve(v: PdfValue | undefined, depth = 0): PdfValue | undefined {
    if (isRef(v) && depth < 16) return this.resolve(this.get(v.num), depth + 1);
    return v;
  }

  dictOf(v: PdfValue | undefined): PdfDict | null {
    const r = this.resolve(v);
    if (isDict(r)) return r;
    if (isStream(r)) return r.dict;
    return null;
  }

  get(num: number): PdfValue | undefined {
    if (this.cache.has(num)) return this.cache.get(num);
    // A reference cycle (e.g. two streams whose /Length point at each other)
    // reads as a missing object instead of recursing forever.
    if (this.resolving.has(num)) return undefined;
    this.resolving.add(num);
    let v: PdfValue | undefined;
    try {
      const c = this.compressed.get(num);
      if (c) v = this.objStmCache.get(c.stm)?.get(num);
      else if (this.offsets.has(num)) v = this.getPlain(num);
    } catch (e) {
      if (e instanceof PdfBudgetError) throw e;
      v = undefined; // one malformed object must not sink the document
    } finally {
      this.resolving.delete(num);
    }
    this.cache.set(num, v);
    return v;
  }

  /** Open every /ObjStm and index the objects packed inside. Call once, before get(). */
  async loadObjectStreams(): Promise<void> {
    for (const [stm, entry] of [...this.offsets]) {
      let v: PdfValue | undefined;
      try {
        v = this.getPlain(stm);
      } catch {
        continue;
      }
      if (!isStream(v) || !isName(v.dict.map.get("Type"), "ObjStm")) continue;
      const data = await this.decodeStream(v);
      if (!data) continue;
      const src = LATIN1.decode(data);
      const n = Math.min(this.num(v.dict.map.get("N")), 1_000_000);
      const first = this.num(v.dict.map.get("First"));
      const head = new Lexer(src, 0, Math.min(first, src.length));
      const objs = new Map<number, PdfValue>();
      let lastOff = -1;
      for (let i = 0; i < n; i++) {
        const on = head.next();
        const off = head.next();
        if (typeof on !== "number" || typeof off !== "number") break;
        // Offsets must increase: entries that point back (at the same big
        // object, say) would make one byte range parse once per entry.
        if (off <= lastOff) continue;
        lastOff = off;
        // The most recent definition wins: the one further into the file
        // (an incremental update appends, whether plain or packed).
        const plain = this.offsets.get(on);
        if (plain && plain.off > entry.off) continue;
        const prev = this.compressed.get(on);
        if (prev && prev.pos > entry.off) continue;
        this.budget.objStmObject();
        let val: PdfValue | undefined;
        try {
          val = new Lexer(src, first + off).nextObject();
        } catch (e) {
          if (e instanceof PdfBudgetError) throw e;
          continue;
        }
        if (val === undefined) continue;
        objs.set(on, val);
        if (prev) this.objStmCache.get(prev.stm)?.delete(on);
        this.compressed.set(on, { stm, pos: entry.off });
        if (plain) this.offsets.delete(on);
      }
      this.objStmCache.set(stm, objs);
    }
    this.cache.clear();
  }

  private getPlain(num: number): PdfValue | undefined {
    const entry = this.offsets.get(num);
    if (!entry) return undefined;
    const { off, gen } = entry;
    const lx = new Lexer(this.text, off);
    const v = lx.nextObject();
    if (!isDict(v)) return v;
    const save = lx.pos;
    const kw = lx.next();
    if (!isOp(kw) || kw.op !== "stream") {
      lx.pos = save;
      return v;
    }
    let start = lx.pos;
    if (this.text.charCodeAt(start) === 0x0d) start++;
    if (this.text.charCodeAt(start) === 0x0a) start++;
    // Length may be direct or an indirect reference; validate against endstream.
    let end = -1;
    const lenV = v.map.get("Length");
    const len = typeof lenV === "number" ? lenV : isRef(lenV) ? this.num(lenV) : -1;
    if (len >= 0 && start + len <= this.text.length) {
      const probe = this.text.indexOf("endstream", start + len);
      if (probe !== -1 && probe - (start + len) <= 4) end = start + len;
    }
    if (end === -1) {
      const es = this.text.indexOf("endstream", start);
      if (es === -1) return v;
      end = es;
      if (end > start && this.text.charCodeAt(end - 1) === 0x0a) end--;
      if (end > start && this.text.charCodeAt(end - 1) === 0x0d) end--;
    }
    return { kind: "stream", dict: v, num, gen, start, end };
  }

  /** Decrypt + decompress a stream. null when a filter is unsupported or broken. */
  async decodeStream(st: PdfStream): Promise<Uint8Array | null> {
    if (this.decodedCache.has(st)) return this.decodedCache.get(st)!;
    let data: Uint8Array = this.bytes.slice(st.start, st.end);
    const type = st.dict.map.get("Type");
    if (this.decrypt && !isName(type, "XRef")) data = this.decrypt(data, st.num, st.gen);
    const f = this.resolve(st.dict.map.get("Filter"));
    const filters = Array.isArray(f) ? f.map((x) => this.resolve(x)) : f ? [f] : [];
    let out: Uint8Array | null = data;
    for (const flt of filters) {
      if (!out) break;
      if (isName(flt, "FlateDecode") || isName(flt, "Fl")) {
        out = await inflateCapped(out, this.budget.streamCap());
        if (out) this.budget.chargeBytes(out.byteLength);
      } else out = null; // DCT, LZW, ASCII85… hold no text we can read here
    }
    // Keep small results for reuse; never let the cache grow with the input.
    const size = out?.byteLength ?? 0;
    if (size <= CACHE_ENTRY_MAX && this.decodedCacheBytes + size <= CACHE_TOTAL_MAX) {
      this.decodedCache.set(st, out);
      this.decodedCacheBytes += size;
    }
    return out;
  }
}
