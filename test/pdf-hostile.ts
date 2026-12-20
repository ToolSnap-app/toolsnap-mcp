/**
 * pdf_text_extract against hostile PDFs: the confirmed findings of the PR #171
 * robustness review (vault: mcp.toolsnap.app/23-plan/REVISION-PR171.md).
 *
 * Each case runs in its own Node process so its time and peak memory can be
 * measured cleanly. A case passes when the tool answers as expected (text or
 * a clear error) in under 2 s, with a peak RSS under 200 MB.
 *
 * Run: npx tsx test/pdf-hostile.ts
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_MS = 2_000;
const MAX_RSS_MB = 200;

interface Result { ok: boolean; out: string; ms: number; rssMB: number }

// ---------------------------------------------------------------------------
// Child: run one PDF through the tool, report time, peak RSS and the answer.
// ---------------------------------------------------------------------------
if (process.argv[2] === "--child") {
  const [file, argsJson] = process.argv.slice(3);
  const { pdfTextExtractTool } = await import("../src/tools/pdf-text-extract.js");
  const data = readFileSync(file).toString("base64");
  const extra = JSON.parse(argsJson) as Record<string, unknown>;
  const t0 = performance.now();
  let res: { ok: boolean; out: string };
  try {
    res = { ok: true, out: (await pdfTextExtractTool.runWithEnv!({ data, ...extra }, {})) as string };
  } catch (e) {
    res = { ok: false, out: e instanceof Error ? e.message : String(e) };
  }
  const ms = performance.now() - t0;
  const rssMB = process.resourceUsage().maxRSS / 1024; // maxRSS is in KB
  process.stdout.write(JSON.stringify({ ...res, ms, rssMB }));
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Parent
// ---------------------------------------------------------------------------
const { BUILDERS } = await import("./fixtures/pdf/hostile/hostile.js");
const { parsePageSpec } = await import("../src/tools/pdf-text-extract.js");
const { parseCMap } = await import("../src/tools/pdf-fonts.js");

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    console.log(`  ✓  ${name}`);
    passed++;
  } else {
    console.log(`  ✗  ${name}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

const self = fileURLToPath(import.meta.url);
const dir = mkdtempSync(join(tmpdir(), "pdf-hostile-"));

function runChild(file: string, args: Record<string, unknown>): Result {
  const r = spawnSync(process.execPath, ["--import", "tsx", self, "--child", file, JSON.stringify(args)], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0 || !r.stdout) {
    return { ok: false, out: `child failed (status ${r.status}, signal ${r.signal}): ${(r.stderr || "").slice(0, 300)}`, ms: Infinity, rssMB: Infinity };
  }
  return JSON.parse(r.stdout) as Result;
}

type Expect = (r: Result) => boolean;
const CASES: { finding: string; pdf: string; args?: Record<string, unknown>; expect: Expect; want: string }[] = [
  { finding: "1 form fan-out", pdf: "form-fanout", expect: (r) => !r.ok && /form XObject calls/.test(r.out), want: "budget error on form calls" },
  { finding: "2 bfrange CPU", pdf: "bfrange-cpu", expect: (r) => r.ok, want: "an answer" },
  { finding: "2 bfrange memory", pdf: "bfrange-mem", expect: (r) => r.ok && r.out === "A", want: '"A"' },
  { finding: "3 ObjStm amplification", pdf: "objstm-amp", expect: (r) => r.ok && r.out === "Hi", want: '"Hi"' },
  { finding: "4 digit run", pdf: "digits", expect: (r) => r.ok && r.out === "Hello", want: '"Hello"' },
  { finding: "5 Flate bomb", pdf: "bomb", expect: (r) => !r.ok && /expands past/.test(r.out), want: "budget error on inflate" },
  {
    finding: "6 page amplification",
    pdf: "pages-amp",
    expect: (r) => r.ok && r.out === "A".repeat(20_000) + "\n\n[Truncated at 20000 chars]",
    want: "20,000 A's and the truncation marker",
  },
  {
    finding: "6 page amplification, pages=4000-5000",
    pdf: "pages-amp",
    args: { pages: "4000-5000", maxChars: 300 },
    expect: (r) => r.ok && r.out.startsWith("[Page 4000]\nAAA") && r.out.endsWith("[Truncated at 300 chars]"),
    want: "page 4000, truncated",
  },
  { finding: "7 Helvetica without /Widths", pdf: "std14-spacing", expect: (r) => r.ok && r.out === "illicit trade\nMWMark", want: '"illicit trade\\nMWMark"' },
  { finding: "8 /Length cycle", pdf: "length-cycle", expect: (r) => r.ok && r.out === "Cyc", want: '"Cyc"' },
  { finding: "8 bad glyph name", pdf: "bad-glyph", expect: (r) => r.ok && r.out === "Hello\nWorld", want: '"Hello\\nWorld"' },
  { finding: "8 bad glyph name, pages=1", pdf: "bad-glyph", args: { pages: "1" }, expect: (r) => r.ok && r.out === "[Page 1]\nHello\nWorld", want: "page 1 readable" },
  { finding: "8 deep nesting", pdf: "deep-nesting", expect: (r) => r.ok && r.out === "Before", want: '"Before"' },
  { finding: "9 empty /Pages node", pdf: "empty-pages-node", args: { pages: "2" }, expect: (r) => r.ok && r.out === "[Page 2]\nSecond", want: '"[Page 2]\\nSecond"' },
  { finding: "9 incremental update packs a newer page", pdf: "incremental-objstm", expect: (r) => r.ok && r.out === "New", want: '"New"' },
  { finding: "9 empty /Pages node, out of range", pdf: "empty-pages-node", args: { pages: "3" }, expect: (r) => !r.ok && /has 2 pages/.test(r.out), want: "2 pages" },
];

async function main() {
  console.log(`\n[1] hostile PDFs (each < ${MAX_MS} ms, peak RSS < ${MAX_RSS_MB} MB, own process)`);
  for (const name of new Set(CASES.map((c) => c.pdf))) {
    writeFileSync(join(dir, `${name}.pdf`), await BUILDERS[name]());
  }
  try {
    for (const c of CASES) {
      const r = runChild(join(dir, `${c.pdf}.pdf`), c.args ?? {});
      const stats = `${Math.round(r.ms)} ms, ${Math.round(r.rssMB)} MB`;
      assert(`${c.finding}: ${c.want} (${stats})`, c.expect(r) && r.ms < MAX_MS && r.rssMB < MAX_RSS_MB, `${r.ok ? "OK" : "ERR"} ${JSON.stringify(r.out.slice(0, 160))}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n[2] small parsers (finding 10)");
  const t0 = performance.now();
  let err = "";
  try {
    parsePageSpec(Array(200_000).fill("1-5000").join(","));
  } catch (e) {
    err = String(e);
  }
  assert(`a 1.4 MB pages spec fails fast (${Math.round(performance.now() - t0)} ms)`, /too long/.test(err) && performance.now() - t0 < 50, err);
  let err2 = "";
  try {
    parsePageSpec("1-99999,100000-200000");
  } catch (e) {
    err2 = String(e);
  }
  assert("selecting more pages than any document may have fails", /too many pages/.test(err2), err2);

  const cmap = parseCMap(
    "1 begincodespacerange <0000> <FFFF> endcodespacerange " +
      "1 beginbfrange <0001> <0003> <D83DDFFE> endbfrange " + // 🟾 U+1F7FE, then U+1F7FF, U+1F800
      "1 beginbfrange <00FE> <0101> <00FE> endbfrange " + // þ ÿ Ā ā: carries past one byte
      "2 beginbfchar <0005> <D83D> <0006> <004100> endbfchar", // lone surrogate; odd length
  );
  const get = (code: number) => cmap.map.get(2 * 0x100000000 + code);
  assert("bfrange steps whole code points across a surrogate pair", get(1) === "\u{1F7FE}" && get(2) === "\u{1F7FF}" && get(3) === "\u{1F800}", JSON.stringify([get(1), get(2), get(3)]));
  assert("bfrange carries past the last byte", get(0xfe) === "þ" && get(0xff) === "ÿ" && get(0x100) === "Ā" && get(0x101) === "ā");
  assert("a lone surrogate becomes U+FFFD", get(5) === "\uFFFD", JSON.stringify(get(5)));
  assert("an odd-length destination keeps its last byte", get(6) === "A\u0000", JSON.stringify(get(6)));

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

await main();
