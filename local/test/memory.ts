// csv_query on a 500 MB CSV (generated here, not committed) must stay under
// 300 MB of peak memory. Set CSV_MB to try other sizes.
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { check, done, here, tmpDir } from "./_support.js";

const MB = Number(process.env.CSV_MB ?? 500);
const dir = await tmpDir();
const file = path.join(dir, "big.csv");

const out = createWriteStream(file);
const header = "id,name,city,amount,note\n";
out.write(header);
let bytes = header.length;
let id = 0;
const t0 = Date.now();
while (bytes < MB * 1024 * 1024) {
  let chunk = "";
  for (let i = 0; i < 20_000; i++, id++) chunk += `${id},name${id % 1000},"City, ${id % 50}",${(id * 7919) % 100000},"some free text with a ""quote"" for row ${id}"\n`;
  bytes += chunk.length;
  if (!out.write(chunk)) await once(out, "drain");
}
out.end();
await once(out, "finish");
console.log(`generated ${(bytes / 1048576).toFixed(0)} MB, ${id} rows in ${(Date.now() - t0) / 1000}s`);

const run = (query: object) => {
  const r = spawnSync(process.execPath, ["--import", "tsx", path.join(here, "memory-child.ts"), file, JSON.stringify(query)], { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`child failed: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").pop()!);
};

const cases: [string, object][] = [
  ["no match: reads the whole file", { filter: "amount > 99999999", limit: 5 }],
  ["sorted top 10 over every row", { sort_by: "amount", sort_dir: "desc", limit: 10, select: "id,amount" }],
  ["first rows (still scans every row: exact total_rows)", { limit: 5 }],
];
for (const [name, q] of cases) {
  const r = run(q);
  console.log(`${name}: peak ${r.maxRSS_MB} MB (start ${r.baseRSS_MB} MB), ${r.seconds}s`);
  check(!r.isError && r.maxRSS_MB < 300, `${name}: peak memory ${r.maxRSS_MB} MB < 300 MB`);
}
const full = run({ limit: 5, select: "id" });
const total = /"total_rows": ?(\d+)/.exec(full.preview);
check(total && Number(total[1]) === id, `the query counted every row (${total?.[1]} of ${id})`);
await rm(dir, { recursive: true, force: true });
done();
