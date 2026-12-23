/**
 * settlePayment() asks for nonce, block and fees in one JSON-RPC batch, so that
 * a settlement through our relayer fits in the 50 subrequests of Workers Free
 * even when RPCs fail. What must not change with it:
 *
 *  - The broadcast rules of src/x402/rpc.ts: another RPC gets the transaction
 *    only if the previous one did not judge it, always the same signed bytes.
 *  - Two settlements never share a request.
 *  - eth_fillTransaction, which only some RPCs serve.
 *  - No error a client reads carries the RPC URL or the payer's signature.
 *
 * Only the RPCs are simulated. Every case has its own host names, so they all
 * run at once. The whole payment flow is in test/x402-call-nonce.ts.
 *
 * Run:  npx tsx test/x402-settle-batch.ts
 */
import { generatePrivateKey } from "viem/accounts";
import { keccak256, parseTransaction, type Hex } from "viem";
import { baseTransport } from "../src/x402/rpc.js";
import { rpcErrorText, settlePayment, type Eip3009Authorization, type X402Env } from "../src/x402/middleware.js";

let failures = 0;
function assert(cond: boolean, msg: string, detail = ""): void {
  if (cond) return console.log(`  OK   ${msg}`);
  console.error(`  FAIL ${msg}${detail ? ` — ${detail}` : ""}`);
  failures++;
}

type Call = { id: number; method: string; params: unknown[] };
type Answer = { result?: unknown; error?: { code: number; message: string } };
/** What one RPC does with one request; undefined = answer it normally. */
type Fault = (req: { calls: Call[]; batch: boolean }) => Response | Promise<Response> | undefined;
interface Case {
  /** Per RPC: 0 = BASE_RPC_URL, then the spares. */
  faults: (Fault | undefined)[];
  /** RPCs that serve eth_fillTransaction (PublicNode does, the others do not). */
  fills: number[];
  requests: { rpc: number; methods: string[]; batch: boolean; raw?: Hex; fragment: string }[];
}
const cases = new Map<string, Case>();

const NONCE = 7;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function answer({ method, params }: Call, c: Case, rpc: number): Answer {
  switch (method) {
    case "eth_fillTransaction":
      if (!c.fills.includes(rpc)) return { error: { code: -32601, message: "method not found" } };
      return { result: { raw: "0x02", tx: { ...(params[0] as object), type: "0x2", chainId: "0x2105", nonce: `0x${NONCE.toString(16)}`, gas: "0x186a0", maxFeePerGas: "0x3", maxPriorityFeePerGas: "0x1", value: "0x0" } } };
    case "eth_getTransactionCount": return { result: `0x${NONCE.toString(16)}` };
    case "eth_getBlockByNumber": return { result: { number: "0x1", baseFeePerGas: "0x10", hash: `0x${"11".repeat(32)}`, timestamp: "0x1" } };
    case "eth_maxPriorityFeePerGas": return { result: "0x1" };
    case "eth_gasPrice": return { result: "0x11" }; // base fee + the priority fee above
    case "eth_estimateGas": return { result: "0x186a0" };
    case "eth_sendRawTransaction": return { result: keccak256(params[0] as Hex) };
    default: return { error: { code: -32601, message: `unmocked ${method}` } };
  }
}
globalThis.fetch = (async (input: string, init: RequestInit) => {
  const url = new URL(input);
  const [, rpc, name] = /^rpc(\d)\.(.+)\.test\.invalid$/.exec(url.hostname)!;
  const c = cases.get(name)!;
  const body = JSON.parse(String(init.body)) as Call | Call[];
  const calls = Array.isArray(body) ? body : [body];
  c.requests.push({ rpc: +rpc, methods: calls.map((m) => m.method), batch: Array.isArray(body), raw: calls.find((m) => m.method === "eth_sendRawTransaction")?.params[0] as Hex | undefined, fragment: url.hash });
  const fault = await c.faults[+rpc]?.({ calls, batch: Array.isArray(body) });
  if (fault) return fault;
  const replies = calls.map((m) => ({ jsonrpc: "2.0", id: m.id, ...answer(m, c, +rpc) }));
  // dRPC refuses the whole request with HTTP 400 when it lacks one method (seen 2026-12-23).
  const refused = +rpc === 2 && replies.find((r) => r.error?.code === -32601);
  const out = refused ? replies.map(({ id }) => ({ jsonrpc: "2.0", id, error: refused.error })) : replies;
  return json(Array.isArray(body) ? out : out[0], refused ? 400 : 200);
}) as typeof fetch;

const SIG_R = "a1".repeat(32);
const SIG_S = `0${"b".repeat(63)}`;
const auth = (): Eip3009Authorization => ({
  from: `0x${"12".repeat(20)}`, to: `0x${"34".repeat(20)}`, value: "20000", validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 300), nonce: `0x${"56".repeat(32)}`,
}) as Eip3009Authorization;

interface Outcome { hash?: string; error?: string; case: Case; sends: Case["requests"]; ms: number }
let seq = 0;
async function settle(faults: Case["faults"], opts: { fills?: number[]; spares?: number; times?: number } = {}): Promise<Outcome> {
  const name = `c${++seq}`;
  const c: Case = { faults, fills: opts.fills ?? [], requests: [] };
  cases.set(name, c);
  const [first, ...spares] = Array.from({ length: 1 + (opts.spares ?? 2) }, (_, i) => `https://rpc${i}.${name}.test.invalid/secret-path-key`);
  const env = { BASE_RPC_URL: first, BASE_RPC_FALLBACK_URLS: spares.join(","), RELAYER_PRIVATE_KEY: generatePrivateKey(), X402_NONCES: { put: async () => {} } } as unknown as X402Env;
  const out: Outcome = { case: c, sends: [], ms: 0 };
  const start = Date.now();
  const runs = await Promise.allSettled(Array.from({ length: opts.times ?? 1 }, () => settlePayment(auth(), `0x${SIG_R}${SIG_S}1b`, env)));
  out.ms = Date.now() - start;
  const [r] = runs;
  if (r.status === "fulfilled") out.hash = r.value.txHash;
  else out.error = rpcErrorText(r.reason);
  out.sends = c.requests.filter((q) => q.raw);
  return out;
}
const summary = (o: Outcome) => `${o.hash ? "hash" : `error "${o.error}"`}; ${o.case.requests.map((q) => `${q.rpc}:${q.methods.map((m) => m.slice(4)).join("+")}`).join(" ")}`;

/** Applies to requests carrying this method. */
const on = (method: string, f: Fault): Fault => (req) => (req.calls.some((m) => m.method === method) ? f(req) : undefined);
const SEND = "eth_sendRawTransaction";
const error = (code: number, message: string, status = 200): Fault => ({ calls, batch }) => {
  const out = calls.map((m) => ({ jsonrpc: "2.0", id: m.id, error: { code, message } }));
  return json(batch ? out : out[0], status);
};
const NOT_JUDGED: Record<string, Fault> = {
  "HTTP 429, text": () => new Response("Too Many Requests", { status: 429, headers: { "retry-after": "4" } }),
  "HTTP 429, JSON-RPC -32005": error(-32005, "rate limit exceeded", 429),
  "HTTP 200, code 429": error(429, "x"),
  "HTTP 429, one error for everything": () => json({ jsonrpc: "2.0", id: null, error: { code: -32016, message: "over rate limit" } }, 429),
  "HTTP 403, HTML": () => new Response("<html>403 Forbidden</html>", { status: 403 }),
  "HTTP 500, empty": () => new Response("", { status: 500 }),
  "HTTP 502, HTML": () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
  "HTTP 503, HTML": () => new Response("<html>503</html>", { status: 503 }),
  "HTTP 200, empty body": () => new Response("", { status: 200 }),
  "HTTP 200, {}": () => json({}),
  "HTTP 200, []": () => json([]),
  "HTTP 200, cut JSON": () => new Response('[{"jsonrpc":"2.0","id":', { status: 200, headers: { "content-type": "application/json" } }),
  "a reply with neither result nor error": ({ calls, batch }) => json(batch ? calls.map(({ id }) => ({ jsonrpc: "2.0", id })) : { jsonrpc: "2.0", id: calls[0].id }),
  "connection refused": () => { throw new TypeError("fetch failed"); },
  "connection cut while reading": () => new Response(new ReadableStream({ start: (s) => s.error(new TypeError("terminated")) })),
  "no answer for 4 s": () => new Promise<Response>(() => {}),
  "method missing": error(-32601, "method not found"),
};

/** The RPC looked at the transaction and said no. */
const REJECTED: Record<string, Fault> = {
  "replacement transaction underpriced": error(-32000, "replacement transaction underpriced"),
  "nonce too low": error(-32000, "nonce too low: next nonce 9, tx nonce 7"),
  "insufficient funds, HTTP 400": error(-32000, "insufficient funds for gas * price + value", 400),
  "transaction rejected, HTTP 403": error(-32003, "transaction rejected", 403),
};
const KNOWN = error(-32000, "already known");
const NONCE_TOO_LOW = REJECTED["nonce too low"];

const checks: Promise<() => void>[] = [];
/** Runs at once with the others, reports in order. */
const check = (run: () => Promise<() => void>) => void checks.push(run());
const section = (title: string) => check(async () => () => console.log(title));
const asked = (o: Outcome) => o.sends.map((q) => q.rpc).join();
const sameBytes = (o: Outcome) => new Set(o.sends.map((q) => q.raw)).size === 1;
const ownHash = (o: Outcome) => o.sends.length > 0 && o.hash === keccak256(o.sends[0].raw!);

section("1. Requests per settlement");
check(async () => {
  const o = await settle([]);
  const shape = o.case.requests.map((q) => q.methods.length).join();
  return () => {
    assert(shape === "1,3,1,1" && ownHash(o), "4 requests: fill, [nonce + block + fee], gas, broadcast (6 without the batch)", summary(o));
    assert(o.sends.every((q) => !q.batch), "the broadcast is a request of its own, not a batch of one", summary(o));
    const tx = o.sends[0] && parseTransaction(o.sends[0].raw!);
    assert(tx?.nonce === NONCE && tx.gas === 100_000n && tx.maxPriorityFeePerGas === 1n && tx.maxFeePerGas === 20n && tx.chainId === 8453, "each answer of the batch ends up in its field of the transaction", JSON.stringify(tx, (_, v) => (typeof v === "bigint" ? String(v) : v)));
  };
});
check(async () => {
  const sizes: number[] = [];
  const name = `c${++seq}`;
  const c: Case = { faults: [({ calls }) => void sizes.push(calls.length) as undefined], fills: [], requests: [] };
  cases.set(name, c);
  const { request } = baseTransport({ BASE_RPC_URL: `https://rpc0.${name}.test.invalid/` }, { batch: true })({});
  await Promise.all(Array.from({ length: 4 }, () => request({ method: "eth_gasPrice" })));
  return () => assert(sizes.join() === "3,1", "never more than 3 per batch: dRPC's free plan refuses 4", `${sizes}`);
});

section("2. Broadcast: another RPC only if the previous one did not judge it");
for (const [label, fault] of Object.entries(NOT_JUDGED)) {
  check(async () => {
    const o = await settle([on(SEND, fault)]);
    return () => assert(asked(o) === "0,1" && sameBytes(o) && ownHash(o), `${label}: the next RPC gets the same bytes`, summary(o));
  });
}
for (const [label, fault] of Object.entries(REJECTED)) {
  check(async () => {
    const o = await settle([on(SEND, fault)]);
    return () => assert(asked(o) === "0" && !o.hash && !!o.error, `${label}: not offered to another, and it is a failure`, summary(o));
  });
}
check(async () => {
  const known = await settle([on(SEND, KNOWN)]);
  const afterCut = await settle([on(SEND, NOT_JUDGED["connection cut while reading"]), on(SEND, NONCE_TOO_LOW)]);
  const afterCutKnown = await settle([on(SEND, NOT_JUDGED["HTTP 502, HTML"]), on(SEND, KNOWN)]);
  const afterLimit = await settle([on(SEND, NOT_JUDGED["HTTP 429, JSON-RPC -32005"]), on(SEND, NONCE_TOO_LOW)]);
  const nobody = await settle(Array(3).fill(on(SEND, NOT_JUDGED["connection refused"])));
  const allLimited = await settle(Array(3).fill(on(SEND, NOT_JUDGED["HTTP 429, text"])));
  const alone = await settle([on(SEND, NOT_JUDGED["HTTP 429, text"])], { spares: 0 });
  return () => {
    assert(asked(known) === "0" && ownHash(known), '"already known": a success, nobody else asked', summary(known));
    assert(asked(afterCut) === "0,1" && sameBytes(afterCut) && ownHash(afterCut), '"nonce too low" after an RPC that did not answer: the hash', summary(afterCut));
    assert(asked(afterCutKnown) === "0,1" && sameBytes(afterCutKnown) && ownHash(afterCutKnown), '"already known" after an RPC that did not answer: the hash', summary(afterCutKnown));
    assert(asked(afterLimit) === "0,1" && !afterLimit.hash, '"nonce too low" after a rate limit: a rejection', summary(afterLimit));
    assert(asked(nobody) === "0,1,2" && sameBytes(nobody) && ownHash(nobody), "nobody answers: each asked once, the hash (the chain decides)", summary(nobody));
    assert(asked(allLimited) === "0,1,2" && !allLimited.hash, "all of them limited: each asked once, a failure", summary(allLimited));
    assert(asked(alone) === "0" && !alone.hash, "a single RPC, no spares: asked once, never retried", summary(alone));
  };
});

check(async () => {
  const hang = NOT_JUDGED["no answer for 4 s"];
  const [send, prepare] = await Promise.all([settle([on(SEND, hang)]), settle([on("eth_getTransactionCount", hang)])]);
  return () => assert([send, prepare].every((o) => ownHash(o) && o.ms >= 3_900 && o.ms < 8_000), "with spares, a silent RPC is given 4 s and not viem's 10, sending or preparing", `${send.ms} and ${prepare.ms} ms`);
});
check(async () => {
  const counts = await Promise.all([true, false].map(async (batch) => {
    const name = `c${++seq}`;
    const c: Case = { faults: [NOT_JUDGED["HTTP 500, empty"]], fills: [], requests: [] };
    cases.set(name, c);
    await baseTransport({ BASE_RPC_URL: `https://rpc0.${name}.test.invalid/` }, { batch, retryCount: 0 })({}).request({ method: "eth_blockNumber" }).catch(() => {});
    return c.requests.length;
  }));
  return () => assert(counts.join() === "1,1", "a single RPC with retryCount 0 is asked once, in a batch or not", `${counts}`);
});

section("3. The batch: refused, cut or half answered");
const NONCE_CALL = "eth_getTransactionCount";
const replies = (calls: Call[], c: Partial<Record<string, object>>) => calls.map((m) => ({ jsonrpc: "2.0", id: m.id, ...(c[m.method] ?? answer(m, { fills: [] } as unknown as Case, 0)) }));
const BATCH_FAULTS: Record<string, [Fault, string]> = {
  // A missing method: viem works the fee out of the gas price, so two go on.
  ...Object.fromEntries(Object.entries(NOT_JUDGED).map(([k, f]) => [k, [f, k === "method missing" ? "3,2" : "3,3"]] as [string, [Fault, string]])),
  "refused with one error, HTTP 400": [() => json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "batch requests are not supported" } }, 400), "3,3"],
  "refused with one error, HTTP 200": [() => json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "batch too large" } }), "3,3"],
  "refused with one error in an array": [() => json([{ jsonrpc: "2.0", id: null, error: { code: 31, message: "batch of more than 3 requests" } }], 400), "3,3"],
  "one reply missing": [({ calls }) => json(replies(calls, {}).slice(1)), "3,3"],
  "one reply rate-limited": [({ calls }) => json(replies(calls, { [NONCE_CALL]: { error: { code: -32005, message: "limit" } } })), "3,1"],
  "one reply with neither result nor error": [({ calls }) => json(replies(calls, { [NONCE_CALL]: {} })), "3,1"],
  "one reply repeated, another missing": [({ calls }) => { const r = replies(calls, {}); return json(r.map((x, i) => (calls[i].method === NONCE_CALL ? r.find((y) => y !== x) : x))); }, "3,1"],
  "replies out of order": [({ calls }) => json(replies(calls, {}).reverse()), "3"],
  "ids as strings": [({ calls }) => json(replies(calls, {}).map((r) => ({ ...r, id: String(r.id) }))), "3"],
};
for (const [label, [fault, sizes]] of Object.entries(BATCH_FAULTS)) {
  check(async () => {
    const o = await settle([on(NONCE_CALL, fault)]);
    const prep = o.case.requests.filter((q) => q.methods.some((m) => /TransactionCount|BlockByNumber|PriorityFee/.test(m)));
    const tx = o.sends[0] && parseTransaction(o.sends[0].raw!);
    return () => assert(prep.map((q) => q.methods.length).join() === sizes && o.sends.length === 1 && ownHash(o) && tx?.nonce === NONCE && tx.maxFeePerGas === 20n, `${label}: ${sizes === "3" ? "read right" : "only what is missing goes to the next RPC"}, sent once`, summary(o));
  });
}
check(async () => {
  const o = await settle([({ calls }) => (calls.some((m) => m.method === "eth_maxPriorityFeePerGas") ? json(replies(calls, { eth_maxPriorityFeePerGas: { error: { code: -32601, message: "method not found" } } })) : undefined)]);
  const drpc = await settle([error(-32005, "limit"), error(-32005, "limit"), on("eth_maxPriorityFeePerGas", error(-32601, "method is not available", 400))]);
  return () => {
    assert(ownHash(o) && o.case.requests.some((q) => q.methods.join() === "eth_gasPrice"), "no eth_maxPriorityFeePerGas: the fee comes from the gas price", summary(o));
    // dRPC would refuse the whole batch. It serves the method today; if it ever stops and is the only RPC left:
    assert(!drpc.hash && drpc.sends.length === 0, "only dRPC left, and without that method: the settlement fails before sending anything", summary(drpc));
  };
});

section("4. Simultaneous settlements");
check(async () => {
  const o = await settle([], { times: 3 });
  const { requests } = o.case;
  return () => {
    assert(requests.length === 12 && requests.every((q) => q.methods.length <= 3 && new Set(q.methods).size === q.methods.length), "three at once: 4 requests each, none carries two of them", summary(o));
    assert(new Set(requests.map((q) => q.fragment)).size === 3 && !requests.some((q) => q.fragment === ""), "each one with its own URL fragment (viem's batch key)", requests.map((q) => q.fragment).join(" "));
  };
});

section("5. eth_fillTransaction");
check(async () => {
  const filled = await settle([], { fills: [0] });
  const missing = await settle([], { fills: [1] });
  const drpc = await settle([error(-32005, "limit"), error(-32005, "limit")]);
  const nonce = (o: Outcome) => o.sends[0] && parseTransaction(o.sends[0].raw!).nonce;
  return () => {
    assert(filled.case.requests.length === 2 && ownHash(filled) && nonce(filled) === NONCE, "an RPC that serves it (PublicNode) prepares everything: 2 requests", summary(filled));
    assert(missing.case.requests.filter((q) => q.methods.includes("eth_fillTransaction")).map((q) => q.rpc).join() === "0" && missing.case.requests.every((q) => q.rpc === 0) && ownHash(missing), "-32601 (Tenderly): not asked elsewhere, and that RPC keeps its place", summary(missing));
    assert(drpc.case.requests.filter((q) => q.rpc === 2).length === 4 && ownHash(drpc), "-32601 with HTTP 400 (dRPC, the only one left): understood the same way", summary(drpc));
  };
});

section("6. What a client reads when it fails");
check(async () => {
  const ESTIMATE = "eth_estimateGas";
  const everywhere = Object.entries(NOT_JUDGED).filter(([k]) => k !== "no answer for 4 s");
  const outs = await Promise.all([
    ...everywhere.flatMap(([k, f]) => [undefined, NONCE_CALL, ESTIMATE].map(async (m) => [`${k} (${m ?? "everything"})`, await settle(Array(3).fill(m ? on(m, f) : f))] as const)),
    ...Object.entries(BATCH_FAULTS).filter(([, [, sizes]]) => sizes !== "3").filter(([k]) => k !== "no answer for 4 s").map(async ([k, [f]]) => [`batch, ${k}`, await settle(Array(3).fill(on(NONCE_CALL, f)))] as const),
    ...Object.entries(REJECTED).map(async ([k, f]) => [`broadcast, ${k}`, await settle([on(SEND, f)])] as const),
    ...["HTTP 429, text", "HTTP 429, one error for everything"].map(async (k) => [`broadcast, ${k}`, await settle(Array(3).fill(on(SEND, NOT_JUDGED[k])))] as const),
    (async () => ["no answer for 4 s", await settle([error(-32005, "limit"), error(-32005, "limit"), on(ESTIMATE, NOT_JUDGED["no answer for 4 s"])])] as const)(),
  ]);
  const leaks = outs.filter(([, o]) => !o.error || /https?:|invalid\/|secret-path-key|#/.test(o.error) || o.error.includes(SIG_R) || o.error.includes(SIG_S) || o.sends.some((q) => o.error!.includes(q.raw!.slice(2, 40))));
  return () => assert(leaks.length === 0, `${outs.length} failures: each has a reason, none with the RPC URL, its key or the signature`, leaks.map(([k, o]) => `${k}: ${summary(o)}`).join("\n    "));
});

for (const c of checks) (await c)();
if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll settlement batch tests passed.");
