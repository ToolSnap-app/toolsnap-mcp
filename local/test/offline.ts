// --offline opens no connection: the companion is started with a spy on every
// socket / DNS / HTTP API, driven through every tool (URLs included), and no
// attempt may be recorded. Also: the fetch the tools see is disabled.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { check, done, here, initialized, startClient, tmpDir } from "./_support.js";

const dir = await tmpDir();
await writeFile(path.join(dir, "a.csv"), "a,b\n1,2\n");
await writeFile(path.join(dir, "a.txt"), "hello world\nsecond line\n");

const c = startClient(["--offline", "--root", dir], { nodeArgs: ["--import", pathToFileURL(path.join(here, "net-spy.mjs")).href] });
await initialized(c);

const list = await c.call("tools/list");
const names = list.result.tools.map((t: { name: string }) => t.name);
check(JSON.stringify(names) === JSON.stringify(["pdf_text_extract", "csv_query", "json_query", "html_to_markdown", "html_table_extract", "doc_outline", "doc_search", "doc_read"]), `offline lists only the local tools: ${names.join(", ")}`);

for (const tool of ["pdf_text_extract", "csv_query", "json_query", "html_to_markdown", "html_table_extract"]) {
  const r = await c.tool(tool, { url: "https://example.com/x", query: "$" });
  check(r.isError && /Offline mode/.test(r.text), `${tool} with a URL fails offline, without a connection`);
}
const nope = await c.tool("fetch_extract", { url: "https://example.com" });
check(nope.isError && /Tool not found/.test(nope.text), "a network tool is not available offline");

for (const [t, a] of [["csv_query", { path: path.join(dir, "a.csv") }], ["doc_outline", { path: path.join(dir, "a.txt") }], ["doc_search", { path: dir, query: "hello" }], ["doc_read", { path: path.join(dir, "a.txt") }]] as const) {
  const r = await c.tool(t, a);
  check(!r.isError, `${t} works on a local path`);
}
await c.close();
const attempts = c.stderr.join("").split("\n").filter((l) => l.startsWith("NETATTEMPT"));
check(attempts.length === 0, `no network attempt recorded (${attempts.length}${attempts.length ? ": " + attempts.join("; ") : ""})`);

const bad = startClient([], {});
const code = await new Promise<number | null>((r) => bad.child.once("exit", r));
check(code === 2, "without --offline the companion refuses to start (this release is offline only)");
done();
