// notifications/cancelled while a paid call is under way (finding R4 of the
// review of PR #191): until something is signed or sent, a cancelled call
// signs nothing, sends nothing and leaves the limits as they were. What was
// signed stays counted, and a call already sent with its payment runs to its
// end. Nor does a call count anything when the wallet fails before it signs, or
// when the client leaves while the keychain waits for the person.
// No network and no money: a fake server, and a fake wallet or a throwaway
// key. Each wait is a gate that the test opens, so nothing depends on timing,
// except in [10], where the moments are random on purpose, and with a keychain
// that is asked when the client leaves, which has a second to answer.
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { check, done, here, initialized, onlineEnv, repo, startClient, tmpDir } from "./_support.js";
import { ACCEPT, basics, rpcResult, startFake, TEST_PAY_TO, type FakeAnswer } from "./_remote.js";
import { MAX_CHARGE_CAPABILITY, MAX_CHARGE_META_KEY } from "../../src/x402/max-charge.js";
import { depositVia, microToUsdc, Payer, usdcToMicro, type PriceList } from "../payments.js";
import { Remote } from "../remote.js";
import { createServer } from "../server.js";

// A gate nobody reaches would hang the test: it fails instead.
setTimeout(() => (console.error("FAIL: stuck at a gate"), process.exit(1)), 180_000).unref();
const dir = await tmpDir();
const PRICE = 10_000n; // paid_tool, ACCEPT.amount
const DEPOSIT = 500_000n;

/** A point where the companion waits: the test sees it arrive, and lets it go on. */
function gate() {
  let open!: () => void;
  let arrive!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const arrived = new Promise<void>((r) => (arrive = r));
  return { open, arrived, wait: () => (arrive(), opened) };
}
type Gate = ReturnType<typeof gate>;
/** What `p` gives, or null if it takes longer. */
const within = <T>(ms: number, p: Promise<T>) => Promise.race([p, new Promise<null>((r) => setTimeout(r, ms, null))]);

/** What the fake wallet did, and where it waits. */
interface WalletLog {
  opened: number;
  signed: { kind: "payment" | "spend"; amount: bigint }[];
  onOpen?: () => unknown;
  /** Before it signs: if it throws, nothing was signed. */
  onAsk?: (kind: string) => unknown;
  onSign?: (kind: string) => unknown;
}
const walletModule = path.join(dir, "fake-wallet.mjs");
await writeFile(
  walletModule,
  `export const createWallet = async (id) => {
    const log = globalThis.__wallets.get(id);
    log.opened++;
    await log.onOpen?.();
    const sign = async (kind, amount) => {
      await log.onAsk?.(kind);
      log.signed.push({ kind, amount });
      await log.onSign?.(kind);
    };
    return {
      address: "0xfake",
      signPayment: async ({ amount }) => (await sign("payment", amount), { payload: { authorization: { value: String(amount) } } }),
      signSpend: async (tool, max) => (await sign("spend", max), { authorization: { maxAmount: String(max) } }),
    };
  };`,
);
const wallets: Map<string, WalletLog> = ((globalThis as any).__wallets = new Map());

type Rail = "x402" | "prepaid" | "API key";
/** The step of a call, as the server sees it. */
type Step = "initialize" | "bare" | "paid" | "deposit";
const toolOf = (b: any): string | undefined => (b.params?.name === "use_tool" ? b.params.arguments.name : b.params?.name);
const stepOf = (b: any): Step => {
  if (b.method === "initialize") return "initialize";
  const meta = b.params?._meta ?? {};
  if (toolOf(b) === "account_deposit" && meta["x402/payment"]) return "deposit";
  return meta["x402/payment"] || meta["x402/prepaid-spend"] || meta[MAX_CHARGE_META_KEY] !== undefined ? "paid" : "bare";
};

/** A server and a companion on one rail. `balance` is the prepaid one, `price` what paid_tool costs. */
async function setup(rail: Rail, o: { balance?: bigint; session?: string; deposit?: bigint; price?: bigint } = {}) {
  const price = o.price ?? PRICE;
  const st = { balance: o.balance ?? 10_000_000n, charged: 0n, ran: 0, deposits: 0, steps: [] as Step[], lost: 0, down: false };
  /** Holds the answer to the next request of that step. */
  const hold = new Map<Step, Gate>();
  const ask = (b: any, url: string, amount: bigint): FakeAnswer =>
    rpcResult(b.id, { isError: true, content: [{ type: "text", text: "Payment required" }], structuredContent: { x402Version: 2, resource: { url }, accepts: [{ ...ACCEPT, amount: String(amount) }] } });
  const fake = await startFake(async (b): Promise<FakeAnswer> => {
    if (b?.id === undefined) return {};
    const step = stepOf(b);
    st.steps.push(step);
    const g = hold.get(step);
    hold.delete(step);
    await g?.wait();
    if (b.method === "initialize") {
      if (st.down) return { status: 500, body: "down" };
      return { json: { jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {}, experimental: { [MAX_CHARGE_META_KEY]: MAX_CHARGE_CAPABILITY } }, serverInfo: { name: "fake", version: "1" } } }, headers: { "Mcp-Session-Id": "s1" } };
    }
    const base = basics(b);
    if (base) return base;
    if (st.lost > 0) {
      st.lost--;
      return { status: 404, body: "session not found" };
    }
    if (step === "deposit") {
      st.deposits++;
      st.balance += DEPOSIT;
      return rpcResult(b.id, { content: [{ type: "text", text: "deposited" }], _meta: { "x402/payment-response": { success: true } } });
    }
    if (toolOf(b) === "free_tool") return rpcResult(b.id, { content: [{ type: "text", text: "ran" }] });
    if (step === "bare") return toolOf(b) === "account_deposit" ? ask(b, "mcp://tool/account_deposit", DEPOSIT) : ask(b, "mcp://tool/paid_tool", price);
    if (rail === "prepaid") {
      if (st.balance < price) return ask(b, "mcp://tool/account_deposit", DEPOSIT);
      st.balance -= price;
    }
    st.ran++;
    st.charged += price;
    return rpcResult(b.id, { content: [{ type: "text", text: "ran" }], _meta: { "x402/payment-response": { success: true, charged_usdc: microToUsdc(price), max_charge_micro_usdc: b.params._meta[MAX_CHARGE_META_KEY] } } });
  });

  const id = `w${wallets.size}`;
  const wallet: WalletLog = { opened: 0, signed: [] };
  wallets.set(id, wallet);
  const prices: { gate?: Gate; fails?: boolean } = {};
  /** Calls whose cancellation was handled, and how many of their requests were handed to fetch after that. */
  const cancelled = new Set<number>();
  let late = 0;
  const watched: typeof fetch = (url, init) => {
    const { name, arguments: a } = JSON.parse(String(init!.body)).params ?? {};
    if (cancelled.has(name === "use_tool" ? a.args.n : a?.n)) late++;
    return fetch(url, init);
  };
  const remote = new Remote({ url: fake.url, version: "test", fetch: watched, ...(rail === "API key" ? { apiKey: "sk_test_" + "Z".repeat(43) } : {}) });
  const payer = new Payer({
    maxPriceMicro: price > 100_000n ? price : 100_000n,
    maxSessionMicro: usdcToMicro(o.session ?? "2.00"),
    apiKey: rail === "API key",
    walletEnabled: rail !== "API key",
    allowedPayTo: [TEST_PAY_TO],
    prepaid: rail === "prepaid",
    autoDepositMicro: o.deposit ?? 0n,
    walletKey: async () => id,
    walletModule,
    listPrices: async (): Promise<PriceList> => {
      await prices.gate?.wait();
      if (prices.fails) throw new Error("down");
      return { paid: new Map([["paid_tool", price]]), free: new Set() };
    },
    enforcesMaxCharge: (maxAgeMs) => remote.enforcesMaxCharge(maxAgeMs),
    depositCall: depositVia(remote),
    log: () => {},
  });
  const out: any[] = [];
  const server = createServer({ send: (l) => out.push(JSON.parse(l)), offline: false, remote, payer, roots: [dir] });
  const say = (m: object) => server.receive(JSON.stringify({ jsonrpc: "2.0", ...m }));
  let n = 0;
  return {
    st,
    hold,
    wallet,
    prices,
    payer,
    late: () => late,
    close: fake.close,
    /** Requests that carried a payment, an authorization or a maximum. */
    paid: () => st.steps.filter((s) => s === "paid").length,
    start(tool = "paid_tool") {
      const callId = ++n;
      const inner = tool.replace("use_tool:", "");
      const params = inner === tool ? { name: tool, arguments: { n: callId } } : { name: "use_tool", arguments: { name: inner, args: { n: callId } } };
      const ended = say({ id: callId, method: "tools/call", params });
      return {
        ended,
        cancel() {
          const read = say({ method: "notifications/cancelled", params: { requestId: callId, reason: "timeout" } });
          cancelled.add(callId);
          return read;
        },
        answer: () => out.find((m) => m.id === callId),
      };
    },
    /** Runs a call to its end; true if the tool ran. */
    async run(tool = "paid_tool") {
      const c = this.start(tool);
      await c.ended;
      return c.answer()?.result?.content?.[0]?.text === "ran";
    },
    /** Starts a call, cancels it when it reaches the gate, and lets it go on. */
    async cancelAt(g: Gate, tool = "paid_tool") {
      const c = this.start(tool);
      await g.arrived;
      await c.cancel();
      g.open();
      await c.ended;
      return c;
    },
  };
}
const at = (s: Awaited<ReturnType<typeof setup>>, step: Step) => {
  const g = gate();
  s.hold.set(step, g);
  return g;
};

console.log("\n[1] cancelled while the server's answer that asks for payment is on its way");
{
  const s = await setup("x402");
  const c = await s.cancelAt(at(s, "bare"));
  check(s.paid() === 0 && s.st.charged === 0n, `the payment is not sent (${s.paid()} sent, ${s.st.charged} charged)`);
  check(s.wallet.signed.length === 0 && s.wallet.opened === 0, "nothing is signed, and the wallet is not even opened");
  check(s.payer.spentMicro === 0n && !c.answer(), `nothing is counted (${s.payer.spentMicro}), and the client gets no answer`);
  check((await s.run()) && s.payer.spentMicro === PRICE && s.wallet.signed.length === 1, "the next call is paid and counted as always");
  await s.close();
}

console.log("\n[2] cancelled while the price list, or what the server announces, is read");
for (const rail of ["prepaid", "API key"] as const) {
  for (const fails of [false, true]) {
    const s = await setup(rail);
    s.prices.gate = gate();
    s.prices.fails = fails;
    const c = await s.cancelAt(s.prices.gate);
    const what = `${rail}, a price list that ${fails ? "fails" : "is slow"}`;
    check(s.paid() === 0 && s.st.steps.every((x) => x === "initialize") && s.st.charged === 0n, `${what}: the call is not sent (${s.paid()} sent, ${s.st.charged} charged)`);
    check(s.wallet.signed.length === 0 && s.wallet.opened === 0 && s.payer.spentMicro === 0n && !c.answer(), `${what}: nothing signed, nothing counted (${s.payer.spentMicro})`);
    s.prices.fails = false;
    check((await s.run()) && s.payer.spentMicro === PRICE, `${what}: the next call runs`);
    await s.close();
  }
}
{
  const s = await setup("API key");
  await s.cancelAt(at(s, "initialize"), "video_generate");
  check(s.paid() === 0 && s.payer.spentMicro === 0n, `a tool priced by its arguments, during the handshake: not sent (${s.paid()} sent, ${s.payer.spentMicro} counted)`);
  await s.close();
}
{
  // Two calls wait for the same list: cancelling one leaves the other alone.
  const s = await setup("prepaid");
  const g = (s.prices.gate = gate());
  const kept = s.start();
  const c = await s.cancelAt(g);
  await kept.ended;
  check(kept.answer()?.result?.content[0].text === "ran" && !c.answer() && s.st.ran === 1 && s.payer.spentMicro === PRICE, `two at once, one cancelled: the other runs (${s.st.ran} ran, ${s.payer.spentMicro} counted)`);
  await s.close();
}

console.log("\n[3] cancelled while the wallet opens");
for (const rail of ["x402", "prepaid"] as const) {
  const s = await setup(rail);
  const g = gate();
  s.wallet.onOpen = g.wait;
  await s.cancelAt(g);
  check(s.wallet.signed.length === 0 && s.paid() === 0 && s.payer.spentMicro === 0n, `${rail}: nothing signed (${s.wallet.signed.length}), sent (${s.paid()}) or counted (${s.payer.spentMicro})`);
  check((await s.run()) && s.payer.spentMicro === PRICE, `${rail}: the next call runs`);
  await s.close();
}
for (const [what, rail, tool, o] of [
  ["x402", "x402", "paid_tool", {}],
  ["prepaid", "prepaid", "paid_tool", {}],
  ["the automatic deposit", "prepaid", "account_deposit", { balance: 0n, deposit: DEPOSIT }],
] as const) {
  // The person may take minutes to answer the keychain, or never do it.
  const s = await setup(rail, o);
  const g = gate();
  s.wallet.onOpen = g.wait;
  const kept = tool === "paid_tool" ? s.start(tool) : null;
  const c = s.start(tool);
  await g.arrived;
  for (let i = 0; i < 50 && s.payer.spentMicro < (kept ? 2n * PRICE : DEPOSIT); i++) await new Promise((r) => setTimeout(r, 10));
  const held = s.payer.spentMicro;
  await c.cancel();
  const ended = await within(5_000, c.ended.then(() => true));
  const left = kept ? PRICE : 0n;
  check(ended && held > left && s.payer.spentMicro === left, `${what}: a cancelled call ends and gives back what it held without waiting for the wallet (${held} held, ${s.payer.spentMicro} after)`);
  g.open();
  await kept?.ended;
  check(s.wallet.signed.length === (kept ? 1 : 0) && s.payer.spentMicro === left, `${what}: once it opens, only what was not cancelled is signed (${s.wallet.signed.length})`);
  await s.close();
}
/** The companion as another process (cancel-child.ts), against a server that asks every call to pay. */
async function overStdio(rail: string, walletModule: string, env: Record<string, string>, slow?: Gate) {
  const fake = await startFake(async (b): Promise<FakeAnswer> => {
    if (b?.params?.name === "free_tool") {
      await slow?.wait();
      return rpcResult(b.id, { content: [{ type: "text", text: "ran" }] });
    }
    if (b?.params?.name !== "paid_tool") return basics(b) ?? {};
    if (b.params._meta) return rpcResult(b.id, { content: [{ type: "text", text: "ran" }], _meta: { "x402/payment-response": { success: true, charged_usdc: microToUsdc(PRICE) } } });
    return rpcResult(b.id, { isError: true, content: [{ type: "text", text: "Payment required" }], structuredContent: { x402Version: 2, resource: { url: "mcp://tool/paid_tool" }, accepts: [ACCEPT] } });
  });
  const c = startClient([fake.url, rail, dir, walletModule], { nodeArgs: ["--import", "tsx"], script: path.join(here, "cancel-child.ts"), env: onlineEnv(await tmpDir(), env) });
  await initialized(c); // request 1
  return {
    c,
    pay: () => c.tool("paid_tool", {}).catch(() => null), // requests 2, 3...
    /** Ends the session: how many calls were sent signed, and what was counted. */
    async end() {
      await c.close();
      await fake.close();
      return { signed: fake.calls().filter((x) => x.meta).length, spent: /SPENT (\d+)/.exec(c.stderr.join(""))?.[1] };
    },
  };
}
const realWallet = path.join(repo, "local/dist/wallet.mjs");
const key = "0x" + "4".repeat(64); // throwaway test key
if (process.platform === "win32") console.log("skipped on Windows: the keychain, whose stand-in is a shell script");
else {
  // A `security` that answers when the person does: here, once a file exists (or after 30 s, so that it never outlives the test for long).
  const bin = await tmpDir();
  await writeFile(
    path.join(bin, "security"),
    `#!/bin/sh
echo $$ > "$ASKED.pid"
echo "$@" >> "$ASKED"
[ -n "$DENIED" ] && { echo "SecKeychainSearchCopyNext: denied" >&2; exit 128; }
i=0
while [ ! -e "$ALLOWED" ] && [ $i -lt 600 ]; do /bin/sleep 0.05; i=$((i+1)); done
echo "\${KEY:-${key}}"
`,
    { mode: 0o755 },
  );
  await writeFile(path.join(dir, "note.txt"), "hello\n");
  for (const rail of ["x402", "prepaid"] as const) {
    const [asked, allowed] = [path.join(bin, `asked-${rail}`), path.join(bin, `allowed-${rail}`)];
    const s = await overStdio(rail, realWallet, { PATH: bin, TOOLSNAP_NO_KEYCHAIN: "0", ASKED: asked, ALLOWED: allowed });
    const given = s.pay(); // request 2, cancelled below
    const kept = s.pay();
    while (!existsSync(asked)) await new Promise((r) => setTimeout(r, 10));
    const read = await within(15_000, s.c.tool("doc_read", { path: path.join(dir, "note.txt") }));
    check(!!read && !read.isError && read.text.includes("hello"), `${rail}, while the keychain asks the person: the tools of this machine answer`);
    // More than a pipe holds comes before the cancellation: two turns of the event loop would not reach it.
    s.c.notify("notifications/message", { data: "x".repeat(300_000) });
    s.c.notify("notifications/cancelled", { requestId: 2 });
    check(await within(15_000, s.c.call("ping")), `${rail}, while the keychain asks the person: a cancellation behind 300 KB is read`);
    await writeFile(allowed, "");
    check((await kept)?.text === "ran", `${rail}: the call that was not cancelled is paid once the person allows it`);
    const { signed, spent } = await s.end();
    check(signed === 1 && spent === String(PRICE), `${rail}: the cancelled one is not (${signed} sent signed, ${spent} counted)`);
    check((await readFile(asked, "utf8")) === "find-generic-password -s toolsnap-agent-wallet -a default -w\n", `${rail}: the keychain is asked once for both`);
    void given;
  }
  for (const rail of ["x402", "prepaid"] as const) {
    for (const cancels of [true, false]) {
      // The client leaves, after it cancels the call or without a word: the companion ends, and takes the question with it.
      const what = `${rail}, the client ${cancels ? "cancels and leaves" : "leaves without cancelling"} while the keychain asks the person`;
      const asked = path.join(bin, `asked-left-${rail}-${cancels}`);
      const slow = gate();
      const s = await overStdio(rail, realWallet, { PATH: bin, TOOLSNAP_NO_KEYCHAIN: "0", ASKED: asked, ALLOWED: path.join(bin, "never") }, slow);
      const paying = s.pay(); // request 2
      const free = s.c.tool("free_tool", {}).catch(() => null);
      await slow.arrived;
      while (!existsSync(asked)) await new Promise((r) => setTimeout(r, 10));
      const pid = Number(await readFile(`${asked}.pid`, "utf8"));
      const alive = () => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      const before = alive();
      if (cancels) s.c.notify("notifications/cancelled", { requestId: 2 });
      const ending = s.end();
      if (!cancels) check((await within(15_000, paying))?.text === "Payment required", `${what}: the call that waits for it gives up, with the server's notice`);
      slow.open();
      const ended = await within(15_000, ending);
      for (let i = 0; i < 500 && alive(); i++) await new Promise((r) => setTimeout(r, 10));
      check(before && ended?.signed === 0 && ended.spent === "0" && !alive(), `${what}: the companion ends without waiting for them, and the keychain stops asking (${ended?.signed} sent signed, ${ended?.spent} counted)`);
      check((await within(1_000, free))?.text === "ran", `${what}: a call that does not wait for the wallet runs to its end`);
      if (!cancels) check(s.c.stderr.join("").includes("The client left while the keychain was asking"), `${what}: stderr says why`);
    }
    // printf ... | toolsnap: the input ends right after the call, and whoever wrote it waits for the answer. On the
    // prepaid rail the wallet is needed at once, so the keychain is asked just before the end; on the other, after it.
    for (const person of rail === "x402" ? [false, true] : [false]) {
      const [asked, allowed] = ["asked", "allowed"].map((f) => path.join(bin, `${f}-pipe-${rail}-${person}`));
      if (!person) await writeFile(allowed, "");
      const s = await overStdio(rail, realWallet, { PATH: bin, TOOLSNAP_NO_KEYCHAIN: "0", ASKED: asked, ALLOWED: allowed });
      const paying = s.pay();
      const ending = s.end();
      if (person) {
        while (!existsSync(asked)) await new Promise((r) => setTimeout(r, 10));
        await new Promise((r) => setTimeout(r, 1_500)); // longer than a question already under way gets when the input ends
        await writeFile(allowed, "");
      }
      const { signed, spent } = await ending;
      check((await within(1_000, paying))?.text === "ran" && signed === 1 && spent === String(PRICE), `${rail}, from a pipe, a keychain that ${person ? "asks the person" : "answers at once"}: the call is paid and answered (${signed} sent signed, ${spent} counted)`);
    }
  }
  const s = await overStdio("x402", realWallet, { PATH: bin, TOOLSNAP_NO_KEYCHAIN: "0", ASKED: path.join(bin, "asked-denied"), DENIED: "1" });
  const r = await s.pay();
  const { signed, spent } = await s.end();
  check(r?.text === "Payment required" && signed === 0 && spent === "0" && !/Keychain|denied/.test(s.c.stderr.join("")), `the person says no: the server's notice, as it is, and nothing counted (${spent})`);
}
for (const rail of ["x402", "prepaid"] as const) {
  // Loading the wallet stops the whole process for a moment, so a cancellation waits unread in stdin.
  const opened = path.join(dir, `opened-${rail}`);
  const slow = path.join(dir, `blocks-${rail}.mjs`);
  await writeFile(
    slow,
    `import { existsSync, writeSync } from "node:fs";
    import { createWallet as open } from ${JSON.stringify(pathToFileURL(realWallet).href)};
    export const createWallet = (key) => {
      writeSync(2, "OPENING\\n");
      const cell = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(${JSON.stringify(opened)})) Atomics.wait(cell, 0, 0, 10);
      return open(key);
    };`,
  );
  const s = await overStdio(rail, slow, { TOOLSNAP_WALLET_KEY: key });
  const opening = new Promise<void>((r) => s.c.child.stderr.on("data", (d) => String(d).includes("OPENING") && r()));
  void s.pay(); // request 2
  await opening;
  await new Promise((r) => s.c.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } }) + "\n", r));
  await writeFile(opened, "");
  const { signed, spent } = await s.end();
  check(signed === 0 && spent === "0", `${rail}, while the wallet loads and the process is stopped: not paid (${signed} sent signed, ${spent} counted)`);
}

console.log("\n[4] cancelled while it signs: not sent, and what was signed stays counted");
for (const rail of ["x402", "prepaid"] as const) {
  const s = await setup(rail);
  const g = gate();
  s.wallet.onSign = g.wait;
  await s.cancelAt(g);
  check(s.wallet.signed.length === 1 && s.paid() === 0 && s.st.charged === 0n && s.payer.spentMicro === PRICE, `${rail}: signed (${s.wallet.signed.length}), not sent (${s.paid()}), ${s.payer.spentMicro} counted`);
  await s.close();
}

console.log("\n[5] the automatic deposit");
{
  const s = await setup("prepaid", { balance: 0n, deposit: DEPOSIT });
  await s.cancelAt(at(s, "paid"));
  const deposits = () => s.wallet.signed.filter((x) => x.kind === "payment").length;
  check(deposits() === 0 && s.st.deposits === 0 && s.payer.spentMicro === 0n, `cancelled before the answer that asks for it: not made (${deposits()} signed, ${s.payer.spentMicro} counted)`);
  check((await s.run()) && s.st.deposits === 1 && s.payer.spentMicro === DEPOSIT, `the next call makes it (${s.payer.spentMicro} counted)`);
  await s.close();
}
{
  // Asked for by name, nothing is signed before the deposit itself, so the wallet opens for it.
  const s = await setup("prepaid", { balance: 0n, deposit: DEPOSIT });
  const g = gate();
  s.wallet.onOpen = g.wait;
  await s.cancelAt(g, "account_deposit");
  check(s.wallet.signed.length === 0 && s.st.deposits === 0 && s.payer.spentMicro === 0n, `cancelled while the wallet opens for it: not signed (${s.wallet.signed.length}), ${s.payer.spentMicro} counted`);
  check((await s.run()) && s.st.deposits === 1, "the next call makes it");
  await s.close();
}
{
  const s = await setup("prepaid", { balance: 0n, deposit: DEPOSIT });
  const g = gate();
  s.wallet.onSign = (kind) => (kind === "payment" ? g.wait() : undefined);
  await s.cancelAt(g);
  check(s.st.deposits === 0 && s.payer.spentMicro === DEPOSIT, `cancelled while it is signed: not sent (${s.st.deposits}), and ${s.payer.spentMicro} counted`);
  s.wallet.onSign = undefined;
  check((await s.run()) && s.st.deposits === 1 && s.payer.spentMicro === 2n * DEPOSIT, `one that never left does not block the next call's (${s.st.deposits} made, ${s.payer.spentMicro} counted)`);
  await s.close();
}
{
  const s = await setup("prepaid", { balance: 0n, deposit: DEPOSIT });
  const c = await s.cancelAt(at(s, "deposit"));
  check(s.st.deposits === 1 && s.st.ran === 0 && s.payer.spentMicro === DEPOSIT && !c.answer(), `cancelled with the deposit already sent: it ends and counts (${s.payer.spentMicro}), and the call is not sent after it (${s.st.ran} ran)`);
  check(s.wallet.signed.filter((x) => x.kind === "spend").length === 1, "nor signed again");
  check((await s.run()) && s.st.deposits === 1 && s.payer.spentMicro === DEPOSIT + PRICE, "the next call uses that balance, with no other deposit");
  await s.close();
}
{
  // Signed, it waits for a session that another call lost and is opening again.
  const s = await setup("prepaid", { balance: 0n, deposit: DEPOSIT });
  await s.run("free_tool"); // the session is open
  const signing = gate();
  s.wallet.onSign = (kind) => (kind === "payment" ? signing.wait() : undefined);
  const c = s.start();
  await signing.arrived;
  s.st.lost = 1;
  const reopening = at(s, "initialize");
  const other = s.start("free_tool");
  await reopening.arrived;
  signing.open();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); // the deposit is waiting for the session too
  await c.cancel();
  reopening.open();
  await Promise.all([c.ended, other.ended]);
  check(s.st.deposits === 0 && s.payer.spentMicro === DEPOSIT, `cancelled while it waits for the session: not sent (${s.st.deposits}), ${s.payer.spentMicro} counted`);
  s.wallet.onSign = undefined;
  check((await s.run()) && s.st.deposits === 1, "as it never left, the next call makes its own");
  await s.close();
}
for (const [when, sent] of [["while the deposit is signed", 0], ["with the deposit already sent", 1]] as const) {
  // A call that costs more than the deposit holds both: only the deposit was signed, so only it stays.
  const s = await setup("prepaid", { balance: 400_000n, deposit: DEPOSIT, price: 800_000n });
  const g = sent ? at(s, "deposit") : gate();
  if (!sent) s.wallet.onSign = (kind) => (kind === "payment" ? g.wait() : undefined);
  await s.cancelAt(g);
  check(s.st.deposits === sent && s.st.ran === 0 && s.payer.spentMicro === DEPOSIT, `a call of 0.8 cancelled ${when}: ${s.payer.spentMicro} counted`);
  await s.close();
}
{
  // Handed to the server once, which had lost the session: it is not sent again, and as it left this machine no other is made.
  const s = await setup("prepaid", { balance: 0n, deposit: DEPOSIT });
  const g = at(s, "deposit");
  const c = s.start();
  await g.arrived;
  s.st.lost = 1;
  await c.cancel();
  g.open();
  await c.ended;
  const again = await s.run();
  check(s.st.steps.filter((x) => x === "deposit").length === 1 && s.st.deposits === 0 && !again && s.payer.spentMicro === DEPOSIT, `cancelled when the session is lost: sent once, not again, ${s.payer.spentMicro} counted, and no second deposit`);
  await s.close();
}

console.log("\n[6] already sent with its payment: it runs to its end and counts");
for (const rail of ["x402", "prepaid", "API key"] as const) {
  const s = await setup(rail);
  const c = await s.cancelAt(at(s, "paid"));
  check(s.st.ran === 1 && s.paid() === 1 && s.payer.spentMicro === PRICE && !c.answer(), `${rail}: sent once, ${s.st.charged} charged, ${s.payer.spentMicro} counted, no answer`);
  await s.close();
}

console.log("\n[7] the session with the server: opened late, or lost");
for (const rail of ["x402", "prepaid"] as const) {
  // The call is ready (signed, on the prepaid rail) and waits for the handshake.
  const s = await setup(rail);
  await s.cancelAt(at(s, "initialize"));
  const signed = BigInt(s.wallet.signed.length) * PRICE;
  check(s.st.steps.join() === "initialize" && s.payer.spentMicro === signed, `${rail}, cancelled during the handshake: not sent (${s.st.steps.join()}), ${s.payer.spentMicro} counted of ${signed} signed`);
  await s.close();
}
{
  const s = await setup("x402");
  await s.cancelAt(at(s, "initialize"), "use_tool:paid_tool");
  check(s.st.steps.join() === "initialize" && s.late() === 0, `through use_tool, cancelled during the handshake: not sent (${s.st.steps.join()})`);
  const g = at(s, "bare");
  await s.cancelAt(g, "use_tool:paid_tool");
  check(s.paid() === 0 && s.wallet.signed.length === 0, "through use_tool, cancelled when it is asked to pay: not paid");
  await s.close();
}
{
  const s = await setup("prepaid");
  s.st.down = true;
  await s.cancelAt(at(s, "initialize"));
  check(s.paid() === 0 && s.wallet.signed.length === 1 && s.payer.spentMicro === PRICE, `prepaid, cancelled during a handshake that then fails: ${s.payer.spentMicro} counted of ${PRICE} signed`);
  await s.close();
}
for (const rail of ["x402", "prepaid", "API key"] as const) {
  const s = await setup(rail);
  await s.run(); // the session is open
  const before = { paid: s.paid(), counted: s.payer.spentMicro, signed: s.wallet.signed.length };
  const g = gate();
  s.hold.set("paid", g);
  const c = s.start();
  await g.arrived;
  s.st.lost = 1; // the server forgot the session: this call did not run, and would be sent again
  await c.cancel();
  g.open();
  await c.ended;
  const signed = BigInt(s.wallet.signed.length - before.signed) * PRICE;
  check(s.paid() === before.paid + 1 && s.st.ran === 1 && s.payer.spentMicro === before.counted + signed, `${rail}, cancelled when the session is lost: not sent again (${s.paid() - before.paid} sent), ${s.payer.spentMicro - before.counted} counted of ${signed} signed`);
  await s.close();
}

console.log("\n[8] the session limit");
for (const rail of ["x402", "prepaid"] as const) {
  const s = await setup(rail, { session: "0.03" });
  for (let i = 0; i < 5; i++) {
    if (rail === "x402") await s.cancelAt(at(s, "bare"));
    else {
      // Right after it starts, so while it waits for the price list (read once, so there is no gate to hold).
      const c = s.start();
      void c.cancel();
      await c.ended;
    }
  }
  const got = [await s.run(), await s.run(), await s.run(), await s.run()];
  check(got.join() === "true,true,true,false" && s.payer.spentMicro === 30_000n, `${rail}: five cancelled calls take no room: three of 0.01 fit in 0.03 (${got.join()}, ${s.payer.spentMicro} counted)`);
  await s.close();

  const f = await setup(rail, { session: "0.03" });
  const g = gate();
  f.wallet.onSign = g.wait;
  await f.cancelAt(g);
  const after = [await f.run(), await f.run(), await f.run()];
  check(after.join() === "true,true,false" && f.st.charged === 20_000n, `${rail}: one cancelled once signed takes its room: two fit after it (${after.join()})`);
  await f.close();
}

console.log("\n[9] a wallet that fails before it signs");
for (const rail of ["x402", "prepaid"] as const) {
  const fail = () => {
    throw new Error("the wallet failed");
  };
  // Room for three calls of 0.01.
  const s = await setup(rail, { session: "0.03" });
  s.wallet.onOpen = fail;
  for (let i = 0; i < 5; i++) {
    const c = s.start();
    await c.ended;
    if (c.answer()?.result?.content[0].text !== "the wallet failed" || s.payer.spentMicro !== 0n) {
      check(false, `${rail}, it does not open, call ${i + 1}: ${JSON.stringify(c.answer()?.result?.content[0].text)}, ${s.payer.spentMicro} counted`);
      break;
    }
  }
  check(s.payer.spentMicro === 0n && s.paid() === 0, `${rail}, it does not open: five calls, nothing signed or sent (${s.paid()}), and nothing counted (${s.payer.spentMicro})`);
  await s.close();

  const f = await setup(rail, { session: "0.03" });
  f.wallet.onAsk = fail;
  for (let i = 0; i < 5; i++) await f.run();
  check(f.payer.spentMicro === 0n && f.paid() === 0, `${rail}, it does not sign: five calls, nothing sent (${f.paid()}), and nothing counted (${f.payer.spentMicro})`);
  f.wallet.onAsk = undefined;
  const got = [await f.run(), await f.run(), await f.run(), await f.run()];
  check(got.join() === "true,true,true,false" && f.payer.spentMicro === 30_000n, `${rail}: when it signs again, the three that fit run (${got.join()}, ${f.payer.spentMicro} counted)`);
  await f.close();
}
{
  // A call of 0.8 with a deposit of 0.5 holds both. The deposit is made, and then the call cannot be signed again.
  const s = await setup("prepaid", { balance: 400_000n, deposit: DEPOSIT, price: 800_000n });
  let spends = 0;
  s.wallet.onAsk = (kind) => {
    if (kind === "spend" && ++spends === 2) throw new Error("the wallet failed");
  };
  const c = s.start();
  await c.ended;
  const said: string = c.answer()?.result?.content[0].text ?? "";
  check(s.st.deposits === 1 && s.st.ran === 0 && s.payer.spentMicro === DEPOSIT, `it fails after the automatic deposit: only the deposit counts (${s.payer.spentMicro})`);
  check(/^the wallet failed\. An automatic deposit of 0\.5 USDC \(non-refundable\) was made/.test(said), `and the answer says that it was made (${said})`);
  await s.close();
}

for (const [what, bad] of [["all zeros", "0".repeat(64)], ["all f", "f".repeat(64)]] as const) {
  // 32 bytes, but outside the curve's range: the library's error says the number.
  const s = await overStdio("x402", realWallet, { TOOLSNAP_WALLET_KEY: bad });
  const r = await s.pay();
  const { signed, spent } = await s.end();
  check(r?.isError && r.text === "The wallet key is not a valid private key." && signed === 0 && spent === "0", `a key that is ${what}: the answer says that it is not valid, and nothing else (${r?.text})`);
  check(!/[0-9]{20}|got/.test(s.c.stderr.join("")), `a key that is ${what}: nor does stderr say its value`);
}
{
  // Mistyped (a digit is missing), in the file or in the keychain: said on stderr, without the key. No other wallet pays instead.
  const bin = await tmpDir();
  const typo = "5".repeat(63);
  const asked = path.join(bin, "asked");
  await writeFile(path.join(bin, "security"), `#!/bin/sh\necho asked >> "$ASKED"\necho "$KEY"\n`, { mode: 0o755 });
  for (const where of process.platform === "win32" ? ["file"] : ["file", "keychain"]) {
    const home = await tmpDir();
    const inFile = where === "file";
    if (inFile) {
      await mkdir(path.join(home, ".toolsnap"));
      await writeFile(path.join(home, ".toolsnap", "wallet.key"), `${typo}\n`, { mode: 0o600 });
    }
    const s = await overStdio("x402", realWallet, { PATH: bin, HOME: home, USERPROFILE: home, TOOLSNAP_NO_KEYCHAIN: "0", ASKED: asked, KEY: inFile ? key : typo });
    const r = await s.pay();
    const { signed, spent } = await s.end();
    const err = s.c.stderr.join("");
    check(r?.text === "Payment required" && signed === 0 && spent === "0", `a mistyped key in the ${where}: the server's notice, and nothing is paid (${signed} sent signed, ${spent} counted)`);
    check(/The wallet key in .+ is not a 32-byte 0x hex string/.test(err) && err.includes(inFile ? path.join(home, ".toolsnap", "wallet.key") : "the macOS keychain"), `a mistyped key in the ${where}: stderr says where it is`);
    check(!(err + s.c.stdout.join("")).includes(typo.slice(0, 16)), `a mistyped key in the ${where}: it is not printed`);
    if (inFile) check(!existsSync(asked), "a mistyped key in the file: the keychain, which may hold another wallet, is not asked");
  }
  {
    // A folder in its place cannot be read, on any system and by any user.
    await rm(asked, { force: true });
    const home = await tmpDir();
    await mkdir(path.join(home, ".toolsnap", "wallet.key"), { recursive: true });
    const s = await overStdio("x402", realWallet, { PATH: bin, HOME: home, USERPROFILE: home, TOOLSNAP_NO_KEYCHAIN: "0", ASKED: asked, KEY: key });
    const r = await s.pay();
    const { signed } = await s.end();
    check(r?.text === "Payment required" && signed === 0 && !existsSync(asked) && /The wallet key in .+wallet\.key cannot be read \(E[A-Z]+\)/.test(s.c.stderr.join("")), `a key file that cannot be read: said on stderr, and the keychain is not asked (${signed} sent signed)`);
  }
}

console.log("\n[10] many calls at once, cancelled at any moment");
{
  let seed = 191;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648) >> 16) % n;
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let bad = "";
  let cancelled = 0;
  let ran = 0;
  for (let i = 0; i < 30 && !bad; i++) {
    const rail = (["x402", "prepaid"] as const)[i % 2];
    const s = await setup(rail, { session: "0.20" });
    s.wallet.onOpen = () => pause(rnd(6));
    s.wallet.onSign = () => pause(rnd(3));
    await Promise.all(
      Array.from({ length: 24 }, async () => {
        await pause(rnd(10));
        const c = s.start();
        if (rnd(2)) {
          await pause(rnd(8));
          cancelled++;
          void c.cancel();
        }
        await c.ended;
      }),
    );
    ran += s.st.ran;
    // Every signature counts, sent or not, and nothing else does.
    const signed = s.wallet.signed.reduce((a, x) => a + x.amount, 0n);
    if (s.late() || s.payer.spentMicro !== signed || s.st.charged > signed || signed > 200_000n) bad = `${rail}, round ${i}: ${s.late()} sent after their cancellation, ${s.payer.spentMicro} counted, ${signed} signed, ${s.st.charged} charged`;
    await s.close();
  }
  check(!bad && cancelled > 200 && ran > 100, bad || `30 sessions of 24 calls, ${cancelled} cancelled and ${ran} run: nothing is sent for a cancelled one, and what is counted is what was signed, never over the limit`);
}
console.log("\n[11] the built companion, over stdio");
{
  // With an API key, as an MCP client does it: the price list is slow and the client gives up.
  const g = gate();
  const seen: string[] = [];
  const fake = await startFake(async (b): Promise<FakeAnswer> => {
    const base = basics(b);
    if (base) return base;
    seen.push(b.params.name);
    if (b.params.name === "pricing") {
      await g.wait();
      return rpcResult(b.id, { content: [{ type: "text", text: JSON.stringify({ tools: [{ name: "paid_tool", tier: "paid", prepaid_price_usdc: 0.01 }] }) }] });
    }
    return rpcResult(b.id, { content: [{ type: "text", text: "ran" }] });
  });
  const c = startClient(["--root", dir], { env: onlineEnv(dir, { TOOLSNAP_REMOTE: fake.url, TOOLSNAP_API_KEY: "sk_test_" + "Z".repeat(43) }) });
  await initialized(c); // request 1
  void c.tool("paid_tool", {}).catch(() => {}); // request 2
  await g.arrived;
  c.notify("notifications/cancelled", { requestId: 2, reason: "timeout" });
  await c.call("ping"); // the notification has been read
  g.open();
  const next = await c.tool("fetch_extract", { url: "https://example.com" });
  check(!next.isError && seen.join() === "pricing,fetch_extract" && !c.stdout.some((l) => JSON.parse(l).id === 2), `the paid call is never sent nor answered, and the next one is (${seen.join()})`);
  await c.close();
  await fake.close();
}
{
  // With the wallet, as main.ts connects it. It pays only the default server, so every request to it goes to a fake one, and any other fails.
  const built = async (env: Record<string, string>, asksToPay?: Gate, paidAnswer = "ran") => {
    const slow = gate();
    const fake = await startFake(async (b): Promise<FakeAnswer> => {
      if (b?.params?.name === "fetch_extract") {
        await slow.wait();
        return rpcResult(b.id, { content: [{ type: "text", text: "ran" }] });
      }
      if (b?.params?.name !== "paid_tool") return basics(b) ?? {};
      if (b.params._meta) return rpcResult(b.id, { content: [{ type: "text", text: paidAnswer }], _meta: { "x402/payment-response": { success: true, charged_usdc: microToUsdc(PRICE) } } });
      await asksToPay?.wait();
      return rpcResult(b.id, { isError: true, content: [{ type: "text", text: "Payment required" }], structuredContent: { x402Version: 2, resource: { url: "mcp://tool/paid_tool" }, accepts: [ACCEPT] } });
    });
    const preload = path.join(await tmpDir(), "preload.mjs");
    await writeFile(
      preload,
      `if (process.platform !== "win32") Object.defineProperty(process, "platform", { value: "darwin" });
      const real = fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url) !== "https://mcp.toolsnap.app/mcp") throw new Error("not in this test: " + url);
        return real(${JSON.stringify(fake.url)}, init);
      };`,
    );
    const c = startClient(["--root", dir], { nodeArgs: ["--import", pathToFileURL(preload).href], env: onlineEnv(await tmpDir(), { TOOLSNAP_PAY_TO: TEST_PAY_TO, ...env }) });
    await initialized(c);
    const paying = c.tool("paid_tool", {}).catch(() => null);
    const other = c.tool("fetch_extract", { url: "https://example.com" }).catch(() => null);
    await slow.arrived;
    return { c, slow, paying, other, signed: () => fake.calls().filter((x) => x.meta).length, close: fake.close };
  };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  if (process.platform !== "win32") {
    const bin = await tmpDir();
    const asked = path.join(bin, "asked");
    await writeFile(path.join(bin, "security"), `#!/bin/sh\necho $$ > "$ASKED.new"\n/bin/mv "$ASKED.new" "$ASKED"\nexec /bin/sleep 30\n`, { mode: 0o755 });
    for (const closes of ["stdin", "stdin and stdout", "everything"] as const) {
      await rm(asked, { force: true });
      const s = await built({ PATH: bin, TOOLSNAP_NO_KEYCHAIN: "0", ASKED: asked });
      while (!existsSync(asked)) await pause(10);
      const pid = Number(await readFile(asked, "utf8"));
      const asking = () => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      };
      if (closes !== "stdin") s.c.child.stdout.destroy();
      if (closes === "everything") s.c.child.stderr.destroy();
      const closed = s.c.close();
      for (let i = 0; i < 1_000 && asking(); i++) await pause(10);
      await pause(200); // the notice of the paid call is written, or fails to be
      const waits = s.c.child.exitCode === null;
      s.slow.open();
      const ended = await within(15_000, closed.then(() => true));
      check(!asking() && waits && ended && s.signed() === 0, `the client closes ${closes} while the keychain asks the person: it stops asking, nothing is signed (${s.signed()}), and the companion ends once the other call does`);
      check(s.c.child.exitCode === (closes === "stdin" ? 0 : 1), `and its exit code says whether an answer was lost (${s.c.child.exitCode})`);
      if (closes === "stdin") check((await s.paying)?.text === "Payment required" && (await s.other)?.text === "ran", "the paid call gets the server's notice, and the other one its answer");
      if (!ended) s.c.child.kill();
      await s.close();
    }
  }
  for (const stdin of ["open", "closed"] as const) {
    // An answer that nobody reads shows that the client is gone: what the server asks for after it is not paid.
    const asksToPay = gate();
    const s = await built({ TOOLSNAP_WALLET_KEY: key }, asksToPay);
    await asksToPay.arrived;
    // Two more with the same id, which a client should not do.
    for (let i = 0; i < 2; i++) s.c.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "paid_tool", arguments: {} } }) + "\n");
    await s.c.call("ping");
    s.c.child.stdout.destroy();
    const exit = new Promise<true>((r) => s.c.child.once("exit", () => r(true)));
    if (stdin === "closed") s.c.child.stdin.end();
    s.slow.open();
    for (let i = 0; i < 1_000 && !/could not be written|EPIPE/.test(s.c.stderr.join("")); i++) await pause(10);
    const waits = s.c.child.exitCode === null;
    asksToPay.open();
    const ended = await within(15_000, exit);
    check(waits && ended && s.c.child.exitCode === 1 && s.signed() === 0, `nobody reads the answers (stdin ${stdin}) when the server asks to be paid: nothing is signed (${s.signed()}), and the companion ends, saying that one was lost (exit code ${s.c.child.exitCode})`);
    if (!ended) s.c.child.kill();
    await s.close();
  }
  {
    // printf ... | toolsnap, with an answer that does not fit in a pipe at once.
    const long = "x".repeat(2_000_000);
    const s = await built({ TOOLSNAP_WALLET_KEY: key }, undefined, long);
    const closed = s.c.close();
    s.slow.open();
    const got = (await within(15_000, s.paying))?.text;
    await closed;
    check(got === long && s.signed() === 1 && s.c.child.exitCode === 0, `from a pipe, a long answer already paid arrives whole (${got?.length} characters, exit code ${s.c.child.exitCode})`);
    await s.close();
  }
  {
    // Only the last answer is lost, right before the companion ends.
    const asksToPay = gate();
    const s = await built({}, asksToPay);
    s.slow.open();
    await s.other;
    s.c.child.stdout.destroy();
    const closed = s.c.close();
    asksToPay.open();
    await closed;
    const err = s.c.stderr.join("");
    check(s.c.child.exitCode === 1 && err.includes("could not be written") && !err.includes("Unhandled"), `the last answer is lost: stderr and the exit code say so (${s.c.child.exitCode})`);
    await s.close();
  }
}
done();
