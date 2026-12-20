// Memory findings of the PR #174 review (5, 6, 10): each call runs in a child
// process with a time limit, and its peak memory is measured.
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { check, done, here, tmpDir } from "./_support.js";

const dir = await tmpDir();

async function writeBig(file: string, head: string, line: string, mb: number): Promise<void> {
  const out = createWriteStream(file);
  out.write(head);
  let bytes = head.length;
  const chunk = line.repeat(Math.max(1, Math.floor(1_048_576 / line.length)));
  while (bytes < mb * 1_048_576) {
    bytes += chunk.length;
    if (!out.write(chunk)) await once(out, "drain");
  }
  out.end();
  await once(out, "finish");
}

function run(root: string, tool: string, args: object, timeoutMs = 120_000) {
  const r = spawnSync(process.execPath, ["--import", "tsx", path.join(here, "limits-child.ts"), root, tool, JSON.stringify(args)], {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    timeout: timeoutMs,
  });
  if (r.status !== 0) return { isError: true, text: `child failed (${r.signal ?? r.status}): ${r.stderr.slice(-500)}`, maxRSS_MB: -1, seconds: -1, crashed: true };
  return JSON.parse(r.stdout.trim().split("\n").pop()!) as { isError: boolean; text: string; maxRSS_MB: number; seconds: number; crashed?: boolean };
}

// 5. A CSV with a quote that never closes.
{
  const f = path.join(dir, "unclosed.csv");
  await writeBig(f, 'a,b\n1,"', "x".repeat(1023) + "\n", 200);
  const r = run(dir, "csv_query", { path: f });
  console.log(`5 unclosed quote: ${r.text.slice(0, 120)} | peak ${r.maxRSS_MB} MB, ${r.seconds}s`);
  check(!r.crashed && r.isError && /unclosed quote/.test(r.text) && r.maxRSS_MB < 300, `5 an unclosed quote stops with an error under 300 MB (${r.maxRSS_MB} MB)`);
  const o = run(dir, "doc_outline", { path: f });
  check(!o.crashed && o.maxRSS_MB < 300, `5 doc_outline on it stays under 300 MB (${o.maxRSS_MB} MB)`);
  await rm(f);
}

// 6. doc_search over 6 files of 30 MB: a total budget, files scored one by one.
{
  const S = path.join(dir, "search");
  await mkdir(S);
  for (let i = 0; i < 6; i++) await writeBig(path.join(S, `f${i}.txt`), "", `alpha beta gamma delta epsilon ${i} lorem ipsum dolor sit amet\n`, 30);
  const r = run(S, "doc_search", { path: S, query: "gamma" });
  const j = r.isError ? null : JSON.parse(r.text);
  console.log(`6 doc_search 6×30 MB: files ${j?.searched?.files}, peak ${r.maxRSS_MB} MB, ${r.seconds}s`);
  check(j && j.searched.files === 3 && /budget/.test(j.note ?? ""), "6 the 100 MB search budget stops after 3 files and says so");
  check(!r.crashed && r.maxRSS_MB < 600, `6 doc_search peak memory ${r.maxRSS_MB} MB < 600 MB (was 2.8 GB)`);
  await rm(S, { recursive: true });
}

// 6. Files loaded whole stop at 50 MB (JSON, HTML, text); PDF has its own 200 MB cap.
{
  const f = path.join(dir, "big.json");
  await writeBig(f, "[", '{"k":"vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv"},\n', 60);
  for (const [tool, args] of [["doc_outline", {}], ["doc_read", {}], ["json_query", { query: "$[0]" }], ["html_to_markdown", {}]] as const) {
    const r = run(dir, tool, { path: f, ...args });
    check(!r.crashed && r.isError && /too large/.test(r.text) && r.maxRSS_MB < 300, `6 ${tool} on a 60 MB JSON: "too large", ${r.maxRSS_MB} MB`);
  }
  await rm(f);
}

// 10. doc_outline on a CSV of 2 million short rows.
{
  const f = path.join(dir, "short.csv");
  await writeFile(f, "a\n" + "1\n".repeat(2_000_000));
  const r = run(dir, "doc_outline", { path: f });
  check(!r.crashed && !r.isError && JSON.parse(r.text).columns[0].name === "a", "10 doc_outline on 2 M short rows works (no stack overflow)");
}

await rm(dir, { recursive: true, force: true });
done();
