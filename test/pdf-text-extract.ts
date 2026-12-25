/**
 * Tests for pdf_text_extract (fase 1 of ToolSnap local, 20-12-2026) and a
 * smoke test for html_to_markdown, the two data tools that had none.
 *
 * The old parser read string bytes as latin1 and never applied a font's
 * /ToUnicode, so PDFs with subset fonts (the Apple developer contract, the
 * Fed's Financial Stability Report) came out as symbols. The fixture
 * test/fixtures/pdf/custom-encoding.pdf reproduces that in 2 KB; the old code
 * returned "\u0001\u0002\u0003\u0004 \u0005…" for it.
 *
 * Run: npx tsx test/pdf-text-extract.ts
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pdfTextExtractTool, parsePageSpec } from "../src/tools/pdf-text-extract.js";
import { htmlToMarkdownTool } from "../src/tools/html-to-markdown.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(join(here, "fixtures/pdf", name));

let passed = 0;
let failed = 0;

function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  ✓  ${name}`);
    passed++;
  } else {
    console.log(`  ✗  ${name}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

type Res = { ok: true; out: string } | { ok: false; err: string };

async function pdf(args: Record<string, unknown>): Promise<Res> {
  try {
    return { ok: true, out: await pdfTextExtractTool.runWithEnv!(args, {}) as string };
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e) };
  }
}

async function html(args: Record<string, unknown>): Promise<Res> {
  try {
    return { ok: true, out: await htmlToMarkdownTool.runWithEnv!(args, {}) as string };
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e) };
  }
}

/** Serve `body` for every fetch while `fn` runs. */
async function withFetch<T>(body: Uint8Array | string, contentType: string, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(typeof body === "string" ? body : new Uint8Array(body), {
      status: 200,
      headers: { "content-type": contentType },
    })) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

const ENCODED = fixture("custom-encoding.pdf");
const NO_TEXT = fixture("no-text.pdf");
const EXPECTED = "Quarterly revenue grew\nNet margin 14 percent\n\nPage two total 42";

/** The minimal plain-Helvetica PDF from test/upload-endpoint.ts (a PDF that always worked). */
function plainPdf(): Uint8Array {
  return new TextEncoder().encode(`%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>
endobj
4 0 obj
<< /Length 999 >>
stream
BT /F1 24 Tf 10 100 Td (Hello) Tj ET
endstream
endobj
5 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
trailer
<< /Size 6 /Root 1 0 R >>
%%EOF`);
}

async function main() {
  console.log("\n[1] custom fonts with ToUnicode, inside an object stream");
  {
    const r = await pdf({ data: b64(ENCODED) });
    assert("inline: text decoded through ToUnicode and Identity-H", r.ok && r.out === EXPECTED, JSON.stringify(r));
    assert("no control characters survive", r.ok && !/[\u0000-\u0008\u000e-\u001f]/.test(r.out));
  }

  console.log("\n[2] same PDF by URL");
  {
    const r = await withFetch(ENCODED, "application/pdf", () => pdf({ url: "https://example.com/report.pdf" }));
    assert("url: same text as inline", r.ok && r.out === EXPECTED, JSON.stringify(r));
  }

  console.log("\n[3] pages");
  {
    const r2 = await pdf({ data: b64(ENCODED), pages: "2" });
    assert("pages=2 → only page 2, labelled", r2.ok && r2.out === "[Page 2]\nPage two total 42", JSON.stringify(r2));
    const r12 = await pdf({ data: b64(ENCODED), pages: "2,1" });
    assert(
      "pages=2,1 → both, in page order",
      r12.ok && r12.out === "[Page 1]\nQuarterly revenue grew\nNet margin 14 percent\n\n[Page 2]\nPage two total 42",
      JSON.stringify(r12),
    );
    const rr = await pdf({ data: b64(ENCODED), pages: "1-2" });
    assert("pages=1-2 → range", rr.ok && rr.out === (r12.ok ? r12.out : ""), JSON.stringify(rr));
    const rUrl = await withFetch(ENCODED, "application/pdf", () => pdf({ url: "https://example.com/r.pdf", pages: "2" }));
    assert("pages works by URL too", rUrl.ok && rUrl.out === "[Page 2]\nPage two total 42", JSON.stringify(rUrl));
    const trunc = await pdf({ data: b64(ENCODED), pages: "1", maxChars: 10 });
    assert("maxChars still applies with pages", trunc.ok && trunc.out === "[Page 1]\nQ\n\n[Truncated at 10 chars]", JSON.stringify(trunc));
  }

  console.log("\n[4] pages out of bounds and malformed");
  {
    const r = await pdf({ data: b64(ENCODED), pages: "3" });
    assert("page 3 of 2 → error naming the page count", !r.ok && /Page 3 is out of range: the document has 2 pages/.test(r.err), JSON.stringify(r));
    const r2 = await pdf({ data: b64(ENCODED), pages: "1-9" });
    assert("range past the end → error", !r2.ok && /out of range/.test(r2.err), JSON.stringify(r2));
    for (const bad of ["abc", "0", "3-1", "1,,x"]) {
      const rb = await pdf({ data: b64(ENCODED), pages: bad });
      assert(`pages="${bad}" → invalid`, !rb.ok && /Invalid `pages`/.test(rb.err), JSON.stringify(rb));
    }
    assert("parsePageSpec dedups and sorts", JSON.stringify(parsePageSpec("10-12, 3,7,11")) === "[3,7,10,11,12]");
  }

  console.log("\n[5] PDF without a text layer");
  {
    const r = await pdf({ data: b64(NO_TEXT) });
    // Word for word: this server has no OCR tool to suggest (the local companion adds its own line, local/test/doc-tools.ts).
    assert("no text → the usual message, naming no tool", r.ok && r.out === "(No readable text found. The PDF may be scanned/image-based, AES-encrypted, or use unsupported encoding.)", JSON.stringify(r));
    const rp = await pdf({ data: b64(NO_TEXT), pages: "1" });
    assert("no text with pages → page marked empty", rp.ok && rp.out === "[Page 1]\n(no text on this page)", JSON.stringify(rp));
  }

  console.log("\n[6] PDFs that already worked keep working");
  {
    const r = await pdf({ data: b64(plainPdf()) });
    assert("plain Helvetica PDF with a wrong /Length → \"Hello\"", r.ok && r.out === "Hello", JSON.stringify(r));
    const html = await withFetch("<!doctype html><html><body>Not a PDF</body></html>", "text/html", () =>
      pdf({ url: "https://example.com/viewer" }),
    );
    assert("HTML served as the PDF → points at fetch_extract", !html.ok && /fetch_extract/.test(html.err), JSON.stringify(html));
    const both = await pdf({ data: b64(ENCODED), url: "https://example.com/x.pdf" });
    assert("url + data → error", !both.ok);
    const local = await pdf({ url: "/Users/me/file.pdf" });
    assert("local path → the local-file error", !local.ok && /Local file paths are not supported/.test(local.err), JSON.stringify(local));
  }

  console.log("\n[7] html_to_markdown");
  {
    const page = `<html><head><style>p{}</style></head><body><nav><a href="/">Home</a></nav><h1>Rates &amp; fees</h1><p>The rate is <a href="https://example.com/r">4.5%</a>.</p><ul><li>One</li><li>Two</li></ul><footer>Footer text</footer><script>alert(1)</script></body></html>`;
    const r = await html({ html: page });
    assert("heading", r.ok && r.out.includes("# Rates & fees"), JSON.stringify(r));
    assert("link", r.ok && r.out.includes("[4.5%](https://example.com/r)"), JSON.stringify(r));
    assert("list items", r.ok && r.out.includes("- One\n- Two"), JSON.stringify(r));
    assert("nav, footer and script removed", r.ok && !/Home|Footer|alert/.test(r.out), JSON.stringify(r));
    const viaUrl = await withFetch(page, "text/html", () => html({ url: "https://example.com/rates" }));
    assert("url gives the same Markdown as inline", viaUrl.ok && r.ok && viaUrl.out === r.out, JSON.stringify(viaUrl));
    const t = await html({ html: page, maxChars: 5 });
    assert("maxChars cuts with a marker", t.ok && t.out.endsWith("[Truncated at 5 chars]"), JSON.stringify(t));
    const neither = await html({});
    assert("neither url nor html → error", !neither.ok && /Provide either/.test(neither.err));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
