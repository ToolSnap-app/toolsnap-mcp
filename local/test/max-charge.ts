// The maximum charge the companion sends with an API key (point 6 of phase 6),
// against a fake server that enforces it like the real one, one that does not
// know it, and one that stops enforcing it half way.
import { check, done, tmpDir } from "./_support.js";
import { basics, rpcResult, startFake, type FakeAnswer } from "./_remote.js";
import { MAX_CHARGE_CAPABILITY, MAX_CHARGE_META_KEY, readMaxCharge } from "../../src/x402/max-charge.js";
import { DYNAMIC_PRICE_TOOLS, parsePriceList, Payer, usdcToMicro } from "../payments.js";
import { NotDelivered, Remote } from "../remote.js";
import { createServer } from "../server.js";

const dir = await tmpDir();
const KEY = "sk_test_" + "Z".repeat(43);

interface ServerState {
  /** Announces the capability in `initialize`. */
  announce: boolean;
  /** Enforces and echoes the maximum. */
  enforce: boolean;
  /** What each tool costs, micro-USDC. */
  cost: Record<string, bigint>;
  /** What `pricing` says, USDC. */
  list: Record<string, number>;
  answer?: (body: any) => FakeAnswer | null;
}
async function server(over: Partial<ServerState> = {}) {
  const st: ServerState = {
    announce: true,
    enforce: true,
    cost: { video_generate: 60_000n, image_generate: 15_000n, paid_tool: 10_000n, doc_ask: 15_000n },
    list: { video_generate: 0.06, image_generate: 0.015, paid_tool: 0.01, doc_ask: 0.015 },
    ...over,
  };
  let charged = 0n;
  let inits = 0;
  const maxes: unknown[] = [];
  const fake = await startFake(async (b) => {
    if (b?.method === "initialize") {
      inits++;
      const experimental = st.announce ? { [MAX_CHARGE_META_KEY]: MAX_CHARGE_CAPABILITY } : undefined;
      return { json: { jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {}, ...(experimental ? { experimental } : {}) }, serverInfo: { name: "fake", version: "1" } } }, headers: { "Mcp-Session-Id": `s${inits}` } };
    }
    const base = basics(b);
    if (base) return base;
    const name = b.params.name === "use_tool" ? b.params.arguments.name : b.params.name;
    if (name === "pricing") return rpcResult(b.id, { content: [{ type: "text", text: JSON.stringify({ tools: Object.entries(st.list).map(([n, p]) => ({ name: n, tier: "paid", prepaid_price_usdc: p })) }) }] });
    maxes.push(b.params._meta?.[MAX_CHARGE_META_KEY]);
    const own = st.answer?.(b);
    if (own) return own;
    await new Promise((r) => setTimeout(r, 20));
    const cost = st.cost[name];
    if (cost === undefined) return rpcResult(b.id, { content: [{ type: "text", text: "free" }] });
    const m = readMaxCharge(b);
    if (st.enforce && m.kind === "invalid") return rpcResult(b.id, { isError: true, content: [{ type: "text", text: m.message }], _meta: { "x402/payment-response": { success: false, error: "invalid_max_charge" } } });
    if (st.enforce && m.kind === "ok" && cost > m.micro) {
      return rpcResult(b.id, { isError: true, content: [{ type: "text", text: `Not run: ${name} costs ${cost}` }], _meta: { "x402/payment-response": { success: false, api_key: true, error: "max_charge_exceeded", price_micro_usdc: String(cost), max_charge_micro_usdc: String(m.micro) } } });
    }
    charged += cost;
    return rpcResult(b.id, { content: [{ type: "text", text: "ran" }], _meta: { "x402/payment-response": { success: true, api_key: true, charged_usdc: (Number(cost) / 1e6).toFixed(6), ...(st.enforce && m.kind === "ok" ? { max_charge_micro_usdc: String(m.micro) } : {}) } } });
  });
  return { fake, st, maxes, charged: () => charged };
}

function companion(url: string, opts: { price?: string; session?: string; timeoutMs?: number } = {}) {
  const remote = new Remote({ url, version: "test", apiKey: KEY, fetch, timeoutMs: opts.timeoutMs });
  const logs: string[] = [];
  const payer = new Payer({
    maxPriceMicro: usdcToMicro(opts.price ?? "0.10"),
    maxSessionMicro: usdcToMicro(opts.session ?? "1.00"),
    apiKey: true,
    walletEnabled: false,
    allowedPayTo: [],
    prepaid: false,
    autoDepositMicro: 0n,
    walletKey: () => null,
    walletModule: "",
    listPrices: async () => parsePriceList(await remote.callTool("pricing", {})),
    enforcesMaxCharge: () => remote.enforcesMaxCharge(),
    log: (m) => void logs.push(m),
  });
  const out: string[] = [];
  const s = createServer({ send: (l) => out.push(l), offline: false, remote, payer, roots: [dir] });
  let n = 0;
  return {
    payer,
    logs,
    async call(name: string, args: Record<string, unknown> = {}, _meta?: Record<string, unknown>) {
      const id = ++n;
      await s.receive(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, ...(_meta ? { _meta } : {}) } }));
      const r = JSON.parse(out.find((l) => JSON.parse(l).id === id)!);
      return { isError: !!r.error || !!r.result?.isError, text: r.error ? String(r.error.message) : (r.result?.content ?? []).map((c: { text: string }) => c.text).join("\n") };
    },
  };
}

console.log("\n[1] a server that enforces it");
{
  const srv = await server();
  const c = companion(srv.fake.url);
  for (const t of ["video_generate", "image_generate"]) {
    const r = await c.call(t, { prompt: "x" });
    check(!r.isError && srv.maxes.at(-1) === "100000", `${t} runs, with the per-call limit as its maximum (${srv.maxes.at(-1)})`);
  }
  check(c.payer.spentMicro === 75_000n && srv.charged() === 75_000n, `the session counts what was charged, not the maximum (${c.payer.spentMicro})`);
  await c.call("use_tool", { name: "video_generate", args: { prompt: "x" } });
  check(srv.maxes.at(-1) === "100000" && srv.fake.calls().at(-1)!.name === "use_tool", "through use_tool: the maximum goes in the outer call");
  await c.call("paid_tool");
  check(srv.maxes.at(-1) === "10000", "a tool with a fixed price: its maximum is the list price it reserved");
  await c.call("fetch_metadata", { url: "https://example.com" });
  check(srv.maxes.at(-1) === "100000", "a tool the list calls free: the per-call limit, in case it is not");
  await srv.fake.close();
}

console.log("\n[2] the price of these arguments is over the maximum");
{
  const srv = await server({ cost: { video_generate: 1_050_000n } });
  const c = companion(srv.fake.url);
  const r = await c.call("video_generate", { prompt: "x", model: "kling-pro", duration: "10" });
  check(r.isError && /TOOLSNAP_MAX_PRICE_USDC=0\.1\b/.test(r.text) && srv.charged() === 0n && c.payer.spentMicro === 0n, `refused by the server, nothing charged nor counted, and it says what to raise (${r.text.replace(/\n/g, " ").slice(0, 150)})`);
  const rich = companion(srv.fake.url, { price: "1.05", session: "2" });
  check(!(await rich.call("video_generate", { prompt: "x" })).isError && srv.charged() === 1_050_000n && rich.payer.spentMicro === 1_050_000n, "limit raised to exactly the price: it runs");
  const over = await rich.call("video_generate", { prompt: "x" });
  check(over.isError && /priced by its arguments/.test(over.text) && /TOOLSNAP_MAX_SESSION_USDC/.test(over.text) && srv.charged() === 1_050_000n, "the session limit still holds, before anything is sent");
  await srv.fake.close();
}

console.log("\n[3] in parallel");
{
  const srv = await server({ cost: { video_generate: 100_000n } });
  const c = companion(srv.fake.url);
  const rs = await Promise.all(Array.from({ length: 30 }, () => c.call("video_generate", { prompt: "x" })));
  check(srv.charged() === 1_000_000n && rs.filter((r) => !r.isError).length === 10, `30 at once at 0.10, session 1.00: 10 run, ${srv.charged()} charged`);
  await srv.fake.close();
}

console.log("\n[4] a server that does not announce it");
{
  const srv = await server({ announce: false, enforce: false });
  const c = companion(srv.fake.url);
  for (const t of DYNAMIC_PRICE_TOOLS) {
    const r = await c.call(t, { prompt: "x" });
    check(r.isError && /priced by its arguments/.test(r.text) && /Nothing was sent/.test(r.text), `${t}: refused here`);
  }
  check(srv.charged() === 0n && srv.maxes.length === 0, "nothing was sent");
  check(!(await c.call("paid_tool")).isError && srv.maxes.at(-1) === undefined && c.payer.spentMicro === 10_000n, "a tool with a fixed price: as before, without a maximum");
  await srv.fake.close();
  for (const bad of [{ version: 2, unit: "micro-USDC" }, { version: 1, unit: "USDC" }, {}, true, "1"]) {
    const odd = await startFake((b) => (b?.method === "initialize" ? { json: { jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: { experimental: { [MAX_CHARGE_META_KEY]: bad } }, serverInfo: { name: "f", version: "1" } } } } : basics(b)) ?? rpcResult(b.id, { content: [] }));
    check((await companion(odd.url).call("video_generate", { prompt: "x" })).isError && odd.calls().every((x) => x.name === "pricing"), `announced as ${JSON.stringify(bad)}: not trusted`);
    await odd.close();
  }
}

console.log("\n[5] a server that announces it and does not confirm it");
{
  const srv = await server({ enforce: false });
  const c = companion(srv.fake.url);
  await c.call("video_generate", { prompt: "x" });
  const again = await c.call("video_generate", { prompt: "x" });
  check(again.isError && /does not confirm/.test(again.text) && srv.charged() === 60_000n && c.payer.spentMicro === 60_000n, "one charge without the echo: counted, and no more dynamic calls");
  check(c.logs.some((l) => /without confirming/.test(l)), "it is logged");
  check(!(await c.call("paid_tool")).isError, "tools with a fixed price go on");
  await srv.fake.close();
}

console.log("\n[6] the session is lost and the new server does not enforce it");
{
  const srv = await server();
  let lost = false;
  srv.st.answer = (b) => {
    if (lost) return null;
    lost = true;
    srv.st.announce = srv.st.enforce = false;
    return { status: 404, json: { jsonrpc: "2.0", id: b.id, error: { code: -32001, message: "Session not found" } } };
  };
  const c = companion(srv.fake.url);
  const r = await c.call("video_generate", { prompt: "x" });
  check(r.isError && /no longer says that it enforces/.test(r.text) && srv.charged() === 0n && c.payer.spentMicro === 0n && srv.maxes.length === 1, "the call is not repeated to it, and its reservation comes back");
  check(/priced by its arguments/.test((await c.call("video_generate", { prompt: "x" })).text) && srv.maxes.length === 1, "from then on, refused here");
  await srv.fake.close();

  // The session was opened again by another call, between the check and the send.
  const old = await server({ announce: false, enforce: false });
  const err = await new Remote({ url: old.fake.url, version: "test", apiKey: KEY, fetch }).callTool("video_generate", {}, { [MAX_CHARGE_META_KEY]: "100000" }).then(() => null, (e: unknown) => e);
  check(err instanceof NotDelivered && old.maxes.length === 0, "a call with a maximum is never sent in a session whose server did not announce it");
  await old.fake.close();
  const forgets = await server({ answer: (b) => ({ status: 404, json: { jsonrpc: "2.0", id: b.id, error: { code: -32001, message: "Session not found" } } }) });
  const f = companion(forgets.fake.url);
  check(/lost the session twice/.test((await f.call("video_generate", { prompt: "x" })).text) && f.payer.spentMicro === 0n, "the session is lost twice: the call never ran, nothing counted");
  await forgets.fake.close();
}

console.log("\n[7] no answer: it may have been charged");
{
  for (const how of ["drop", "hang"] as const) {
    const srv = await server({ answer: () => how });
    const c = companion(srv.fake.url, { timeoutMs: 300 });
    const r = await c.call("video_generate", { prompt: "x" });
    check(r.isError && /may have run and charged/.test(r.text) && c.payer.spentMicro === 100_000n, `${how}: the maximum stays counted (${c.payer.spentMicro})`);
    const free = await c.call("fetch_metadata", { url: "https://example.com" });
    check(free.isError && !/charged/.test(free.text) && c.payer.spentMicro === 100_000n, `${how}: a free tool counts nothing`);
    await srv.fake.close();
  }
  const srv = await server();
  const c = companion(srv.fake.url);
  await c.call("paid_tool");
  await srv.fake.close();
  const gone = await c.call("video_generate", { prompt: "x" });
  check(gone.isError && /Could not reach/.test(gone.text) && !/may have run/.test(gone.text) && c.payer.spentMicro === 10_000n, `no connection: nothing counted (${gone.text.slice(0, 90)})`);
  const never = companion("http://127.0.0.1:9/mcp");
  check(/Could not reach/.test((await never.call("video_generate", { prompt: "x" })).text) && never.payer.spentMicro === 0n, "the handshake fails: the connection error is shown, not a refusal");
}

console.log("\n[8] the list price changed after it was read");
{
  const srv = await server();
  const c = companion(srv.fake.url);
  await c.call("paid_tool");
  srv.st.cost.paid_tool = 20_000n;
  const r = await c.call("paid_tool");
  check(r.isError && /has changed/.test(r.text) && srv.charged() === 10_000n && c.payer.spentMicro === 10_000n, "refused by the server at the old price, nothing charged");
  check(!(await c.call("paid_tool")).isError && srv.maxes.at(-1) === "20000" && c.payer.spentMicro === 30_000n, "called again: the new price is the maximum");
  srv.st.cost.paid_tool = 200_000n;
  await c.call("paid_tool");
  const dear = await c.call("paid_tool");
  check(dear.isError && /above the per-call limit/.test(dear.text) && srv.charged() === 30_000n, "a new price over the per-call limit: refused here");
  await srv.fake.close();
}

console.log("\n[9] a maximum sent by the companion's own client");
{
  const srv = await server();
  const c = companion(srv.fake.url);
  for (const [where, args, meta] of [
    ["in _meta", {}, { [MAX_CHARGE_META_KEY]: "1" }],
    ["malformed", {}, { [MAX_CHARGE_META_KEY]: 0.1 }],
    ["in arguments", { [MAX_CHARGE_META_KEY]: "1" }, undefined],
  ] as const) {
    const r = await c.call("paid_tool", args, meta);
    check(r.isError && /does not take a maximum charge/.test(r.text) && srv.charged() === 0n && srv.maxes.length === 0, `${where}: refused, not dropped`);
  }
  check(!(await c.call("paid_tool", {}, { progressToken: 1 })).isError, "other metadata: runs");
  await srv.fake.close();
}

console.log("\n[10] odd limits");
{
  const srv = await server();
  const huge = companion(srv.fake.url, { price: "99999999999", session: "999999999999" });
  check(!(await huge.call("video_generate", { prompt: "x" })).isError && srv.maxes.at(-1) === "999999999999999", "a limit above 15 digits is sent as the most the server accepts");
  const zero = companion(srv.fake.url, { price: "0" });
  check((await zero.call("video_generate", { prompt: "x" })).isError && srv.charged() === 60_000n && zero.payer.spentMicro === 0n, "TOOLSNAP_MAX_PRICE_USDC=0: nothing paid runs");
  await srv.fake.close();
}
done();
