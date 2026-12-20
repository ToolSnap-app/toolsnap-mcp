/**
 * Fase 5 — step 1: download the six public documents of the blind set, record
 * URL and sha256, and write the text of each one page by page (the same pages
 * the evaluation later sends to the tools, so gold page numbers match).
 *
 *   EVAL_CACHE=<dir> npx tsx test/ai-eval/set2/prepare.ts
 *
 * Writes $EVAL_CACHE/set2/<id>.pages.json ([{page,text}]), <id>.txt (what the
 * question writer reads, with "=== page N ===" markers) and prints the manifest.
 * The manifest in the repo (manifest.json) is generated from this output.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractPDFPages } from "../../../src/tools/pdf-text-extract.js";
import { extractText } from "../../../src/tools/fetch-extract.js";
import { textToPages } from "../../../src/ai/doc-input.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(process.env.EVAL_CACHE ?? path.join(here, "..", ".cache"), "set2");
mkdirSync(CACHE, { recursive: true });

const DOCS = JSON.parse(readFileSync(path.join(here, "docs.json"), "utf8")) as { id: string; url: string; kind: "pdf" | "html"; lang: string; what: string; size: string }[];

const out: Record<string, unknown> = {};
for (const d of DOCS) {
  const file = path.join(CACHE, `${d.id}.${d.kind}`);
  if (!existsSync(file)) {
    const r = await fetch(d.url, { headers: { "User-Agent": "ToolSnap-eval/1.0" }, redirect: "follow" });
    if (!r.ok) throw new Error(`${d.id}: HTTP ${r.status}`);
    writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  }
  const bytes = readFileSync(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let pages: { page: number; text: string }[];
  if (d.kind === "pdf") {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    pages = (await extractPDFPages(ab)).pages.map((text, i) => ({ page: i + 1, text })).filter((p) => p.text.trim());
  } else {
    pages = textToPages(extractText(bytes.toString("utf8")));
  }
  writeFileSync(path.join(CACHE, `${d.id}.pages.json`), JSON.stringify(pages));
  writeFileSync(path.join(CACHE, `${d.id}.txt`), pages.map((p) => `=== page ${p.page} ===\n${p.text}`).join("\n\n"));
  const chars = pages.reduce((s, p) => s + p.text.length, 0);
  out[d.id] = { url: d.url, sha256, bytes: bytes.length, kind: d.kind, lang: d.lang, pages: pages.length, chars, what: d.what, size: d.size };
  console.error(`${d.id}: ${pages.length} pages, ${chars} chars`);
}
console.log(JSON.stringify(out, null, 1));
