// Online mode against a simulated server: the joined tools/list, the client
// identity and session, one test per row of the routing table (use_tool with
// a path and a file tool with a URL included), credentials, the payment
// notice, the minimum-version contract and the "what left your machine" line.
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { check, done, initialized, onlineEnv, startClient, tmpDir } from "./_support.js";
import { startRemote, pdfWithPages } from "./_remote.js";
import { VERSION } from "../version.js";
import { ROUTES } from "../routing.js";

const remote = await startRemote();
const home = await tmpDir();
const dir = await tmpDir();
await writeFile(path.join(dir, "a.csv"), "a,b\n1,2\n");
await writeFile(path.join(dir, "notes.md"), "# Notes\n\nThe refund window is 30 days.\n");
await writeFile(path.join(dir, "three.pdf"), pdfWithPages(["First page alpha", "Second page beta", "Third page gamma"]));

const FAKE_KEY = "sk_test_" + "Q".repeat(43);
const c = startClient(["--root", dir], { env: onlineEnv(home, { TOOLSNAP_REMOTE: remote.url, TOOLSNAP_API_KEY: FAKE_KEY }) });
await initialized(c);

// --- tools/list -----------------------------------------------------------
const list = await c.call("tools/list");
const tools = list.result.tools as { name: string; description: string; inputSchema: any }[];
const names = tools.map((t) => t.name);
check(names.slice(0, 8).join() === "pdf_text_extract,csv_query,json_query,html_to_markdown,html_table_extract,doc_outline,doc_search,doc_read", "tools/list starts with the local tools");
check(["tool_catalog", "use_tool", "fetch_extract", "doc_ask", "paid_tool"].every((n) => names.includes(n)), "tools/list adds the remote tools");
check(names.filter((n) => n === "pdf_text_extract").length === 1 && !tools.find((t) => t.name === "pdf_text_extract")!.description.includes("REMOTE COPY"), "a tool that exists on both sides is listed once, the local one");
check(!!tools.find((t) => t.name === "csv_query")!.inputSchema.properties.url, "online, the file tools advertise url again (forwarded to the server)");
const docAsk = tools.find((t) => t.name === "doc_ask")!;
check(!!docAsk.inputSchema.properties.path && !docAsk.inputSchema.required.includes("pages"), "doc_ask gains path, and pages stops being required");

const init = remote.seen.find((s) => s.body.method === "initialize")!;
check(init.body.params.clientInfo.name === "toolsnap-local" && init.body.params.clientInfo.version === VERSION, `identifies as toolsnap-local/${VERSION}`);
check(init.headers["user-agent"] === `toolsnap-local/${VERSION}`, "User-Agent toolsnap-local/<version>");
check(remote.seen.filter((s) => s.body.method === "tools/list").every((s) => s.headers["mcp-session-id"] === "sess-fake-1"), "the session id from initialize is echoed");
check(remote.seen.every((s) => s.headers.authorization === `Bearer ${FAKE_KEY}`), "every request carries the API key as Authorization: Bearer");

// --- routing, one row at a time ------------------------------------------
const before = () => remote.calls().length;
async function routed(label: string, name: string, args: Record<string, unknown>, expect: "local" | "remote" | "error", extra?: (r: { text: string; isError: boolean }) => boolean) {
  const n = before();
  const r = await c.tool(name, args);
  const went = remote.calls().length > n;
  const okWhere = expect === "remote" ? went : !went;
  const okErr = expect === "error" ? r.isError : true;
  check(okWhere && okErr && (extra ? extra(r) : true), `${label} → ${expect}${okWhere ? "" : " (went " + (went ? "remote" : "nowhere") + ")"}: ${r.text.slice(0, 90).replace(/\n/g, " ")}`);
  return r;
}

const csv = path.join(dir, "a.csv");
for (const t of ["pdf_text_extract", "csv_query", "json_query", "html_to_markdown", "html_table_extract"]) {
  await routed(`${t} with url`, t, { url: "https://example.com/f" }, "remote", (r) => r.text.startsWith(`remote:${t}`));
}
await routed("csv_query with path", "csv_query", { path: csv }, "local", (r) => !r.isError && r.text.includes('"a"'));
await routed("csv_query inline", "csv_query", { csv: "x,y\n3,4\n" }, "local", (r) => !r.isError && r.text.includes('"x"'));
await routed("html_to_markdown inline", "html_to_markdown", { html: "<h1>Hi</h1>" }, "local", (r) => r.text.includes("# Hi"));
await routed("csv_query with path and url (path wins: local, which refuses both)", "csv_query", { path: csv, url: "https://example.com/x.csv" }, "local", (r) => r.isError);
for (const t of ["doc_outline", "doc_search", "doc_read"]) {
  await routed(t, t, { path: path.join(dir, "notes.md"), query: "refund" }, "local", (r) => !r.isError);
}
await routed("fetch_extract", "fetch_extract", { url: "https://example.com" }, "remote", (r) => r.text.startsWith("remote:fetch_extract"));
await routed("tool_catalog", "tool_catalog", {}, "remote");
await routed("a tool unknown to the table (account_balance)", "account_balance", {}, "remote");
await routed("remove_background with path", "remove_background", { path: path.join(dir, "notes.md") }, "error", (r) => /pass a URL/.test(r.text));
await routed("remove_background with url", "remove_background", { image_url: "https://example.com/x.png" }, "remote");
await routed("csv_query_xl with path", "csv_query_xl", { path: csv }, "error", (r) => /csv_query with path/.test(r.text));
await routed("a remote tool given output_path", "fetch_extract", { url: "https://example.com", output_path: "x.md" }, "error", (r) => /output_path only works/.test(r.text));
await routed("use_tool → csv_query with path", "use_tool", { name: "csv_query", args: { path: csv } }, "local", (r) => !r.isError && r.text.includes('"a"'));
await routed("use_tool → fetch_extract", "use_tool", { name: "fetch_extract", args: { url: "https://example.com" } }, "remote", (r) => r.text.startsWith("remote:fetch_extract"));
const last = remote.calls().at(-1)!;
check(last.name === "use_tool" && last.args.name === "fetch_extract", "use_tool to a remote tool is forwarded as use_tool");
await routed("use_tool → remove_background with path", "use_tool", { name: "remove_background", args: { path: csv } }, "error");
await routed("use_tool → doc_find with path", "use_tool", { name: "doc_find", args: { path: path.join(dir, "notes.md"), about: "refund" } }, "remote", (r) => /doc_find got 1 pages: 1/.test(r.text) && /Sent 1 passage /.test(r.text));
await routed("doc_ask with path and pages", "doc_ask", { path: csv, pages: [] }, "error", (r) => /not both/.test(r.text));
check(Object.keys(ROUTES).length >= 17, `routing table has a row for every special tool (${Object.keys(ROUTES).length})`);
check(remote.calls().every((x) => !JSON.stringify(x.args).includes(dir)), "no local path ever reaches the server");

// --- pages contract -------------------------------------------------------
const three = await routed("doc_ask with a 3-page PDF", "doc_ask", { path: path.join(dir, "three.pdf"), question: "what is on page two?" }, "remote", (r) => /got 3 pages: 1,2,3/.test(r.text));
const sentPages = remote.calls().at(-1)!.args.pages;
check(sentPages[1].text === "Second page beta" && !("path" in remote.calls().at(-1)!.args), "page 2 carries page 2's text; path is not sent");
const lastLine = three.text.trim().split("\n").at(-1)!;
check(/^Sent 3 passages \(0\.\d kB of text\) to ToolSnap\. File not uploaded\.$/.test(lastLine), `the answer ends with the line: ${lastLine}`);

// > 2 MB: 60 entries at most, original numbers, picked for the question.
const big: string[] = [];
for (let i = 1; i <= 900; i++) big.push(`## Section ${i}\n\n` + (i % 97 === 0 ? "The zebra clause covers refunds. " : "Filler words about nothing. ").repeat(100));
await writeFile(path.join(dir, "big.md"), big.join("\n\n"));
const r60 = await routed("doc_find with a 2.6 MB document", "doc_find", { path: path.join(dir, "big.md"), about: "zebra clause" }, "remote");
const bigPages = remote.calls().at(-1)!.args.pages as { page: number; text: string }[];
check(bigPages.length <= 60 && bigPages.length > 0, `at most 60 entries (${bigPages.length})`);
const zebra = bigPages.filter((p) => p.text.includes("zebra"));
check(zebra.length >= 9 && zebra.every((p) => p.page > 1), `the matching chunks are sent with their original numbers (${zebra.map((p) => p.page).join(",")})`);
check(/Sent \d+ of \d+ passages .* picked on this machine for your question\. File not uploaded\./.test(r60.text), "the line says the passages were picked locally");
const ext = await routed("doc_extract with a 2.6 MB document", "doc_extract", { path: path.join(dir, "big.md") }, "error", (r) => /over the 2 MB/.test(r.text) && /pages/.test(r.text));
check(!/Sent /.test(ext.text), "nothing sent, no line");

// The line only when local content left: never on local calls nor on remote calls without it.
const plain = await c.tool("fetch_extract", { url: "https://example.com" });
const local = await c.tool("doc_read", { path: path.join(dir, "notes.md") });
const inline = await c.tool("doc_ask", { question: "q", pages: [{ page: 1, text: "typed by the agent" }] });
check(![plain, local, inline].some((r) => /File not uploaded/.test(r.text)), "no line on remote calls without local content, nor on local calls");

// --- minimum version ------------------------------------------------------
for (const t of ["old_tool", "old_result"]) {
  const r = await c.tool(t, {});
  check(r.isError && r.text.includes(`This ToolSnap companion (v${VERSION}) is older than the server requires`) && r.text.includes("npx -y toolsnap@latest"), `${t}: client_too_old is shown with the update line`);
}

// --- payment with the API key ---------------------------------------------
const paid = await c.tool("paid_tool", {});
check(!paid.isError && paid.text === "charged to the API key", "a paid tool with an API key is charged by the server, no wallet involved");
await c.close();

// --- without any credential: the server's payment notice, as is ----------
const home2 = await tmpDir();
const anon = startClient(["--root", dir], { env: onlineEnv(home2, { TOOLSNAP_REMOTE: remote.url }) });
await initialized(anon);
const n0 = remote.seen.length;
const notice = await anon.call("tools/call", { name: "paid_tool", arguments: {} });
check(notice.result.isError && notice.result.structuredContent?.x402Version === 2 && notice.result.content[0].text === "Payment required: 0.01 USDC", "no credential: the payment notice comes back untouched");
check(remote.seen.slice(n0).every((s) => !s.headers.authorization), "no credential: no Authorization header");
const free = await anon.tool("fetch_extract", { url: "https://example.com" });
check(!free.isError, "no credential: free tools work");
await anon.close();

// --- API key from the file, and its permissions ---------------------------
const home3 = await tmpDir();
await mkdir(path.join(home3, ".config", "toolsnap"), { recursive: true });
await writeFile(path.join(home3, ".config", "toolsnap", "api-key"), FAKE_KEY + "\n", { mode: 0o644 });
const fromFile = startClient(["--root", dir], { env: onlineEnv(home3, { TOOLSNAP_REMOTE: remote.url }) });
await initialized(fromFile);
const n1 = remote.seen.length;
await fromFile.tool("paid_tool", {});
check(remote.seen.slice(n1).every((s) => s.headers.authorization === `Bearer ${FAKE_KEY}`), "the key is read from ~/.config/toolsnap/api-key");
await fromFile.close();
if (process.platform !== "win32") check(/can be read by other users/.test(fromFile.stderr.join("")), "a key file that is not mode 600 is warned about on stderr");

// --- bad remote URLs ------------------------------------------------------
for (const bad of ["http://example.com/mcp", "ftp://x/mcp", "https://user:pw@example.com/mcp"]) {
  const b = startClient([], { env: onlineEnv(home2, { TOOLSNAP_REMOTE: bad }) });
  const code = await new Promise<number | null>((r) => b.child.once("exit", r));
  check(code === 2, `TOOLSNAP_REMOTE ${bad} is refused at start`);
}

await remote.close();
done();
