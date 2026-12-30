// --offline opens no connection: the companion is started with a spy on every
// socket / DNS / HTTP API, driven through every tool (URLs included), and no
// attempt may be recorded. Also: the fetch the tools see is disabled.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { check, done, here, initialized, onlineEnv, startClient, tmpDir } from "./_support.js";

const dir = await tmpDir();
await writeFile(path.join(dir, "a.csv"), "a,b\n1,2\n");
await writeFile(path.join(dir, "a.txt"), "hello world\nsecond line\n");

const spy = { nodeArgs: ["--import", pathToFileURL(path.join(here, "net-spy.mjs")).href] };
const netAttempts = (lines: string[]) => lines.join("").split("\n").filter((l) => l.startsWith("NETATTEMPT"));
const c = startClient(["--offline", "--root", dir], spy);
const init = await c.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
{
  const how = String(init.result?.instructions ?? "");
  check(["doc_outline", "doc_search", "doc_read", "pdf_ocr", "csv_query", "output_path"].every((t) => how.includes(t)), "the instructions name what to use for each kind of file");
  check(/words, not meaning/.test(how) && how.length < 1500 && !/tool_catalog/.test(how), `and say how to search, briefly, without the server's tools (${how.length} characters)`);
}
check(JSON.stringify(init.result.capabilities) === '{"tools":{}}', "offline the list never changes: tools.listChanged is not declared");
c.notify("notifications/initialized");

const list = await c.call("tools/list");
const names = list.result.tools.map((t: { name: string }) => t.name);
check(JSON.stringify(names) === JSON.stringify(["pdf_text_extract", "csv_query", "json_query", "html_to_markdown", "html_table_extract", "doc_outline", "doc_search", "doc_read", "pdf_ocr"]), `offline lists only the local tools: ${names.join(", ")}`);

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
// Longer than the first background retries of the online mode (1 s, then 2 s).
await new Promise((r) => setTimeout(r, 3500));
check(!c.stdout.some((l) => l.includes("list_changed")), "offline: no list_changed");
await c.close();
const attempts = netAttempts(c.stderr);
check(attempts.length === 0, `no network attempt recorded (${attempts.length}${attempts.length ? ": " + attempts.join("; ") : ""})`);

// Phase 3: online is the default. Without --offline the companion starts and
// answers even when the server cannot be reached (here, a closed port): the
// local tools are listed, the remote ones are not.
const online = startClient(["--root", dir], { ...spy, env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: "http://127.0.0.1:9/mcp" }) });
await initialized(online);
const onlineList = await online.call("tools/list");
check(onlineList.result.tools.length === 9, "without --offline it starts online; with the server unreachable it lists the local tools");
const unreachable = await online.tool("fetch_extract", { url: "https://example.com" });
check(unreachable.isError && /Could not reach ToolSnap/.test(unreachable.text), "a remote tool with the server unreachable gives a clear error");
await online.close();
check(netAttempts(online.stderr).length > 0, "the spy does record the online mode's attempts (so its silence offline means something)");
done();
