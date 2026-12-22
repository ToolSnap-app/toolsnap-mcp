// The automatic deposit (TOOLSNAP_PREPAID=1 with TOOLSNAP_AUTO_DEPOSIT_USDC)
// against a server that keeps a real balance: what is counted in the session,
// what is signed for the call that needed it, and what is said when the
// deposit is not confirmed.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { check, done, here, tmpDir } from "./_support.js";
import { ACCEPT, basics, rpcResult, startFake, TEST_PAY_TO, type FakeAnswer } from "./_remote.js";
import { d1UnavailableRpc } from "../../src/d1-errors.js";
import { describeRefund } from "../../src/x402/pending-refunds.js";
import { Payer, usdcToMicro, type PriceList } from "../payments.js";
import { NotDelivered, Remote } from "../remote.js";
import { createServer } from "../server.js";

const dir = await tmpDir();
const WALLET = "0x" + "4".repeat(64); // throwaway test key
const ADDRESS = privateKeyToAccount(WALLET as `0x${string}`).address;
const MIN = 500_000n; // the server's minimum deposit
const usdc = (micro: bigint) => (Number(micro) / 1e6).toFixed(6);

type Special = (b: any) => FakeAnswer | Promise<FakeAnswer> | null;

/** A server with one prepaid balance: it checks the signed maximum, then the balance, as src/mcp/server.ts does. */
async function ledger(opts: { balance?: bigint; cost: Record<string, bigint>; onDeposit?: Special; onPaid?: Special }) {
  const st = { balance: opts.balance ?? 0n, spent: 0n, deposits: [] as bigint[], signed: [] as { tool: string; max: bigint; ran: boolean }[], onDeposit: opts.onDeposit, onPaid: opts.onPaid };
  const askDeposit = (b: any, message: string): FakeAnswer => ({
    json: { jsonrpc: "2.0", id: b.id, error: { code: 402, message, data: { x402Version: 2, error: message, resource: { url: "mcp://tool/account_deposit" }, accepts: [{ ...ACCEPT, amount: MIN.toString() }] } } },
  });
  const say = (b: any, text: string, isError = false, meta?: Record<string, unknown>): FakeAnswer =>
    rpcResult(b.id, { content: [{ type: "text", text }], ...(isError ? { isError } : {}), ...(meta ? { _meta: { "x402/payment-response": meta } } : {}) });
  const fake = await startFake(async (b) => {
    const base = basics(b);
    if (base) return base;
    const name: string = b.params.name;
    const meta = b.params._meta ?? {};
    if (name === "account_deposit") {
      const pay = meta["x402/payment"];
      if (!pay) return askDeposit(b, "Deposit required");
      const amount = BigInt(pay.payload.authorization.value);
      st.deposits.push(amount);
      const special = await st.onDeposit?.(b);
      if (special) return special;
      st.balance += amount;
      return say(b, `deposited_usdc: ${usdc(amount)}`, false, { success: true });
    }
    const cost = opts.cost[name];
    const auth = meta["x402/prepaid-spend"]?.authorization;
    if (!auth) return say(b, "ran for free");
    const max = BigInt(auth.maxAmount);
    const seen = { tool: name, max, ran: false };
    st.signed.push(seen);
    if (max < cost) return say(b, `Prepaid authorization rejected: Authorized maxAmount ${max} below price ${cost}`, true);
    if (st.balance < cost) return askDeposit(b, `Insufficient prepaid balance: have ${usdc(st.balance)} USDC, need ${usdc(cost)}`);
    const special = await st.onPaid?.(b);
    if (special) return special;
    st.balance -= cost;
    st.spent += cost;
    seen.ran = true;
    return say(b, `${name} ran`, false, { success: true, charged_usdc: usdc(cost) });
  });
  return { ...fake, st };
}

interface Opts {
  price?: string;
  session?: string;
  deposit?: string;
  list?: Record<string, bigint>;
  prices?: () => Promise<PriceList>;
  depositCall?: (p: unknown) => Promise<any>;
  wallet?: string | null;
  payTo?: string;
  prepaid?: boolean;
  walletModule?: string;
}

/** What the agent reads when the deposit was made for its call. */
const MADE = `An automatic deposit of 0.5 USDC (non-refundable) was made for this call, to the balance of ${ADDRESS}.`;
function companion(url: string, o: Opts = {}) {
  const remote = new Remote({ url, version: "test", fetch });
  const payer = new Payer({
    maxPriceMicro: usdcToMicro(o.price ?? "0.10"),
    maxSessionMicro: usdcToMicro(o.session ?? "1.00"),
    apiKey: false,
    walletEnabled: true,
    allowedPayTo: [o.payTo ?? TEST_PAY_TO],
    prepaid: o.prepaid ?? true,
    autoDepositMicro: usdcToMicro(o.deposit ?? "0.50"),
    walletKey: () => (o.wallet === undefined ? WALLET : o.wallet),
    walletModule: o.walletModule ?? path.resolve(here, "../wallet.ts"),
    listPrices: o.prices ?? (async () => ({ paid: new Map(Object.entries(o.list ?? {})), free: new Set<string>() })),
    enforcesMaxCharge: () => remote.enforcesMaxCharge(),
    log: () => {},
  });
  payer.depositCall = o.depositCall ?? ((p) => remote.callTool("account_deposit", {}, { "x402/payment": p }));
  const out: string[] = [];
  const s = createServer({ send: (l) => out.push(l), offline: false, remote, payer, roots: [dir] });
  let n = 0;
  return {
    payer,
    async call(name: string, args: Record<string, unknown> = {}) {
      const id = ++n;
      await s.receive(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
      const r = JSON.parse(out.find((l) => JSON.parse(l).id === id)!);
      const text = r.error ? String(r.error.message) : (r.result?.content ?? []).map((c: { text: string }) => c.text).join("\n");
      return { isError: !!r.error || !!r.result?.isError, text };
    },
  };
}

console.log("\n[1] the call that needs the deposit counts whole");
{
  // The review of PR #210: 1.00 per call, 1.60 per session, deposit 0.50, 0.60 already on the balance.
  const srv = await ledger({ balance: 600_000n, cost: { dear: 1_000_000n, cheap: 100_000n } });
  const c = companion(srv.url, { price: "1.00", session: "1.60", list: { dear: 1_000_000n, cheap: 100_000n } });
  const r = await c.call("dear");
  check(!r.isError && srv.st.deposits.join() === "500000" && c.payer.spentMicro === 1_000_000n, `a call of 1.00 after a deposit of 0.50: ${c.payer.spentMicro} counted`);
  srv.st.balance += 10_000_000n; // topped up by hand
  let last = r;
  for (let i = 0; i < 12; i++) last = await c.call("cheap");
  check(srv.st.spent === 1_600_000n && c.payer.spentMicro === 1_600_000n && /TOOLSNAP_MAX_SESSION_USDC/.test(last.text), `up to the limit of 1.60: ${srv.st.spent} spent, ${c.payer.spentMicro} counted`);
  await srv.close();
}

console.log("\n[2] below the deposit, only the deposit counts, and later calls on top");
for (const [name, cost, counted] of [["cheap", 10_000n, 500_000n], ["equal", 500_000n, 500_000n], ["over", 500_001n, 500_001n]] as const) {
  const srv = await ledger({ balance: 1n, cost: { [name]: cost, later: 10_000n } });
  const c = companion(srv.url, { price: "0.60", session: "2.00", list: { [name]: cost, later: 10_000n } });
  srv.st.balance = cost - 1n < 200_000n ? cost - 1n : 200_000n;
  const r = await c.call(name);
  check(!r.isError && c.payer.spentMicro === counted && srv.st.signed.map((x) => x.max).join() === `${cost},${cost}`, `a call of ${usdc(cost)}: ${c.payer.spentMicro} counted, signed for its price both times`);
  check(r.text.endsWith(MADE) && r.text.startsWith(`${name} ran`), "its answer says that the deposit was made");
  srv.st.balance += 1_000_000n;
  const later = await c.call("later");
  check(!later.text.includes("deposit"), "a later one says nothing of it");
  check(c.payer.spentMicro === counted + 10_000n && srv.st.deposits.length === 1, "and a later one adds its price, with no other deposit");
  await srv.close();
}

console.log("\n[3] after the deposit, the call is signed for what it reserved");
{
  // Priced by its arguments: the list says 0.02, these cost 0.08, the limit is 0.10.
  const srv = await ledger({ cost: { image_generate: 80_000n } });
  const c = companion(srv.url, { list: { image_generate: 20_000n } });
  const r = await c.call("image_generate");
  check(!r.isError && srv.st.signed.map((s) => s.max).join() === "100000,100000" && srv.st.spent === 80_000n, `dearer than its list price: signed ${srv.st.signed.map((s) => s.max).join(" and ")}, and it ran`);
  await srv.close();

  const srv2 = await ledger({ cost: { image_generate: 15_000n } });
  const c2 = companion(srv2.url, { price: "0.02", list: { image_generate: 60_000n } });
  const r2 = await c2.call("image_generate");
  check(!r2.isError && srv2.st.signed.length === 2 && srv2.st.signed.every((s) => s.max === 20_000n), `a list price above the per-call limit: signed ${srv2.st.signed.map((s) => s.max).join(" and ")}, never over the limit`);
  await srv2.close();

  const srv3 = await ledger({ cost: { some_tool: 10_000n } });
  const c3 = companion(srv3.url, { prices: async () => { throw new Error("no list"); } });
  const r3 = await c3.call("some_tool");
  check(!r3.isError && srv3.st.signed.map((s) => s.max).join() === "100000,100000", "with no price list: the per-call limit, both times");
  await srv3.close();

  const asks = await startFake((b) => basics(b) ?? { json: { jsonrpc: "2.0", id: b.id, error: { code: 402, message: "Insufficient", data: { x402Version: 2, resource: { url: "mcp://tool/account_deposit" }, accepts: [{ ...ACCEPT, amount: "500000" }] } } } });
  const c5 = companion(asks.url, { list: {} });
  const r5 = await c5.call("unlisted");
  check(r5.isError && /^Insufficient\. Not deposited: .*does not price unlisted/.test(r5.text) && c5.payer.spentMicro === 0n && asks.seen.filter((x) => x.body?.params?._meta?.["x402/payment"]).length === 0, "a tool the list does not price: no deposit, nothing signed, and the message says why");
  await asks.close();
}

console.log("\n[4] a deposit that is not confirmed");
{
  const failures: [string, Special, RegExp][] = [
    ["a JSON-RPC error", (b) => ({ json: { jsonrpc: "2.0", id: b.id, error: { code: -32000, message: "boom." } } }), /: boom\. The money may/],
    ["an error with no message", (b) => ({ json: { jsonrpc: "2.0", id: b.id, error: { code: -32603 } } }) as FakeAnswer, /did not confirm it\. The money may/],
    ["the server's database down", (b) => ({ json: d1UnavailableRpc(b.id, new Date(), { charged: false }) }), /did not confirm it: .+\. The money may/],
    ["asked to deposit again", (b) => ({ json: { jsonrpc: "2.0", id: b.id, error: { code: 402, message: "Insufficient USDC", data: { x402Version: 2, accepts: [] } } } }), /: Insufficient USDC\. The money may/],
    ["sent but not confirmed on-chain", (b) => rpcResult(b.id, { content: [{ type: "text", text: "Deposit submitted in tx 0xabc but not confirmed on-chain yet." }], isError: true }), /tx 0xabc/],
    ["a long internal error", (b) => rpcResult(b.id, { content: [{ type: "text", text: `Deposit submitted in tx 0x${"a".repeat(64)} but not confirmed: ${"x".repeat(400)}\nRequest Arguments:\n  r: 0xSECRET` }], isError: true }), /^(?!.*(SECRET|x{300})).*: Deposit submitted in tx 0xa{64} but not confirmed: x+\. The money may/s],
    ["an internal error of several lines", (b) => rpcResult(b.id, { content: [{ type: "text", text: "Out of gas.\nRequest Arguments:\n  r: 0xSECRET" }], isError: true }), /^(?!.*SECRET).*: Out of gas\. The money may/s],
    ["a message that is not text", (b) => ({ json: { jsonrpc: "2.0", id: b.id, error: { code: -32000, message: { a: 1 } } } }) as FakeAnswer, /did not confirm it\. The money may/],
    ["content that is not a list", (b) => rpcResult(b.id, { content: "no", isError: true }), /did not confirm it\. The money may/],
    ["content with a null", (b) => rpcResult(b.id, { content: [null, { type: "text", text: "tx 0x123" }], isError: true }), /: tx 0x123\. The money may/],
    ["paid but not credited", (b) => rpcResult(b.id, { content: [{ type: "text", text: "Deposit settled on-chain (tx 0xdef) but crediting the balance failed" }], isError: true }), /tx 0xdef/],
  ];
  const expect = async (label: string, says: RegExp, o: Opts, onDeposit?: Special) => {
    for (const [tool, cost] of [["cheap", 10_000n], ["dear", 900_000n]] as const) {
      const srv = await ledger({ balance: tool === "dear" ? 600_000n : 0n, cost: { [tool]: cost }, onDeposit });
      const c = companion(srv.url, { price: "1.00", session: "2.00", list: { [tool]: cost }, ...o });
      const r = await c.call(tool);
      const told = r.isError && says.test(r.text) && r.text.includes(`even if account_balance does not show it. Before you deposit again or restart the companion, look at the USDC transfers of ${ADDRESS} on Base. Its 0.5 USDC stay counted`) && /^Insufficient prepaid balance/.test(r.text);
      check(told && srv.st.signed.length === 1 && c.payer.spentMicro === 500_000n, `${label} (${tool}): told, not sent again, ${c.payer.spentMicro} counted`);
      const again = await c.call(tool);
      check(/Not deposited again: ToolSnap did not confirm/.test(again.text) && says.test(again.text.replace("signed before", "did not confirm it")) && again.text.includes(ADDRESS) && !/Top up yourself or restart/.test(again.text) && srv.st.deposits.length <= 1 && c.payer.spentMicro === 500_000n, `${label} (${tool}): no second deposit`);
      await srv.close();
    }
  };
  for (const [label, answer, says] of failures) await expect(label, says, {}, answer);
  await expect("no answer", /did not confirm it\. The money may/, { depositCall: async () => null });
  await expect("a timeout", /: timed out\. The money may/, { depositCall: async () => { throw new Error("timed out."); } });
  await expect("never delivered", /: no route\. The money may/, { depositCall: async () => { throw new NotDelivered("no route"); } });
}

console.log("\n[5] what the call sent after the deposit counts");
{
  const res = (fields: Record<string, unknown>, isError: boolean): Special => (b) => rpcResult(b.id, { content: [{ type: "text", text: "x." }], ...(isError ? { isError } : {}), _meta: { "x402/payment-response": fields } });
  const COST = { cheap: 10_000n, dear: 900_000n } as Record<string, bigint>;
  const pending = (b: any) => describeRefund({ refunded: false, pending: true } as never, COST[b.params.name]);
  /** Counted for the 0.01 call, and for the 0.90 one (0.50 are the deposit's). */
  const cases: [string, Special, bigint, bigint, RegExp?][] = [
    ["charged: false", (b) => ({ json: d1UnavailableRpc(b.id, new Date(), { charged: false }) }), 500_000n, 500_000n],
    ['charged: "unknown"', (b) => ({ json: d1UnavailableRpc(b.id, new Date(), { charged: "unknown", refundQueued: true }) }), 500_000n, 900_000n, /Its 0\.4 USDC stay counted/],
    ["an error that does not say", (b) => ({ json: { jsonrpc: "2.0", id: b.id, error: { code: -32000, message: "no." } } }), 500_000n, 900_000n, /its 0\.4 USDC stay counted/],
    ["never ran (-32602)", (b) => ({ json: { jsonrpc: "2.0", id: b.id, error: { code: -32602, message: "no." } } }), 500_000n, 500_000n],
    ["failed and refunded", res({ success: false, refunded: true }, true), 500_000n, 500_000n],
    ["failed, refund pending", (b) => rpcResult(b.id, { content: [{ type: "text", text: "x." }], isError: true, _meta: { "x402/payment-response": { success: false, ...pending(b).fields } } }), 500_000n, 900_000n, /its 0\.4 USDC stay counted/],
    ["charged less than its price", res({ success: true, charged_usdc: "0.6" }, false), 600_000n, 600_000n],
    ["a success that says nothing", (b) => rpcResult(b.id, { content: [{ type: "text", text: "ran" }] }), 500_000n, 900_000n],
    ["asked to deposit again", (b) => ({ json: { jsonrpc: "2.0", id: b.id, error: { code: 402, message: "Insufficient", data: { x402Version: 2, resource: { url: "mcp://tool/account_deposit" }, accepts: [{ ...ACCEPT, amount: "500000" }] } } } }), 500_000n, 500_000n],
  ];
  for (const [label, onPaid, low, high, says] of cases) {
    for (const [tool, want] of [["cheap", low], ["dear", high]] as const) {
      const srv = await ledger({ balance: tool === "dear" ? 600_000n : 0n, cost: COST, onPaid });
      const c = companion(srv.url, { price: "1.00", session: "2.00", list: COST });
      const r = await c.call(tool);
      const text = tool === "dear" ? !says || says.test(r.text) : !/USDC stay counted/.test(r.text);
      check(srv.st.deposits.length === 1 && srv.st.signed.length === 2 && c.payer.spentMicro === want && text && r.text.endsWith(MADE), `${label} (${tool}): ${c.payer.spentMicro} counted${text ? "" : `, and it says: ${r.text}`}`);
      await srv.close();
    }
  }
  // Broken shapes in an answer already paid: kept, with the note after it.
  for (const [label, content, starts] of [["text", "plain", "plain\n"], ["an object", { a: 1 }, '{"a":1}\n'], ["nothing", undefined, "An automatic"]] as const) {
    const srv = await ledger({ cost: COST, onPaid: (b) => rpcResult(b.id, { content, _meta: { "x402/payment-response": { success: true, charged_usdc: "0.01" } } }) });
    const c = companion(srv.url, { list: COST });
    const r = await c.call("cheap");
    check(!r.isError && r.text.startsWith(starts) && r.text.endsWith(MADE), `an answer whose content is ${label}: kept, and the deposit is told`);
    await srv.close();
  }
  {
    const srv = await ledger({ cost: COST, onPaid: (b) => ({ json: { jsonrpc: "2.0", id: b.id, error: { code: -32602, message: "no.", data: "why" } } }) });
    const c = companion(srv.url, { list: COST });
    let raw: any;
    const send = async (meta?: Record<string, unknown>) => (raw = await new Remote({ url: srv.url, version: "test", fetch }).callTool("cheap", {}, meta));
    const r = await c.payer.call(send, "cheap");
    check(raw.error.data === "why" && JSON.stringify(r.error!.data) === JSON.stringify({ data: "why", proxy_note: MADE }) && r.error!.message === `no. ${MADE}`, "an error whose data is text: kept too");
    await srv.close();
  }
  // The connection: cut after sending, or never open.
  for (const [label, err, high] of [["a cut connection", new Error("cut."), 900_000n], ["never delivered", new NotDelivered("no route"), 500_000n]] as const) {
    for (const [tool, want] of [["cheap", 500_000n], ["dear", high]] as const) {
      const srv = await ledger({ balance: tool === "dear" ? 600_000n : 0n, cost: COST });
      const c = companion(srv.url, { price: "1.00", session: "2.00", list: COST });
      let n = 0;
      const deposit402 = { error: { code: 402, message: "Insufficient", data: { x402Version: 2, resource: { url: "mcp://tool/account_deposit" }, accepts: [{ ...ACCEPT, amount: "500000" }] } } };
      const thrown = await c.payer.call(async () => { if (n++ === 0) return deposit402 as never; throw err; }, tool).then(() => null, (e) => e as Error);
      check(n === 2 && thrown && c.payer.spentMicro === want && /stay counted/.test(thrown.message) === (want === 900_000n) && thrown.message.endsWith(MADE) && thrown instanceof NotDelivered === err instanceof NotDelivered, `${label} (${tool}): ${c.payer.spentMicro} counted (${thrown?.message})`);
      await srv.close();
    }
  }
}

console.log("\n[6] account_deposit asked for by name");
for (const [label, o] of [["with the price list", { list: { cheap: 10_000n } }], ["with no price list", { price: "0.90", prices: async () => { throw new Error("no list"); } }]] as [string, Opts][]) {
  const srv = await ledger({ cost: {} });
  const c = companion(srv.url, o);
  const r = await c.call("account_deposit", { credit_to: "someone-else" });
  const paid = srv.seen.map((x) => x.body).filter((b) => b?.params?._meta?.["x402/payment"]);
  check(!r.isError && /deposited_usdc: 0\.500000/.test(r.text) && srv.st.deposits.join() === "500000" && c.payer.spentMicro === 500_000n, `${label}: one deposit, its own answer, ${c.payer.spentMicro} counted`);
  check(srv.st.signed.length === 0 && paid.length === 1 && paid[0].params.arguments.credit_to === undefined, `${label}: nothing is sent after it, and credit_to is not passed on`);
  await srv.close();
}
{
  const srv = await ledger({ cost: {} });
  const c = companion(srv.url, { session: "0.49" });
  const r = await c.call("account_deposit");
  check(r.isError && /Not deposited: 0\.5 USDC would pass the session limit/.test(r.text) && srv.st.deposits.length === 0 && c.payer.spentMicro === 0n, "over the session limit: not made, and the message says so");
  await srv.close();
}

{
  // Not made, and nothing counted: below the server's minimum, to an address not in the list, or with no wallet.
  for (const [label, o, says] of [["below the minimum", { deposit: "0.49" }, /^Deposit required$/], ["to an unknown address", { payTo: "0x2222222222222222222222222222222222222222" }, /^Deposit required\. Not deposited: /], ["with no wallet", { wallet: null }, /^Deposit required$/], ["without TOOLSNAP_PREPAID=1", { prepaid: false }, /^Deposit required$/], ["when the wallet does not load", { walletModule: path.join(dir, "missing.mjs") }, /missing\.mjs/]] as [string, Opts, RegExp][]) {
    const srv = await ledger({ cost: {} });
    const c = companion(srv.url, o);
    const r = [await c.call("account_deposit"), await c.call("account_deposit")];
    check(r.every((x) => x.isError && says.test(x.text)) && srv.st.deposits.length === 0 && c.payer.spentMicro === 0n, `${label}: not made, twice the same answer`);
    await srv.close();
  }
}

console.log("\n[6b] one deposit, however many ask at once");
{
  // The wallet takes a while to load, as the real one does the first time: all of them are waiting for it at once.
  const walletModule = path.join(dir, "slow-wallet.mjs");
  await writeFile(walletModule, `export const createWallet = async () => {
    await new Promise((r) => setTimeout(r, 200));
    return { address: "${ADDRESS}", signPayment: async ({ amount }) => ({ payload: { authorization: { value: String(amount) } } }), signSpend: async (tool, max) => ({ authorization: { maxAmount: String(max) } }) };
  };`);
  const srv = await ledger({ cost: { cheap: 10_000n } });
  const c = companion(srv.url, { walletModule, list: { cheap: 10_000n } });
  const rs = await Promise.all(Array.from({ length: 8 }, () => c.call("account_deposit")));
  check(srv.st.deposits.length === 1 && c.payer.spentMicro === 500_000n && rs.filter((r) => !r.isError).length === 1, `account_deposit 8 times at once: ${srv.st.deposits.length} deposit, ${c.payer.spentMicro} counted`);
  check(rs.filter((r) => /Not deposited again: .* is under way\. Call it again in a moment\.$/.test(r.text)).length === 7, "the others are told to wait, not to deposit");
  const crossed = await c.payer.call(async () => ({ error: { code: 402, message: "Insufficient", data: { x402Version: 2, resource: { url: "mcp://tool/account_deposit" }, accepts: [{ ...ACCEPT, amount: "500000" }] } } }) as never, "cheap");
  check(/it already made one of 0\.5 USDC\. Call it again, and top up yourself only if the balance still does not cover it\.$/.test(crossed.error!.message) && c.payer.spentMicro === 500_000n, "a call whose answer crossed with the deposit: told to repeat it first");
  const last = await c.call("account_deposit");
  check(/it already made one of 0\.5 USDC\. Top up yourself or restart it\.$/.test(last.text) && srv.st.deposits.length === 1, "afterwards: it already made one");
  await srv.close();

  const srv2 = await ledger({ cost: { cheap: 10_000n } });
  const c2 = companion(srv2.url, { walletModule, list: { cheap: 10_000n } });
  const first = await Promise.all(Array.from({ length: 8 }, () => c2.call("cheap")));
  const waiting = first.filter((r) => r.isError);
  const retried = await Promise.all(waiting.map(() => c2.call("cheap")));
  check(srv2.st.deposits.length === 1 && waiting.every((r) => /under way|already made one/.test(r.text)) && retried.every((r) => !r.isError) && srv2.st.spent === 80_000n && c2.payer.spentMicro === 500_000n + 10_000n * BigInt(7), `8 calls at once: ${srv2.st.deposits.length} deposit, and the ${waiting.length} told to wait run when repeated (${c2.payer.spentMicro} counted)`);
  await srv2.close();
}

console.log("\n[7] many sessions, with calls at once");
{
  let seed = 210;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  let bad = "";
  let deposits = 0;
  let full = 0;
  for (let i = 0; i < 120 && !bad; i++) {
    const cost: Record<string, bigint> = { a: BigInt(1 + rnd(90)) * 10_000n, b: BigInt(1 + rnd(20)) * 10_000n, image_generate: BigInt(1 + rnd(90)) * 10_000n };
    const limit = BigInt(20 + rnd(80)) * 10_000n;
    const session = BigInt(60 + rnd(200)) * 10_000n;
    const deposit = BigInt(50 + rnd(60)) * 10_000n;
    const srv = await ledger({
      balance: BigInt(rnd(40)) * 10_000n,
      cost,
      onPaid: (b) => (rnd(8) === 0 ? { json: { jsonrpc: "2.0", id: b.id, error: { code: -32000, message: "no" } } } : null),
    });
    const c = companion(srv.url, { price: usdc(limit), session: usdc(session), deposit: usdc(deposit), list: { ...cost, image_generate: 20_000n } });
    for (let round = 0; round < 4; round++) {
      await Promise.all(Array.from({ length: 6 }, () => c.call(["a", "b", "image_generate"][rnd(3)])));
      if (rnd(2)) srv.st.balance += 700_000n; // topped up by hand
    }
    const out = srv.st.deposits.reduce((x, y) => x + y, 0n);
    deposits += srv.st.deposits.length;
    if (c.payer.spentMicro > session - 200_000n) full++;
    const why = srv.st.spent > session ? "spent over the session limit" : out > session || srv.st.deposits.length > 1 ? "deposits" : c.payer.spentMicro > session ? "counted over the limit" : c.payer.spentMicro < srv.st.spent || c.payer.spentMicro < out ? "counted less than it spent" : srv.st.signed.some((s) => s.max > limit) ? "signed over the per-call limit" : "";
    if (why) bad = `session ${i}: ${why} (spent ${srv.st.spent}, deposited ${out}, counted ${c.payer.spentMicro}, limit ${session})`;
    await srv.close();
  }
  check(!bad && deposits > 40 && full > 20, bad || `120 sessions of 24 calls, 6 at once: ${deposits} deposits, ${full} near their limit, none over a limit or counted short`);
}

done();
