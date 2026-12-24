// What the server says about the charge of a call that failed (PR #207), and
// what the companion counts for it: `error.data.charged` in the errors of its
// database, and `refunded` / `refund_pending` / `charged_usdc` in the payment
// response of a call that ran, failed and could not be refunded yet. The
// answers are built with the server's own functions, on both balance rails.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { check, done, here, tmpDir } from "./_support.js";
import { ACCEPT, basics, rpcResult, startFake, TEST_PAY_TO, type FakeAnswer } from "./_remote.js";
import { d1UnavailableRpc, type ChargeReport } from "../../src/d1-errors.js";
import { MAX_CHARGE_CAPABILITY, MAX_CHARGE_META_KEY } from "../../src/x402/max-charge.js";
import { describeRefund, type RefundOutcome } from "../../src/x402/pending-refunds.js";
import { depositVia, Payer, usdcToMicro, type PriceList } from "../payments.js";
import { Remote } from "../remote.js";
import { createServer } from "../server.js";

const dir = await tmpDir();
const KEY = "sk_test_" + "Z".repeat(43);
const WALLET = "0x" + "4".repeat(64); // throwaway test key

/** paid_tool costs 0.01 (its list price) and reserves that; video_generate costs 0.06 and reserves the per-call limit, 0.10. */
const COST: Record<string, bigint> = { paid_tool: 10_000n, video_generate: 60_000n };
const RESERVE: Record<string, bigint> = { paid_tool: 10_000n, video_generate: 100_000n };

type Answer = (b: any) => FakeAnswer | Promise<FakeAnswer>;
async function server(answer: Answer, announce = true) {
  const st = { answer };
  const fake = await startFake((b) => {
    if (b?.method === "initialize" && announce) {
      return { json: { jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {}, experimental: { [MAX_CHARGE_META_KEY]: MAX_CHARGE_CAPABILITY } }, serverInfo: { name: "fake", version: "1" } } }, headers: { "Mcp-Session-Id": "s1" } };
    }
    return basics(b) ?? st.answer(b);
  });
  return { ...fake, st };
}

type Rail = "API key" | "prepaid" | "x402";
function companion(url: string, rail: Rail, opts: { session?: string; prices?: () => Promise<PriceList>; walletModule?: string } = {}) {
  const apiKey = rail === "API key";
  const remote = new Remote({ url, version: "test", fetch, ...(apiKey ? { apiKey: KEY } : {}) });
  const payer = new Payer({
    maxPriceMicro: usdcToMicro("0.10"),
    maxSessionMicro: usdcToMicro(opts.session ?? "1.00"),
    apiKey,
    walletEnabled: !apiKey,
    allowedPayTo: [TEST_PAY_TO],
    prepaid: rail === "prepaid",
    autoDepositMicro: 0n,
    walletKey: async () => WALLET,
    walletModule: opts.walletModule ?? path.resolve(here, "../wallet.ts"),
    listPrices: opts.prices ?? (async () => ({ paid: new Map([["paid_tool", COST.paid_tool]]), free: new Set<string>() })),
    enforcesMaxCharge: (maxAgeMs) => remote.enforcesMaxCharge(maxAgeMs),
    depositCall: depositVia(remote),
    log: () => {},
  });
  const out: string[] = [];
  const s = createServer({ send: (l) => out.push(l), offline: false, remote, payer, roots: [dir] });
  let n = 0;
  return {
    payer,
    async call(name: string) {
      const id = ++n;
      await s.receive(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }));
      const r = JSON.parse(out.find((l) => JSON.parse(l).id === id)!);
      return { isError: !!r.error || !!r.result?.isError, text: r.error ? String(r.error.message) : (r.result?.content ?? []).map((c: { text: string }) => c.text).join("\n") };
    },
    many(name: string, times: number) {
      return Promise.all(Array.from({ length: times }, () => this.call(name)));
    },
  };
}

// --- The server's answers ----------------------------------------------------
const nameOf = (b: any): string => b.params.name;
/** The maximum it applied, as the real server repeats it on the account rail. */
const echo = (b: any) => (b.params._meta?.[MAX_CHARGE_META_KEY] === undefined ? {} : { max_charge_micro_usdc: b.params._meta[MAX_CHARGE_META_KEY] });
const d1 = (charge: ChargeReport | null): Answer => (b) => ({ json: d1UnavailableRpc(b.id, new Date(), charge) });
const rpcError = (code: number, data?: unknown): Answer => (b) => ({ json: { jsonrpc: "2.0", id: b.id, error: { code, message: "no.", ...(data === undefined ? {} : { data }) } } });
/** A result with these fields in its payment response, over the ones of a real one. */
const paid = (fields: Record<string, unknown>, isError = true, extra: Record<string, unknown> = {}): Answer => (b) =>
  rpcResult(b.id, { content: [{ type: "text", text: isError ? "it failed." : "ran" }], ...(isError ? { isError } : {}), ...extra, _meta: { "x402/payment-response": { ...echo(b), ...fields } } });
/** A call that ran and failed, as src/mcp/server.ts answers it. */
const failed = (outcome: RefundOutcome): Answer => (b) => {
  const r = describeRefund(outcome, COST[nameOf(b)]);
  return rpcResult(b.id, { content: [{ type: "text", text: `it failed.${r.note}` }], isError: true, _meta: { "x402/payment-response": { success: false, ...r.fields, ...echo(b) } } });
};
const ok: Answer = (b) => paid({ success: true, charged_usdc: (Number(COST[nameOf(b)]) / 1e6).toFixed(6) }, false)(b);

const NOTHING = () => 0n;
const COSTS = (tool: string) => COST[tool];
const RESERVED = (tool: string) => RESERVE[tool];

console.log("\n[1] what is counted for each answer");
{
  const srv = await server(ok);
  const cases: [string, Answer, (tool: string) => bigint][] = [
    // The errors of the server's database.
    ["charged: false", d1({ charged: false }), NOTHING],
    ['charged: "unknown", refund queued', d1({ charged: "unknown", refundQueued: true }), RESERVED],
    ['charged: "unknown", refund not queued', d1({ charged: "unknown", refundQueued: false }), RESERVED],
    ["the same error without charged (an older server)", d1(null), RESERVED],
    ...[true, null, 0, "", "false", "no", {}].map((v): [string, Answer, typeof RESERVED] => [`charged: ${JSON.stringify(v)}, not expected`, rpcError(-32000, { charged: v }), RESERVED]),
    ["data that is not an object", rpcError(-32000, "charged: false"), RESERVED],
    ["data: null", rpcError(-32000, null), RESERVED],
    ["an error before running (-32602), silent", rpcError(-32602), NOTHING],
    ['an error before running (-32602) that says "unknown"', rpcError(-32602, { charged: "unknown" }), RESERVED],
    ["the same with charged: null", rpcError(-32602, { charged: null }), RESERVED],
    ['companion too old, that says "unknown"', rpcError(-32000, { code: "client_too_old", charged: "unknown" }), RESERVED],
    ["asked to pay (402), silent", rpcError(402, { x402Version: 2, accepts: [] }), NOTHING],
    ['asked to pay (402), that says "unknown"', rpcError(402, { x402Version: 2, accepts: [], charged: "unknown" }), RESERVED],
    // A call that ran and failed.
    ["failed and refunded", failed({ refunded: true, balanceMicro: 5n }), NOTHING],
    ["failed, refund pending", failed({ refunded: false, pending: true }), COSTS],
    ["failed, refund not even queued", failed({ refunded: false, pending: false }), COSTS],
    ...[undefined, null, 0.01, "", "x", "-0.01", "1e-2", "0", "0.0000001"].map((v): [string, Answer, typeof RESERVED] => [`refunded: false, charged_usdc: ${JSON.stringify(v)}`, paid({ success: false, refunded: false, refund_pending: true, charged_usdc: v }), RESERVED]),
    ...[null, 0, "", "false", "true", "later"].map((v): [string, Answer, typeof RESERVED] => [`refunded: ${JSON.stringify(v)}, not expected`, paid({ success: false, refunded: v, charged_usdc: "0" }), RESERVED]),
    ["refunded: null, with an amount that can be read", paid({ success: false, refunded: null, charged_usdc: "0.001" }), RESERVED],
    ["success: true on a failed call, refunded: false without the amount", paid({ success: true, refunded: false }), RESERVED],
    ["success: true on a failed call, refund_pending without the amount", paid({ success: true, refund_pending: true }), RESERVED],
    ["refund_pending: true without refunded", paid({ success: false, refund_pending: true }), RESERVED],
    ["charged_usdc without refunded", paid({ success: false, charged_usdc: "0" }), RESERVED],
    ...[undefined, null, "false", 0].map((v): [string, Answer, typeof RESERVED] => [`success: ${JSON.stringify(v)}, not expected`, paid({ success: v, refunded: true }), RESERVED]),
    ["a payment response that says nothing", paid({}), RESERVED],
    ["success: \"true\" and nothing else", paid({ success: "true" }), RESERVED],
    ["refunded: null and nothing else", paid({ success: false, refunded: null }), RESERVED],
    ["success: \"yes\", with an amount", paid({ success: "yes", charged_usdc: "0.001" }), RESERVED],
    // What a server from before these fields sends.
    ["success: false and nothing else", paid({ success: false }), NOTHING],
    ["success: false in a result that is not an error", paid({ success: false }, false), NOTHING],
    ["success: false, over the maximum", paid({ success: false, error: "max_charge_exceeded", price_micro_usdc: "200000" }), NOTHING],
    ["success: false, refunded: true", paid({ success: false, refunded: true, balance_usdc: "1.00" }), NOTHING],
    ["success: true", ok, COSTS],
    ["success: true without the amount", paid({ success: true }, false), RESERVED],
    ["an error of the tool without a payment response", (b) => rpcResult(b.id, { isError: true, content: [{ type: "text", text: "bad" }] }), NOTHING],
  ];
  for (const rail of ["API key", "prepaid"] as const) {
    for (const [what, answer, counted] of cases) {
      const got: string[] = [];
      let good = true;
      for (const tool of ["paid_tool", "video_generate"]) {
        srv.st.answer = answer;
        const c = companion(srv.url, rail);
        const sent = srv.calls().length;
        const r = await c.call(tool);
        const want = counted(tool);
        // It says that the money stays counted exactly when a failed call leaves some
        // (a companion too old only says that: how to update).
        const says = /older than the server requires/.test(r.text) ? want > 0n : r.text.includes(`${Number(want) / 1e6} USDC stay counted in this session's limit until the companion restarts.`);
        good &&= srv.calls().length === sent + 1 && c.payer.spentMicro === want && (r.isError ? says === want > 0n : !/stay counted/.test(r.text)) && !/\.\./.test(r.text);
        got.push(`${tool} ${c.payer.spentMicro}`);
      }
      check(good, `${rail}: ${what} (${got.join(", ")})`);
    }
  }
  await srv.close();
}

console.log("\n[2] what the person reads");
{
  const srv = await server(d1({ charged: false }));
  const c = companion(srv.url, "API key");
  const none = await c.call("paid_tool");
  check(/Nothing was run or charged\.$/.test(none.text), `not charged: only what the server says (${none.text})`);
  srv.st.answer = d1({ charged: "unknown", refundQueued: true });
  const unknown = await c.call("paid_tool");
  check(/could not be confirmed; if it was, it is refunded automatically once the database is back\. Its 0\.01 USDC stay counted/.test(unknown.text) && !/may have run/.test(unknown.text), `it cannot tell: not contradicted, and the limit explained (${unknown.text.slice(70)})`);
  srv.st.answer = d1(null);
  check(/may have run and charged this call, so its 0\.01 USDC stay counted/.test((await c.call("paid_tool")).text), "silent: as before");
  srv.st.answer = failed({ refunded: false, pending: true });
  const pending = await c.call("paid_tool");
  check(/could not be refunded yet[\s\S]*Even if it is refunded later, its 0\.01 USDC stay counted/.test(pending.text), `refund pending: it stays counted even if it comes (${pending.text.slice(10).replace(/\n/g, " | ")})`);
  await srv.close();
}

console.log("\n[3] in parallel, near the session limit");
for (const rail of ["API key", "prepaid"] as const) {
  const slow = (a: Answer): Answer => async (b) => (await new Promise((r) => setTimeout(r, 20)), a(b));
  const srv = await server(slow(d1({ charged: false })));
  const sentBy = async (fn: () => Promise<unknown>) => {
    const before = srv.calls().length;
    await fn();
    return srv.calls().length - before;
  };
  // Room for 5 calls of 0.01.
  const c = companion(srv.url, rail, { session: "0.05" });
  check((await sentBy(() => c.many("paid_tool", 20))) === 5 && c.payer.spentMicro === 0n, `${rail}: 20 at once with room for 5, none charged: 5 go out and all come back`);
  srv.st.answer = slow(ok);
  check((await sentBy(() => c.many("paid_tool", 20))) === 5 && c.payer.spentMicro === 50_000n, `${rail}: the database is back: 5 of 20 run, up to the limit`);
  for (const [what, answer] of [["refund pending", failed({ refunded: false, pending: true })], ['"unknown"', d1({ charged: "unknown", refundQueued: true })]] as const) {
    srv.st.answer = slow(answer);
    const f = companion(srv.url, rail, { session: "0.05" });
    const first = await sentBy(() => f.many("paid_tool", 20));
    check(first === 5 && f.payer.spentMicro === 50_000n && (await sentBy(() => f.many("paid_tool", 20))) === 0, `${rail}: ${what}: 5 of 20 go out, stay counted, and nothing else is sent`);
  }
  // The maximum of a dynamic call comes down to what it was charged: 0.10 reserved, 0.06 counted.
  srv.st.answer = slow(failed({ refunded: false, pending: true }));
  const v = companion(srv.url, rail, { session: "0.25" });
  const rounds = [await sentBy(() => v.many("video_generate", 10)), await sentBy(() => v.many("video_generate", 10)), await sentBy(() => v.many("video_generate", 10))];
  check(rounds.join() === "2,1,0" && v.payer.spentMicro === 180_000n, `${rail}: dynamic calls that failed charged: ${rounds.join(", ")} go out, 0.18 counted of 0.25 (${v.payer.spentMicro})`);

  // Mixed outcomes, many rounds. The server adds up what each one may have taken from the balance.
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let taken = 0n; // charged and not refunded
  let counted = 0n; // what the companion has to count for it: an "unknown" counts what was reserved
  let inFlight = 0n;
  let worst = 0n;
  const mixed: [Answer, boolean, boolean][] = [
    // answer, takes the money, counts the reservation
    [d1({ charged: false }), false, false],
    [d1({ charged: false }), false, false],
    [failed({ refunded: true, balanceMicro: 1n }), false, false],
    [failed({ refunded: false, pending: true }), true, false],
    [ok, true, false],
    [d1({ charged: "unknown", refundQueued: true }), true, true],
  ];
  srv.st.answer = async (b) => {
    const tool = nameOf(b);
    const [answer, takes, whole] = mixed[Math.floor(random() * mixed.length)];
    inFlight += RESERVE[tool];
    if (taken + inFlight > worst) worst = taken + inFlight;
    await new Promise((r) => setTimeout(r, random() * 10));
    inFlight -= RESERVE[tool];
    if (takes) taken += COST[tool];
    if (takes) counted += whole ? RESERVE[tool] : COST[tool];
    return answer(b);
  };
  const m = companion(srv.url, rail, { session: "1.00" });
  let exact = true;
  let total = 0;
  for (let round = 0; round < 12; round++) {
    total += await sentBy(() => Promise.all(Array.from({ length: 25 }, () => m.call(random() < 0.3 ? "video_generate" : "paid_tool"))));
    exact &&= m.payer.spentMicro === counted;
  }
  check(exact && counted <= 1_000_000n && taken <= counted && worst <= 1_000_000n && taken > 800_000n, `${rail}: 300 calls, 25 at once, with mixed answers: ${total} sent, ${taken} taken, ${counted} counted after every round, never over 1.00 (${worst} at worst)`);
  await srv.close();
}

console.log("\n[4] a failed charge is a charge");
{
  // Over the reservation, from a server that enforces no maximum: counted whole, and it is the price from then on.
  const unlisted = await server(paid({ success: false, refunded: false, refund_pending: true, charged_usdc: "0.015" }), false);
  const u = companion(unlisted.url, "API key", { session: "0.05" });
  for (let i = 0; i < 20; i++) await u.call("doc_ask_v2");
  check(unlisted.calls().length === 3 && u.payer.spentMicro === 45_000n, `a tool the list does not price fails charged: its price is reserved from the next call on (${unlisted.calls().length} sent, ${u.payer.spentMicro} counted)`);
  await unlisted.close();

  // The maximum sent with an API key has to be confirmed for it too.
  for (const [what, fields, trusted] of [
    ["confirming the maximum", {}, true],
    ["without confirming it", { max_charge_micro_usdc: undefined }, false],
    ["over it", { charged_usdc: "0.20" }, false],
  ] as const) {
    const srv = await server(paid({ success: false, refunded: false, refund_pending: true, charged_usdc: "0.06", ...fields }));
    const c = companion(srv.url, "API key");
    await c.call("video_generate");
    srv.st.answer = ok;
    const next = await c.call("video_generate");
    check(trusted ? !next.isError : /does not confirm/.test(next.text) && srv.calls().length === 1, `charged and failed, ${what}: tools priced by their arguments ${trusted ? "go on" : "are refused"}`);
    await srv.close();
  }

  // An answer that asks to be paid and says that it already charged is not paid by the wallet.
  const accepts = { structuredContent: { x402Version: 2, accepts: [ACCEPT] } };
  for (const [what, answer, counted, sent] of [
    ["a charge not refunded", paid({ success: false, refunded: false, charged_usdc: "0.01" }, true, accepts), 10_000n, 1],
    ["a charge it does not explain", paid({ success: false, refunded: "?" }, true, accepts), 10_000n, 1],
    ["no charge", paid({ success: false }, true, accepts), 10_000n, 2],
  ] as const) {
    const srv = await server(answer);
    const c = companion(srv.url, "prepaid");
    await c.call("paid_tool");
    const signed = srv.calls().filter((x) => x.meta?.["x402/payment"]).length;
    check(srv.calls().length === sent && signed === sent - 1 && c.payer.spentMicro === counted, `asked to pay, with ${what}: ${signed} payments signed, ${c.payer.spentMicro} counted`);
    await srv.close();
  }
}

console.log("\n[4b] paid per call by the wallet, at once near the session limit");
{
  // Without a balance nothing is reserved until the server asks for payment; what is signed stays counted.
  // The wallet takes a while to load, as the real one does the first time: all 20 are waiting for it at once.
  const walletModule = path.join(dir, "slow-wallet.mjs");
  await writeFile(walletModule, `export const createWallet = async () => {
    await new Promise((r) => setTimeout(r, 200));
    return { signPayment: async ({ amount }) => ({ payload: { authorization: { value: String(amount) } } }) };
  };`);
  let signed = 0n;
  const srv = await server(async (b) => {
    const pay = b.params._meta?.["x402/payment"];
    await new Promise((r) => setTimeout(r, 20));
    if (!pay) return paid({ success: false }, true, { structuredContent: { x402Version: 2, accepts: [ACCEPT] } })(b);
    signed += BigInt(pay.payload.authorization.value);
    return ok(b);
  });
  const c = companion(srv.url, "x402", { session: "0.05", walletModule });
  const rs = await c.many("paid_tool", 20);
  check(signed === 50_000n && c.payer.spentMicro === 50_000n && rs.filter((r) => !r.isError).length === 5, `20 at once with room for 5: ${signed} signed, ${c.payer.spentMicro} counted`);
  await c.many("paid_tool", 20);
  check(signed === 50_000n, "and 20 more sign nothing");
  await srv.close();
}

console.log("\n[4c] paid per call by the wallet, and the answer to the payment is lost or cannot tell");
{
  // Calling again signs another payment: whoever reads the error has to know that this one may have been charged.
  const WARNS = /signed for this call and ToolSnap may have charged it\. Before you call it again/;
  const srv = await server(ok);
  const turnedDown = rpcError(402, { x402Version: 2, accepts: [ACCEPT] });
  for (const [what, answer, warns] of [
    ["the connection is cut", () => "drop", true],
    ["HTTP 500 with no body", () => ({ status: 500 }), true],
    ["HTTP 502 with a page of the edge", () => ({ status: 502, body: "<html>bad gateway</html>" }), true],
    ["an error of the server that does not say", rpcError(-32603), true],
    ['an error that says "unknown"', d1({ charged: "unknown", refundQueued: true }), true],
    ["an error that says it did not charge", d1({ charged: false }), false],
    ["an error from before running", rpcError(-32602), false],
    ["refused at the door (HTTP 429)", () => ({ status: 429 }), false],
    ["the payment is turned down", turnedDown, false],
    ["the call is paid and runs", ok, false],
    ["the call is charged and fails, and the server says so", paid({ success: true, charged_usdc: "0.01" }), false],
  ] as [string, Answer, boolean][]) {
    const before = srv.calls().length;
    srv.st.answer = (b) => (b.params._meta?.["x402/payment"] ? answer(b) : paid({ success: false }, true, { structuredContent: { x402Version: 2, accepts: [ACCEPT] } })(b));
    const c = companion(srv.url, "x402");
    const r = await c.call("paid_tool");
    const sent = srv.calls().slice(before).filter((x) => x.meta?.["x402/payment"]).length;
    check(WARNS.test(r.text) === warns && /transfers of 0x[0-9a-fA-F]{40} on Base: it can still appear there for up to 10 minutes\./.test(r.text) === warns && sent === 1 && c.payer.spentMicro === 10_000n, `${what}: ${warns ? "warns" : "no warning"}, ${sent} payment sent, ${c.payer.spentMicro} counted`);
  }
  await srv.close();
}

console.log("\n[5] with no price list, the per-call limit is reserved");
{
  const srv = await server(ok);
  for (const [what, answer, counted] of [
    ["charged: false", d1({ charged: false }), 0n],
    ['charged: "unknown"', d1({ charged: "unknown", refundQueued: true }), 100_000n],
    ["refund pending", failed({ refunded: false, pending: true }), 10_000n],
    ["an amount that cannot be read", paid({ success: true, charged_usdc: "x" }, false), 100_000n],
    ["no amount (an older server)", paid({ success: true }, false), 0n],
  ] as const) {
    srv.st.answer = answer;
    const c = companion(srv.url, "API key", { prices: () => Promise.reject(new Error("down")) });
    await c.call("paid_tool");
    check(c.payer.spentMicro === counted, `${what}: ${c.payer.spentMicro} counted`);
  }
  await srv.close();
}
done();
