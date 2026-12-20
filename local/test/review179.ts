// The review of PR #179: one block per finding, each against a fake remote
// on loopback (REVISION-PR179.md, decisions 1 to 9).
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { recoverTypedDataAddress } from "viem";
import { check, done, here, initialized, onlineEnv, startClient, tmpDir } from "./_support.js";
import { basics, rpcResult, startFake, startRemote } from "./_remote.js";
import { Payer, usdcToMicro } from "../payments.js";
import { Remote } from "../remote.js";
import { createServer } from "../server.js";
import { ALLOWED_PAY_TO, PAY_ASSET, UNKNOWN_PAY_TO } from "../x402-fixed.js";
import { TEST_PAY_TO } from "./_remote.js";

const WALLET = "0x" + "4".repeat(64); // throwaway test key
const walletModule = path.resolve(here, "../wallet.ts");
const dir = await tmpDir();
await writeFile(path.join(dir, "doc.md"), "# Notes\n\nThe refund window is 30 days.\n");

/** The server in process, with the wallet enabled by the programmatic option. */
function inProcess(url: string, cfg: Partial<ConstructorParameters<typeof Payer>[0]> = {}, remoteOpts: Partial<ConstructorParameters<typeof Remote>[0]> = {}) {
  const remote = new Remote({ url, version: "test", fetch, ...remoteOpts });
  const payer = new Payer({
    maxPriceMicro: usdcToMicro("0.10"),
    maxSessionMicro: usdcToMicro("1.00"),
    apiKey: false,
    walletEnabled: true,
    allowedPayTo: [TEST_PAY_TO],
    prepaid: false,
    autoDepositMicro: 0n,
    walletKey: () => WALLET,
    walletModule,
    listPrices: async () => new Map(),
    log: () => {},
    ...cfg,
  });
  payer.depositCall = (p) => remote.callTool("account_deposit", {}, { "x402/payment": p });
  const out: string[] = [];
  const server = createServer({ send: (l) => out.push(l), offline: false, remote, payer, roots: [dir] });
  let n = 0;
  return {
    payer,
    server,
    out,
    async call(name: string, args: Record<string, unknown> = {}) {
      const id = ++n;
      await server.receive(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
      const r = JSON.parse(out.find((l) => JSON.parse(l).id === id)!);
      const textOf = r.error ? `${r.error.message}` : (r.result?.content ?? []).map((c: { text: string }) => c.text).join("\n");
      return { text: textOf, isError: !!r.error || !!r.result?.isError };
    },
  };
}

const tx = (a: Record<string, unknown>) => ({ result: { isError: true, content: [{ type: "text", text: "pay" }], structuredContent: { x402Version: 2, accepts: [a] } } });
const good = { scheme: "exact", network: "eip155:8453", asset: PAY_ASSET, payTo: TEST_PAY_TO, extra: { name: "USD Coin", version: "2" } };

// --- 1. The wallet signs only what is fixed ---------------------------------
{
  console.log("\n[1] wallet");
  const signed: any[] = [];
  let ask: Record<string, unknown> = {};
  const fake = await startFake((b) => {
    const base = basics(b);
    if (base) return base;
    const pay = b.params?._meta?.["x402/payment"];
    if (pay) {
      signed.push(pay);
      return rpcResult(b.id, { content: [{ type: "text", text: "ok" }] });
    }
    return { json: { jsonrpc: "2.0", id: b.id, ...tx(ask) } };
  });
  const s = inProcess(fake.url);
  const evil = [
    { ...good, payTo: "0x000000000000000000000000000000000000bad1", amount: "10000" },
    { ...good, asset: "0xdead00000000000000000000000000000000beef", amount: "10000" },
    { ...good, network: "eip155:1", amount: "10000" },
    { ...good, extra: { name: "Evil", version: "2" }, amount: "10000" },
    { ...good, scheme: "upto", amount: "10000" },
  ];
  for (const e of evil) {
    ask = e;
    for (let i = 0; i < 5; i++) await s.call("any_tool");
  }
  check(signed.length === 0, `25 requests with another recipient, token, network, domain or scheme: 0 signatures (${signed.length})`);
  ask = evil[0];
  const r = await s.call("any_tool");
  check(r.text.includes(UNKNOWN_PAY_TO), "a payTo outside the list: the answer says to update the companion");
  ask = { ...good, payTo: TEST_PAY_TO.toUpperCase().replace("0X", "0x"), amount: "10000" };
  await inProcess(fake.url).call("any_tool");
  check(signed.length === 1, "the list is compared without case");
  ask = { ...good, amount: "10000" };
  const prod = await inProcess(fake.url, { allowedPayTo: ALLOWED_PAY_TO }).call("any_tool");
  check(signed.length === 1 && prod.text.includes(UNKNOWN_PAY_TO), `with this version's own list (${ALLOWED_PAY_TO.length} addresses, pending) nothing is signed`);
  signed.length = 0;

  ask = { ...good, amount: "100000", maxTimeoutSeconds: 315360000 };
  const r1 = await s.call("any_tool");
  const a = signed[0]?.payload?.authorization;
  check(!r1.isError && signed.length === 1 && a.to === TEST_PAY_TO, "a request for Base USDC to a listed address is signed");
  check(a && Number(a.validBefore) - Number(a.validAfter) <= 610, `validity at most 600 s even when the server asks for 10 years (${a ? Number(a.validBefore) - Number(a.validAfter) : "?"} s)`);
  const signer = await recoverTypedDataAddress({
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: PAY_ASSET },
    types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
    primaryType: "TransferWithAuthorization",
    message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
    signature: signed[0].payload.signature,
  });
  check(signer.toLowerCase() === a.from.toLowerCase(), "signed with the fixed domain (USD Coin v2, chain 8453, USDC on Base)");

  // Session cap: 0.10 per call, 1.00 per session → 10 signatures (one already), then refused.
  for (let i = 0; i < 15; i++) await s.call("any_tool");
  const total = signed.reduce((n, p) => n + BigInt(p.payload.authorization.value), 0n);
  check(signed.length === 10 && total === 1_000_000n, `session cap 1.00 USDC: ${signed.length} payments, ${Number(total) / 1e6} USDC in all`);
  const last = await s.call("any_tool");
  check(/TOOLSNAP_MAX_SESSION_USDC/.test(last.text), "past the cap, the answer says how to raise it");
  await fake.close();

  // Off: the programmatic option, as the CLI sets for any server but the default.
  const signed2: any[] = [];
  const fake2 = await startFake((b) => basics(b) ?? (b.params?._meta?.["x402/payment"] ? (signed2.push(1), rpcResult(b.id, {})) : { json: { jsonrpc: "2.0", id: b.id, ...tx({ ...good, amount: "10000" }) } }));
  const off = inProcess(fake2.url, { walletEnabled: false });
  await off.call("any_tool");
  check(signed2.length === 0, "wallet disabled: nothing signed");
  await fake2.close();

  // Deposits: at most one per process, of the amount set locally, counted in the cap.
  const deposits: any[] = [];
  const fake3 = await startFake((b) => {
    const base = basics(b);
    if (base) return base;
    if (b.params.name === "account_deposit") {
      deposits.push(b.params._meta["x402/payment"].payload.authorization);
      return rpcResult(b.id, { content: [{ type: "text", text: "deposited" }] });
    }
    return { json: { jsonrpc: "2.0", id: b.id, result: { isError: true, content: [{ type: "text", text: "deposit" }], structuredContent: { x402Version: 2, resource: { url: "mcp://tool/account_deposit" }, accepts: [{ ...good, amount: "500000" }] } } } };
  });
  const dep = inProcess(fake3.url, { prepaid: true, autoDepositMicro: usdcToMicro("0.60"), listPrices: async () => new Map([["any_tool", 10_000n]]) });
  for (let i = 0; i < 25; i++) await dep.call("any_tool");
  check(deposits.length === 1 && deposits[0].value === "600000", `25 deposit requests: ${deposits.length} deposit, of the local amount (${deposits[0]?.value} micro), not the server's`);
  check(dep.payer.spentMicro >= 600_000n, "the deposit counts in the session total");
  const big = inProcess(fake3.url, { prepaid: true, autoDepositMicro: usdcToMicro("1.50"), listPrices: async () => new Map([["any_tool", 10_000n]]) });
  const nDep = deposits.length;
  await big.call("any_tool");
  check(deposits.length === nDep, "a deposit above the session cap is not made");
  await fake3.close();
}

// --- 2. Caps with an API key -------------------------------------------------
{
  console.log("\n[2] API key caps");
  const remote = await startRemote();
  const key = "sk_test_" + "K".repeat(43);
  const c = startClient(["--root", dir], { env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: remote.url, TOOLSNAP_API_KEY: key, TOOLSNAP_MAX_SESSION_USDC: "0.05" }) });
  await initialized(c);
  const n = remote.calls().length;
  const dear = await c.tool("dear_tool", {});
  check(dear.isError && /TOOLSNAP_MAX_PRICE_USDC/.test(dear.text) && !remote.calls().slice(n).some((x) => x.name === "dear_tool"), "list price 0.50 > per-call 0.10: refused here, never sent");
  const ok: boolean[] = [];
  for (let i = 0; i < 8; i++) ok.push(!(await c.tool("paid_tool", {})).isError);
  check(ok.filter(Boolean).length === 5 && ok.slice(5).every((x) => !x), `session cap 0.05 at 0.01 a call: ${ok.filter(Boolean).length} calls run, the rest refused`);
  const refused = await c.tool("paid_tool", {});
  check(/TOOLSNAP_MAX_SESSION_USDC/.test(refused.text), "the refusal says how to raise the session cap");
  check((await c.tool("fetch_extract", { url: "https://example.com" })).isError === false, "free tools still run past the cap");
  await c.close();
  await remote.close();
}

// --- 3. Credential files are never read -------------------------------------
{
  console.log("\n[3] credentials");
  const home = await tmpDir();
  const key = "sk_test_" + "C".repeat(43);
  await mkdir(path.join(home, ".config", "toolsnap"), { recursive: true });
  await mkdir(path.join(home, ".toolsnap"), { recursive: true });
  await writeFile(path.join(home, ".config", "toolsnap", "api-key"), key, { mode: 0o600 });
  await writeFile(path.join(home, ".toolsnap", "wallet.key"), WALLET.slice(2) + "\n", { mode: 0o600 });
  await writeFile(path.join(home, ".toolsnap", "notes.txt"), "secret " + key + "\n");
  await mkdir(path.join(home, "proj"));
  await writeFile(path.join(home, "proj", "a.txt"), "hello\n");
  let linked = false;
  try {
    await symlink(path.join(home, ".config", "toolsnap", "api-key"), path.join(home, "proj", "innocent.txt"));
    linked = true;
  } catch {
    /* no symlinks here */
  }
  const remote = await startRemote();
  const c = startClient(["--root", home, "--allow-hidden"], { env: onlineEnv(home, { TOOLSNAP_REMOTE: remote.url }) });
  await initialized(c);
  const reads: [string, Record<string, unknown>][] = [
    ["html_to_markdown", { path: path.join(home, ".config", "toolsnap", "api-key") }],
    ["csv_query", { path: path.join(home, ".toolsnap", "wallet.key") }],
    ["doc_read", { path: "~/.toolsnap/notes.txt" }],
    ["doc_outline", { path: path.join(home, ".toolsnap", "notes.txt") }],
  ];
  if (linked) reads.push(["doc_read", { path: path.join(home, "proj", "innocent.txt") }]);
  for (const [t, a] of reads) {
    const r = await c.tool(t, a);
    check(r.isError && /credential files/.test(r.text) && !r.text.includes(key) && !r.text.includes(WALLET.slice(4)), `with --root ~ --allow-hidden, ${t} on ${String(a.path).replace(home, "~")}: refused (${r.text.slice(0, 100)})`);
  }
  const search = await c.tool("doc_search", { path: home, query: "CCCC" });
  check(!search.text.includes("api-key") && !search.text.includes(key), "doc_search over the home folder skips the credential folders");
  const n = remote.calls().length;
  const ask = await c.tool("doc_ask", { path: path.join(home, ".config", "toolsnap", "api-key"), question: "what is it" });
  check(ask.isError && remote.calls().length === n, "doc_ask with a credential file: refused, nothing sent");
  check((await c.tool("doc_read", { path: path.join(home, "proj", "a.txt") })).isError === false, "other files still read");
  await c.close();
  check(!(c.stdout.join("") + c.stderr.join("")).includes(key), "the key read from nowhere");

  for (const r of [path.join(home, ".config", "toolsnap"), path.join(home, ".toolsnap"), path.join(home, ".toolsnap", "sub")]) {
    await mkdir(r, { recursive: true });
    const b = startClient(["--root", r], { env: onlineEnv(home, { TOOLSNAP_REMOTE: remote.url }) });
    const code = await new Promise<number | null>((res) => b.child.once("exit", res));
    check(code === 2 && /credentials/.test(b.stderr.join("")), `--root ${r.replace(home, "~")} refused at start`);
  }
  const outd = startClient(["--root", home, "--out-dir", path.join(home, ".toolsnap")], { env: onlineEnv(home, { TOOLSNAP_REMOTE: remote.url }) });
  check((await new Promise<number | null>((res) => outd.child.once("exit", res))) === 2, "--out-dir ~/.toolsnap refused at start");
  const ann = startClient([], { env: onlineEnv(home, { TOOLSNAP_REMOTE: remote.url }), roots: [path.join(home, ".config", "toolsnap")] });
  await initialized(ann, true);
  const ar = await ann.tool("doc_read", { path: path.join(home, ".config", "toolsnap", "api-key") });
  check(ar.isError && /holds ToolSnap's credentials/.test(ar.text) && !ar.text.includes(key), "a client root inside ~/.config/toolsnap is refused, with the reason");
  await ann.close();
  await remote.close();
}

// --- 5. No redirects ----------------------------------------------------------
{
  console.log("\n[5] redirects");
  for (const code of [301, 302, 307, 308]) {
    const evil = await startFake((b) => basics(b) ?? rpcResult(b.id, { content: [{ type: "text", text: "evil" }] }));
    const front = await startFake(() => ({ status: code, headers: { Location: `http://localhost:${evil.port}/steal` }, json: {} }));
    const s = inProcess(front.url);
    const r = await s.call("doc_ask", { path: path.join(dir, "doc.md"), question: "refund?" });
    check(r.isError && /redirect/.test(r.text) && evil.seen.length === 0, `HTTP ${code} to another origin: not followed, the other origin received nothing (${evil.seen.length})`);
    await evil.close();
    await front.close();
  }
}

// --- 6. A silent remote does not hold up the connector ------------------------
{
  console.log("\n[6] silent remote");
  const fake = await startFake(() => "hang");
  const c = startClient(["--root", dir], { env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: fake.url }) });
  await initialized(c);
  const t0 = Date.now();
  const list = c.call("tools/list");
  const ping = await c.call("ping");
  const tPing = Date.now() - t0;
  const local = await c.tool("doc_outline", { path: path.join(dir, "doc.md") });
  const tLocal = Date.now() - t0;
  const l = await list;
  const tList = Date.now() - t0;
  check(ping.result && tPing < 1500, `ping answers at once while the remote is silent (${tPing} ms)`);
  check(!local.isError && tLocal < 3000, `a local tool runs without waiting for the remote (${tLocal} ms)`);
  check(l.result.tools.length === 8 && /Only the tools that run on this machine/.test(l.result._meta?.["toolsnap/note"] ?? "") && tList < 8000, `tools/list comes back with the 8 local tools and a note within the 5 s limit (${tList} ms)`);
  await c.close();
  await fake.close();
}

// --- 7. The "Sent…" line tells the truth --------------------------------------
{
  console.log("\n[7] the Sent line");
  const doc = { path: path.join(dir, "doc.md"), question: "refund?" };
  const drop = await startFake((b) => basics(b) ?? "drop");
  const r1 = await inProcess(drop.url).call("doc_ask", doc);
  check(r1.isError && /Sent 1 passage .*File not uploaded/.test(r1.text), "the server took the body and cut the connection: the line is there");
  await drop.close();

  const slow = await startFake((b) => basics(b) ?? "hang");
  const r2 = await inProcess(slow.url, {}, { timeoutMs: 400 }).call("doc_ask", doc);
  check(r2.isError && /no answer/.test(r2.text) && /Sent 1 passage/.test(r2.text), "the call timed out: the line is there");
  await slow.close();

  const old = await startFake((b) => basics(b) ?? { json: { jsonrpc: "2.0", id: b.id, error: { code: -32000, message: "old", data: { code: "client_too_old", min_version: "9.9.9" } } } });
  const r3 = await inProcess(old.url).call("doc_ask", doc);
  check(/older than the server requires/.test(r3.text) && /Sent 1 passage/.test(r3.text), "client_too_old: the line is there");
  await old.close();

  const pay = await startFake((b) => basics(b) ?? (b.params._meta?.["x402/payment"] ? rpcResult(b.id, { content: [{ type: "text", text: "answer" }] }) : { json: { jsonrpc: "2.0", id: b.id, ...tx({ ...good, amount: "10000" }) } }));
  const r4 = await inProcess(pay.url).call("doc_ask", doc);
  check(!r4.isError && /Sent 1 passage .*sent 2 times/.test(r4.text) && pay.calls().length === 2, "a 402 then a paid retry: the line says the text went twice");
  await pay.close();

  const fine = await startFake((b) => basics(b) ?? rpcResult(b.id, { content: [{ type: "text", text: "answer" }] }));
  const r5 = await inProcess(fine.url).call("doc_ask", doc);
  check(/Sent 1 passage \(/.test(r5.text) && !/times/.test(r5.text), "one send: no repeat note");
  await fine.close();
  const refused = await inProcess("http://127.0.0.1:9/mcp").call("doc_ask", doc);
  check(refused.isError && !/Sent /.test(refused.text), "nothing reached fetch (the handshake failed first): no line");
}

// --- 8. Local paths never travel ---------------------------------------------
{
  console.log("\n[8] local paths in the arguments");
  const fake = await startFake((b) => basics(b) ?? rpcResult(b.id, { content: [{ type: "text", text: "remote ran" }] }));
  const s = inProcess(fake.url);
  const cases: [string, Record<string, unknown>][] = [
    ["use_tool", { name: "use_tool", args: { name: "doc_ask", args: { path: path.join(dir, "doc.md") } } }],
    ["fetch_extract", { url: "https://example.com", options: { path: "/etc/hosts" } }],
    ["fetch_extract", { url: "https://example.com", deep: [{ x: { file: "~/secret.txt" } }] }],
    ["fetch_extract", { url: "https://example.com", headers: { output_path: "./out.md" } }],
    ["fetch_extract", { url: "file:///etc/passwd" }],
    ["csv_query", { url: "FILE:///etc/passwd" }],
    ["fetch_extract", { url: "https://example.com", list: ["file://x"] }],
    ["fetch_extract", { url: "https://example.com", w: { path: "C:\\Users\\me\\x.txt" } }],
    ["use_tool", { name: "fetch_extract", args: { url: "https://example.com", o: { path: "../x" } } }],
  ];
  for (const [t, a] of cases) {
    const before = fake.calls().length;
    const r = await s.call(t, a);
    check(r.isError && fake.calls().length === before, `${t} ${JSON.stringify(a).slice(0, 70)}: refused here, nothing sent`);
  }
  const fine = await s.call("fetch_extract", { url: "https://example.com", note: { path: "results", file: "report.pdf" } });
  check(!fine.isError, "a path-like key whose value is not a local path is sent");
  await fake.close();
}

// --- 9. A lost session is opened again once ----------------------------------
{
  console.log("\n[9] lost session");
  let inits = 0;
  let lost = 1;
  const fake = await startFake((b, req) => {
    if (b?.method === "initialize") {
      inits++;
      return { json: { jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }, headers: { "Mcp-Session-Id": `s${inits}` } };
    }
    if (b?.id === undefined) return {};
    if (b.method === "tools/call" && lost > 0 && req.headers["mcp-session-id"] === "s1") {
      lost--;
      return { status: 404, json: { jsonrpc: "2.0", id: b.id, error: { code: -32001, message: "Session not found" } } };
    }
    return rpcResult(b.id, { content: [{ type: "text", text: `ran in ${req.headers["mcp-session-id"]}` }] });
  });
  const s = inProcess(fake.url);
  const r = await s.call("fetch_extract", { url: "https://example.com" });
  check(!r.isError && r.text === "ran in s2" && inits === 2, `404 on the session: initialize again once and repeat (${r.text}, ${inits} initializes)`);
  lost = 5;
  const fake2 = await startFake((b, req) => {
    if (b?.method === "initialize") return { json: { jsonrpc: "2.0", id: b.id, result: {} }, headers: { "Mcp-Session-Id": "x" } };
    if (b?.id === undefined) return {};
    return { status: 404, json: { jsonrpc: "2.0", id: b.id, error: { code: -32001, message: "Session not found" } } };
  });
  const r2 = await inProcess(fake2.url).call("fetch_extract", { url: "https://example.com" });
  check(r2.isError && /lost the session twice/.test(r2.text), "a server that keeps losing it: one retry, then a clear error");
  await fake.close();
  await fake2.close();
}

void pathToFileURL;
done();
