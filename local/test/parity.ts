// Parity: the same input given inline to the Worker's own dispatcher
// (scripts/stdio-server.ts) and by `path` to the companion gives the same
// output, for the five file tools.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { check, done, initialized, repo, startClient, tmpDir } from "./_support.js";

const dir = await tmpDir();
const CSV = 'name,city,n\nAna,Bilbao,3\nLuis,"Madrid, centro",7\nMarta,Bilbao,11\nPaco,Sevilla,\n';
const JSON_DOC = JSON.stringify({ items: [{ name: "a", price: 4, tags: ["x", "y"] }, { name: "b", price: 12 }], total: 2 });
const HTML = `<html><head><title>T</title></head><body><nav>Menu</nav><h1>Tariffs</h1><p>See <a href="https://example.com/t">the table</a> now.</p>
<table><tr><th>Plan</th><th>Price</th></tr><tr><td>Basic</td><td>4</td></tr><tr><td>Pro</td><td>12</td></tr></table></body></html>`;
const PDF = await readFile(path.join(repo, "test/fixtures/pdf/custom-encoding.pdf"));
await writeFile(path.join(dir, "a.csv"), CSV);
await writeFile(path.join(dir, "a.json"), JSON_DOC);
await writeFile(path.join(dir, "a.html"), HTML);
await writeFile(path.join(dir, "a.pdf"), PDF);

type Case = { name: string; tool: string; inline: Record<string, unknown>; file: string; extra?: Record<string, unknown> };
const cases: Case[] = [
  { name: "csv filter+sort", tool: "csv_query", inline: { csv: CSV }, file: "a.csv", extra: { filter: "city = Bilbao", sort_by: "n", sort_dir: "desc" } },
  { name: "csv select, csv out", tool: "csv_query", inline: { csv: CSV }, file: "a.csv", extra: { select: "name,n", format: "csv" } },
  { name: "csv contains+limit", tool: "csv_query", inline: { csv: CSV }, file: "a.csv", extra: { filter: "city contains ad", limit: 1 } },
  { name: "csv error", tool: "csv_query", inline: { csv: CSV }, file: "a.csv", extra: { select: "nope" } },
  { name: "json path query", tool: "json_query", inline: { json: JSON_DOC }, file: "a.json", extra: { query: "$.items[?(@.price > 5)].name" } },
  { name: "json whole", tool: "json_query", inline: { json: JSON_DOC }, file: "a.json", extra: { query: "$" } },
  { name: "html to markdown", tool: "html_to_markdown", inline: { html: HTML }, file: "a.html" },
  { name: "html table json", tool: "html_table_extract", inline: { html: HTML }, file: "a.html" },
  { name: "html table csv", tool: "html_table_extract", inline: { html: HTML }, file: "a.html", extra: { format: "csv", table_index: 0 } },
  { name: "pdf whole", tool: "pdf_text_extract", inline: { data: PDF.toString("base64") }, file: "a.pdf" },
  { name: "pdf page 2", tool: "pdf_text_extract", inline: { data: PDF.toString("base64") }, file: "a.pdf", extra: { pages: "2" } },
];

const worker = startClient([], { nodeArgs: ["--import", "tsx"], script: path.join(repo, "scripts/stdio-server.ts") });
await initialized(worker);
const local = startClient(["--offline", "--root", dir]);
await initialized(local);

for (const c of cases) {
  const a = await worker.tool(c.tool, { ...c.inline, ...c.extra });
  const b = await local.tool(c.tool, { path: path.join(dir, c.file), ...c.extra });
  check(a.text === b.text && a.isError === b.isError, `parity: ${c.name} (${a.text.length} chars${a.isError ? ", error" : ""})`);
  if (a.text !== b.text) console.error("worker:", a.text.slice(0, 300), "\nlocal :", b.text.slice(0, 300));
}
check((await worker.tool("csv_query", { csv: CSV })).text.length > 0, "the Worker side really answered");
await worker.close();
await local.close();
done();
