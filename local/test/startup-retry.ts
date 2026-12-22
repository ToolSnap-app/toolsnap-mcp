// A server that cannot be reached when the client asks for tools/list (seen
// in Cursor on 2026-12-22: "fetch failed" 0.6 s after the start, and only
// the local tools for the whole session). The list is tried once more at once, then in the
// background, and the client is told when it is complete; the local tools
// never wait; the message says why the connection failed, without the key.
import { writeFile } from "node:fs/promises";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { check, done, initialized, onlineEnv, startClient, tmpDir, type Client } from "./_support.js";
import { basics, rpcResult, startFake, type FakeAnswer } from "./_remote.js";
import { fetchFailure, Remote } from "../remote.js";
import { createServer, localTools } from "../server.js";

const dir = await tmpDir();
await writeFile(path.join(dir, "doc.md"), "# Notes\n\nThe refund window is 30 days.\n");
const FAKE_KEY = "sk_test_" + "Q".repeat(43);
const REMOTE_TOOLS = [{ name: "fetch_metadata", description: "meta", inputSchema: { type: "object", properties: {} } }];
const LOCAL = localTools().length;
const WHOLE = LOCAL + REMOTE_TOOLS.length;
const CHANGED = "notifications/tools/list_changed";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 10_000): Promise<boolean> {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await wait(20)) if (cond()) return true;
  return cond();
}
/** A server that drops every connection while `down()`. */
const flaky = (down: (body: any) => boolean) => startFake((b): FakeAnswer => (down(b) ? "drop" : (basics(b, REMOTE_TOOLS) ?? rpcResult(b.id, { content: [{ type: "text", text: `remote:${b.params.name}` }] }))));
const start = async (url: string): Promise<Client> => startClient(["--root", dir], { env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: url, TOOLSNAP_API_KEY: FAKE_KEY }) });
const changes = (lines: string[]) => lines.filter((l) => JSON.parse(l).method === CHANGED).length;
const names = (r: any) => r.result.tools.map((t: { name: string }) => t.name) as string[];

/** The server in process, with short waits. */
function inProcess(url: string, retryFirstMs = 50) {
  const out: string[] = [];
  const server = createServer({ send: (l) => out.push(l), offline: false, remote: new Remote({ url, version: "test", fetch, startupTimeoutMs: 500 }), roots: [dir], retryFirstMs });
  let n = 0;
  return {
    out,
    async call(method: string, params: unknown = {}): Promise<any> {
      const id = ++n;
      await server.receive(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return out.map((l) => JSON.parse(l)).find((m) => m.id === id);
    },
  };
}

// --- 1. One connection lost at the start: the first list is already whole ----
{
  console.log("\n[1] one failure at the start");
  let drops = 1;
  const fake = await flaky(() => drops-- > 0);
  const c = await start(fake.url);
  const init = await c.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  check(init.result.capabilities.tools?.listChanged === true, "online, initialize declares tools.listChanged");
  c.notify("notifications/initialized");
  const t0 = Date.now();
  const list = await c.call("tools/list");
  const ms = Date.now() - t0;
  check(names(list).length === WHOLE && names(list).includes("fetch_metadata") && !list.result._meta, `the quick second try gets the server's tools into the first answer (${ms} ms)`);
  await wait(1500);
  check(changes(c.stdout) === 0, "the list was whole: no list_changed");
  await c.close();
  await fake.close();
}

// --- 2. The server comes back after a partial list ---------------------------
{
  console.log("\n[2] back after a partial list");
  let down = true;
  const fake = await flaky(() => down);
  const c = await start(fake.url);
  await initialized(c);
  const t0 = Date.now();
  const pending = c.call("tools/list");
  const local = await c.tool("doc_outline", { path: path.join(dir, "doc.md") });
  const tLocal = Date.now() - t0;
  const list = await pending;
  const tList = Date.now() - t0;
  check(!local.isError && tLocal < 3000, `a local tool does not wait for the retries (${tLocal} ms)`);
  check(names(list).length === LOCAL && tList < 5000, `the partial list comes back with only the local tools (${tList} ms)`);
  const note = String(list.result._meta?.["toolsnap/note"]);
  check(/Could not reach ToolSnap at http:\/\/127\.0\.0\.1:\d+: fetch failed \(.*(ECONNRESET|other side closed).*\)/.test(note), `the note gives the cause: ${note.slice(0, 130)}`);
  check(changes(c.stdout) === 0, "nothing announced while the server is down");
  down = false;
  check(await until(() => changes(c.stdout) === 1), "when the server answers, notifications/tools/list_changed is sent");
  const msg = c.stdout.map((l) => JSON.parse(l)).find((m) => m.method === CHANGED);
  check(msg.jsonrpc === "2.0" && msg.id === undefined, "it is a notification (no id)");
  const lists = () => fake.seen.filter((s) => s.body?.method === "tools/list").length;
  const n = lists();
  const again = await c.call("tools/list");
  check(names(again).length === WHOLE && names(again).includes("fetch_metadata") && !again.result._meta, "asked again, the list is whole");
  await wait(2500);
  check(lists() === n && changes(c.stdout) === 1, "then no more retries nor announcements");
  await c.close();
  check(!(c.stderr.join("") + c.stdout.join("")).includes(FAKE_KEY), "the API key is in no message");
  await fake.close();
}

// --- 3. Only tools/list fails; the handshake is kept or redone as needed -----
{
  console.log("\n[3] which half failed");
  let down = true;
  const a = await flaky((b) => down && b?.method === "tools/list");
  const s = inProcess(a.url);
  check(names(await s.call("tools/list")).length === LOCAL, "tools/list cut twice: partial list");
  down = false;
  check(await until(() => changes(s.out) === 1), "tools/list alone is retried and announced");
  check(a.seen.filter((x) => x.body?.method === "initialize").length === 1, "the handshake that worked is not repeated");
  await a.close();

  let cut = 1;
  const b = await flaky((m) => m?.method === "notifications/initialized" && cut-- > 0);
  const s2 = inProcess(b.url);
  check(names(await s2.call("tools/list")).length === WHOLE, "a handshake cut half way is done again");
  const inits = b.seen.filter((x) => x.body?.method === "initialize");
  check(inits.length === 2 && inits.every((x) => !x.headers["mcp-session-id"]), "from scratch: the session id of the broken half is not sent");
  await b.close();
}

// --- 4. The client asks again before the background retry --------------------
{
  console.log("\n[4] the client asks first");
  let down = true;
  const fake = await flaky(() => down);
  const s = inProcess(fake.url, 600);
  check(names(await s.call("tools/list")).length === LOCAL, "partial list");
  down = false;
  check(names(await s.call("tools/list")).length === WHOLE, "the client asks again and gets it whole");
  await wait(900);
  check(changes(s.out) === 0, "no announcement for a list the client already has");
  await fake.close();
}

// --- 5. The waits grow, and there is one background loop ---------------------
{
  console.log("\n[5] growing waits");
  const fake = await flaky(() => true);
  const s = inProcess(fake.url, 100);
  await Promise.all([s.call("tools/list"), s.call("tools/list"), s.call("tools/list")]);
  const n = fake.seen.length;
  await wait(1650); // tries at about 100, 300, 700 and 1500 ms
  const tries = fake.seen.length - n;
  check(tries >= 2 && tries <= 4, `after three partial lists, one loop with doubling waits (${tries} tries in 1.65 s)`);
  await fake.close();
}

// --- 6. A silent server: the retry in flight does not hold the answer --------
{
  console.log("\n[6] refused, then silent");
  let first = true;
  const fake = await startFake(() => {
    if (!first) return "hang";
    first = false;
    return "drop";
  });
  const c = await start(fake.url);
  await initialized(c);
  const t0 = Date.now();
  const list = await c.call("tools/list");
  const ms = Date.now() - t0;
  check(names(list).length === LOCAL && ms < 4500, `the quick second try has its own limit, under the 5 s of a silent server (${ms} ms)`);
  const t1 = Date.now();
  await c.close();
  check(Date.now() - t1 < 2000, "the retries do not keep the process alive once the client leaves");
  await fake.close();
}

// --- 7. The text of a failed fetch -------------------------------------------
{
  console.log("\n[7] fetchFailure");
  const failed = (cause: unknown) => Object.assign(new TypeError("fetch failed"), { cause });
  const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
  check(fetchFailure(failed(coded("getaddrinfo ENOTFOUND mcp.toolsnap.app", "ENOTFOUND"))) === "fetch failed (getaddrinfo ENOTFOUND mcp.toolsnap.app)", "DNS");
  check(fetchFailure(failed(coded("other side closed", "UND_ERR_SOCKET"))) === "fetch failed (UND_ERR_SOCKET: other side closed)", "a code missing from the message is added");
  const many = Object.assign(new AggregateError([coded("connect ETIMEDOUT 192.0.2.1:443", "ETIMEDOUT"), coded("connect EHOSTUNREACH 2001:db8::1:443 - Local (192.168.1.20:51719)", "EHOSTUNREACH")], ""), { code: "ETIMEDOUT" });
  check(fetchFailure(failed(many)) === "fetch failed (connect ETIMEDOUT 192.0.2.1:443; connect EHOSTUNREACH 2001:db8::1:443)", "several addresses: one reason for each, without this machine's address");
  check(fetchFailure(failed(undefined)) === "fetch failed" && fetchFailure("odd") === "odd" && fetchFailure(null) === "null", "no cause, or not an Error");
  const loop: { message: string; cause?: unknown } = { message: "again" };
  loop.cause = loop;
  check(fetchFailure(failed(loop)) === "fetch failed (again)", "a circular cause ends");
  const leaky = failed(new Error(`"Bearer ${FAKE_KEY}\n" is an invalid header value`));
  check(!fetchFailure(leaky, FAKE_KEY).includes("QQQ") && !fetchFailure(leaky).includes("QQQ") && !fetchFailure(leaky, FAKE_KEY).includes("\n"), `a key inside the cause is taken out: ${fetchFailure(leaky, FAKE_KEY)}`);

  // A real one: nobody listens on the port any more.
  const gone = net.createServer();
  await new Promise<void>((r) => gone.listen(0, "127.0.0.1", r));
  const { port } = gone.address() as AddressInfo;
  await new Promise((r) => gone.close(r));
  const e = await new Remote({ url: `http://127.0.0.1:${port}/mcp`, version: "test", apiKey: FAKE_KEY, fetch }).listTools().catch((x: Error) => x.message);
  check(e === `Could not reach ToolSnap at http://127.0.0.1:${port}: fetch failed (connect ECONNREFUSED 127.0.0.1:${port})`, `refused: ${e}`);
}
done();
