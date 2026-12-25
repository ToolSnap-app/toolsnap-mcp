// Helpers for the pdf_ocr tests that need the real engine (ocr-e2e.ts, ocr-memory.ts).
import { constants, deflateRawSync, deflateSync, inflateSync } from "node:zlib";
import { PDFName, type PDFDocument } from "pdf-lib";

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b: Uint8Array) => {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
export function png(w: number, h: number, px: Uint8Array): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    Buffer.from(data).copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) Buffer.from(px.subarray(y * w, (y + 1) * w)).copy(raw, y * (w + 1) + 1);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())]);
}

/** A grey PNG without row filters, as pdf_ocr writes its pictures, back to 8-bit grey. */
export function unpng(b: Uint8Array): { width: number; height: number; px: Uint8Array; bits: number } {
  const v = Buffer.from(b), width = v.readUInt32BE(16), height = v.readUInt32BE(20), bits = v[24], data: Buffer[] = [];
  for (let o = 8; o < v.length; o += v.readUInt32BE(o) + 12) if (v.toString("latin1", o + 4, o + 8) === "IDAT") data.push(v.subarray(o + 8, o + 8 + v.readUInt32BE(o)));
  const raw = inflateSync(Buffer.concat(data)), top = (1 << bits) - 1, row = Math.ceil((width * bits) / 8) + 1;
  const px = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) px[y * width + x] = (((raw[y * row + 1 + ((x * bits) >> 3)] >> (8 - bits - ((x * bits) % 8))) & top) * 255) / top;
  return { width, height, px, bits };
}

/** A page-sized picture of random grey noise: the slowest thing Tesseract can be given. */
export function noisePng(w = 1700, h = 2200): Uint8Array {
  const px = new Uint8Array(w * h);
  for (let k = 0; k < px.length; k++) px[k] = (Math.random() * 256) | 0;
  return png(w, h, px);
}

/**
 * The grey picture a flatbed gives of a sheet: paper that is not white, darker
 * towards the bottom, with grain. Same numbers on every run.
 */
export function greyScan(w: number, h: number, ink: (i: number) => number, { paper = 245, fall = 25, grain = 3 } = {}): Uint8Array {
  let seed = 1;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const px = new Uint8Array(w * h);
  for (let i = 0; i < px.length; i++) {
    const noise = (rnd() + rnd() + rnd() + rnd() - 2) * 1.73 * grain;
    px[i] = Math.max(0, Math.min(255, Math.round(paper - (fall * Math.floor(i / w)) / h - ink(i) + noise)));
  }
  return px;
}

/**
 * What a fax machine or a black-and-white photocopy makes of a shaded page:
 * only black and white, the shade turned into dots (Floyd-Steinberg error
 * diffusion). `shade` gives the share of ink added at each pixel, 0 to 1.
 */
export function photocopy(w: number, h: number, px: Uint8Array, shade: (x: number, y: number) => number): Uint8Array {
  let seed = 7;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const v = Float32Array.from(px, (p, i) => p * (1 - shade(i % w, Math.floor(i / w)))), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x, o = v[i] + (rnd() - 0.5) * 30 < 128 ? 0 : 255, e = v[i] - o;
      out[i] = o;
      if (x + 1 < w) v[i + 1] += (e * 7) / 16;
      if (y + 1 === h) continue;
      if (x) v[i + w - 1] += (e * 3) / 16;
      v[i + w] += (e * 5) / 16;
      if (x + 1 < w) v[i + w + 1] += e / 16;
    }
  return out;
}

/** Adds a cross-reference stream that claims two thousand million entries; pdf-lib used to build them all. */
export function addXrefBomb(doc: PDFDocument): void {
  const n = 2_000_000_000;
  doc.context.register(doc.context.flateStream(new Uint8Array(10), { Type: "XRef", Size: n, W: [0, 0, 0], Index: [0, n], Root: doc.context.trailerInfo.Root! }));
}

/**
 * Adds to a PDF an object stream of about 40 KB that inflates to 24 GB of
 * spaces (Flate inside Flate). No page refers to it, so PDFium never opens
 * it; pdf-lib inflates every object stream when it loads a document.
 */
export function addInflationBomb(doc: PDFDocument): void {
  const seg = deflateRawSync(Buffer.alloc(1 << 24, 0x20), { level: 9, finishFlush: constants.Z_FULL_FLUSH });
  const inner = Buffer.concat([Buffer.from([0x78, 0xda]), ...Array<Buffer>(1536).fill(seg), deflateRawSync(Buffer.alloc(0)), Buffer.from([0, 0, 0, 1])]);
  const flate = PDFName.of("FlateDecode");
  doc.context.register(doc.context.stream(deflateSync(inner, { level: 9 }), { Type: "ObjStm", N: 1, First: 5, Filter: doc.context.obj([flate, flate]) }));
}
