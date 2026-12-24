/**
 * A D1 failure never leaves a balance call charged and not run.
 *
 *  - debitBalance: balance, nonce and ledger row together or not at all, with
 *    D1 failing at every statement, before or after the commit; exact balance,
 *    repeated nonce, parallel calls.
 *  - refundDebit: the same, and at most one refund per debit.
 *  - x402/pending-refunds.ts: what D1 would not take is kept in KV and settled
 *    by the hourly cron.
 *  - What the caller is told: `charged` in a D1 error's data, `refund_pending`
 *    in the payment response of a failed call.
 *  - A random run of calls, copies, failures and late writes: once the queue is
 *    empty, a call was charged if and only if it ran.
 *
 * D1 is an in-memory SQLite with the migrations applied. fal.ai, R2, Telegram
 * and KV are mocked. No keys, no money.
 *
 * Run:  npx tsx test/atomic-charge.ts
 */
import "./_support/text-modules.js";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { DebitFailedError, isD1Rejection } from "../src/d1-errors.js";
import { hashKey } from "../src/fiat/keys.js";
import { debitBalance, refundDebit, settleDebit, verifySpendAuthorization, type DebitResult } from "../src/x402/prepaid.js";
import { debitOrQueue, refundOrQueue, retryPendingRefunds } from "../src/x402/pending-refunds.js";
import type { Env } from "../src/index.js";
import { makeSqliteD1, type SqliteD1 } from "./_support/sqlite-d1.js";

const { default: worker } = await import("../src/index.js");

let failures = 0;
function assert(cond: boolean, msg: string, detail: unknown = ""): void {
  if (cond) console.log(`  OK   ${msg}`);
  else {
    console.error(`  FAIL ${msg}${detail === "" ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
    failures++;
  }
}

const LOST = "D1_ERROR: Network connection lost.";
const QUOTA = "D1_ERROR: D1 DB reached its daily write limit: SQLITE_ERROR (code 7500)";
const CONSTRAINT = "D1_ERROR: CHECK constraint failed: SQLITE_CONSTRAINT";
// D1 gives 7500 to SQLite errors and to platform failures, which can come after the commit.
const RESET_7500 = "D1_ERROR: Internal error in D1 DB storage caused object to be reset. (code 7500)";

// --- state helpers -----------------------------------------------------------
type LedgerRow = { address: string; amount_micro: number; balance_after: number; tool: string; nonce: string };
const rows = <T>(d1: SqliteD1, sql: string, ...args: (string | number)[]) => d1.sqlite.prepare(sql).all(...args) as T[];
const ledgerOf = (d1: SqliteD1, addr: string) => rows<LedgerRow>(d1, "SELECT address, amount_micro, balance_after, tool, nonce FROM ledger WHERE address = ? ORDER BY id", addr);
const account = (d1: SqliteD1, addr: string) => rows<{ balance_micro: number; total_spent_micro: number }>(d1, "SELECT balance_micro, total_spent_micro FROM balances WHERE address = ?", addr)[0];
function fund(d1: SqliteD1, addr: string, micro: number): void {
  d1.sqlite
    .prepare("INSERT INTO balances (address, balance_micro, created_at, updated_at) VALUES (?, ?, 0, 0) ON CONFLICT (address) DO UPDATE SET balance_micro = excluded.balance_micro, total_spent_micro = 0")
    .run(addr, micro);
}
/** Everything about money, to compare before and after. Void marks are not money. */
const snapshot = (d1: SqliteD1) =>
  JSON.stringify([
    rows(d1, "SELECT address, balance_micro, total_spent_micro FROM balances ORDER BY address"),
    rows(d1, "SELECT * FROM ledger ORDER BY id"),
    rows(d1, "SELECT nonce, address FROM spend_nonces WHERE address <> 'void' ORDER BY nonce"),
  ]);
async function outcome(p: Promise<DebitResult>): Promise<DebitResult | DebitFailedError> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof DebitFailedError) return err;
    throw err;
  }
}
const chargedOf = (r: DebitResult | DebitFailedError) => (r instanceof DebitFailedError ? r.charged : `returned ${JSON.stringify(r.ok)}`);

const A = "acct:a";

/** The statements of a debit, in order. */
const DEBIT_STEPS: [string, RegExp][] = [
  ["the read before it", /^SELECT EXISTS .* AS balance_micro/s],
  ["the attempt's mark", /INSERT INTO spend_nonces[\s\S]*FROM balances/],
  ["the nonce", /INSERT INTO spend_nonces[^V]*SELECT \?, \?, \?/],
  ["the balance", /balance_micro = balance_micro - \?/],
  ["the ledger row", /INSERT INTO ledger/],
  ["the last read", /^SELECT EXISTS \(SELECT 1 FROM spend_nonces WHERE nonce = \?\) AS seen$/],
];
const FENCE = /ON CONFLICT \(nonce\) DO NOTHING/;
const DEBIT_BATCH = /balance_micro = balance_micro - \?/;
const REFUND_BATCH = /balance_micro = balance_micro \+ \?/;

console.log("debitBalance");
{
  const d1 = makeSqliteD1();
  fund(d1, A, 25);
  const r = await debitBalance(d1.db, "ACCT:A", 10n, "n1", "t");
  assert(r.ok && r.balanceAfter === 15n, "debits and returns the balance", String(r.balanceAfter));
  assert(account(d1, A).balance_micro === 15 && account(d1, A).total_spent_micro === 10, "balance and total spent");
  const l = ledgerOf(d1, A);
  assert(l.length === 1 && l[0].amount_micro === -10 && l[0].balance_after === 15 && l[0].tool === "t" && l[0].nonce === "n1", "one ledger row with the balance after it", l);

  const exact = await debitBalance(d1.db, A, 15n, "n2", "t");
  assert(exact.ok && exact.balanceAfter === 0n, "a balance that covers exactly the price is spent to 0");
  const before = snapshot(d1);
  const none = await debitBalance(d1.db, A, 1n, "n3", "t");
  assert(!none.ok && none.reason === "insufficient" && snapshot(d1) === before, "with nothing left: insufficient, nothing written");
  const nobody = await debitBalance(d1.db, "acct:nobody", 1n, "n4", "t");
  assert(!nobody.ok && nobody.reason === "insufficient" && snapshot(d1) === before, "an address with no balance row: insufficient, nothing written");

  fund(d1, A, 100);
  const funded = snapshot(d1);
  const replay = await debitBalance(d1.db, A, 10n, "n1", "t");
  assert(!replay.ok && replay.reason === "replay" && snapshot(d1) === funded, "a used nonce: replay, nothing written");
  const other = await debitBalance(d1.db, "acct:b", 10n, "n1", "t");
  assert(!other.ok && other.reason === "replay", "a used nonce is used for every address");
}

console.log("\ndebitBalance with D1 failing at each statement");
for (const [step, sql] of DEBIT_STEPS) {
  for (const message of [LOST, QUOTA, CONSTRAINT, RESET_7500]) {
    const d1 = makeSqliteD1();
    fund(d1, A, 10);
    const before = snapshot(d1);
    d1.failMatching = { sql, message };
    d1.log.length = 0;
    const r = await outcome(debitBalance(d1.db, A, 10n, "n1", "t"));
    const reached = d1.log.some((q) => sql.test(q));
    d1.failMatching = null;
    assert(reached && chargedOf(r) === false && snapshot(d1) === before, `${step} (${message.slice(10, 40)}): nothing changed, and it says so`, [reached, chargedOf(r)]);
    const again = await debitBalance(d1.db, A, 10n, "n1", "t");
    assert(again.ok && account(d1, A).balance_micro === 0, "  the same nonce still works afterwards");
  }
}

console.log("\ndebitBalance when D1 commits and the answer is lost");
{
  const d1 = makeSqliteD1();
  fund(d1, A, 30);
  d1.loseAnswer = { sql: DEBIT_BATCH, times: 1 };
  const r = await outcome(debitBalance(d1.db, A, 10n, "n1", "t"));
  assert(!(r instanceof DebitFailedError) && r.ok && r.balanceAfter === 20n && ledgerOf(d1, A).length === 1, "found out: it goes on as charged, once", chargedOf(r));

  for (const message of [RESET_7500, "D1_ERROR: storage failed: SQLITE_IOERR"]) {
    fund(d1, A, 30);
    d1.loseAnswer = { sql: DEBIT_BATCH, times: 1, message };
    const x = await outcome(debitBalance(d1.db, A, 10n, message, "t"));
    assert(!(x instanceof DebitFailedError) && x.ok && x.balanceAfter === 20n, `whatever the error says (${message.slice(10, 50)}): the mark decides, it goes on as charged`, chargedOf(x));
  }

  fund(d1, A, 20);
  d1.loseAnswer = { sql: DEBIT_BATCH };
  d1.failMatching = { sql: FENCE, message: LOST };
  const u = await outcome(debitBalance(d1.db, A, 10n, "n2", "t"));
  assert(u instanceof DebitFailedError && u.charged === "unknown", "D1 down right after: unknown", chargedOf(u));
  d1.loseAnswer = d1.failMatching = null;
  const before = snapshot(d1);
  d1.loseAnswer = { sql: DEBIT_BATCH, message: "D1_ERROR: disk I/O error: SQLITE_IOERR" };
  d1.failMatching = { sql: FENCE, message: LOST };
  const io = await outcome(debitBalance(d1.db, A, 1n, "n3", "t"));
  assert(chargedOf(io) === "unknown" && snapshot(d1) !== before, "the same with an error of the storage: it is no proof that nothing was charged", chargedOf(io));
  d1.loseAnswer = d1.failMatching = null;
  await refundDebit(d1.db, A, 1n, "t", "n3");
  const later = await settleDebit(d1.db, (u as DebitFailedError).attempt);
  assert(later.charged && later.balanceAfter === 10n, "asked later: it was charged");
  const twice = await settleDebit(d1.db, (u as DebitFailedError).attempt);
  assert(twice.charged && account(d1, A).balance_micro === 10, "asking twice says the same and changes nothing");
}
{
  // The batch is still on its way when D1 is asked about it, and lands later.
  const d1 = makeSqliteD1();
  fund(d1, A, 30);
  let land: () => Promise<unknown> = async () => {};
  let first = true;
  const db = {
    prepare: d1.db.prepare,
    batch: async (stmts: D1PreparedStatement[]) => {
      if (!first) return d1.db.batch(stmts);
      first = false;
      land = () => d1.db.batch(stmts);
      throw new Error(LOST);
    },
  } as unknown as D1Database;
  const r = await outcome(debitBalance(db, A, 10n, "n1", "t"));
  assert(chargedOf(r) === false, "a debit that has not landed is called off: not charged");
  const before = snapshot(d1);
  const err = await land().then(() => null, (e: Error) => e);
  assert(err !== null && /UNIQUE constraint/.test(err.message) && snapshot(d1) === before, "and when it lands late it is rolled back", err?.message);
  const again = await debitBalance(d1.db, A, 10n, "n1", "t");
  assert(again.ok, "the caller's nonce was not spent by that");
}

console.log("\nparallel calls");
{
  const d1 = makeSqliteD1();
  fund(d1, A, 35);
  const many = await Promise.all(Array.from({ length: 20 }, (_, i) => debitBalance(d1.db, A, 10n, `p${i}`, "t")));
  assert(many.filter((r) => r.ok).length === 3 && many.filter((r) => r.reason === "insufficient").length === 17 && account(d1, A).balance_micro === 5, "20 calls, balance for 3: 3 charged, 17 refused, 5 left");
  assert(new Set(many.filter((r) => r.ok).map((r) => r.balanceAfter)).size === 3, "each one reports its own balance");
  fund(d1, A, 1000);
  const same = await Promise.all(Array.from({ length: 20 }, () => debitBalance(d1.db, A, 10n, "same", "t")));
  assert(same.filter((r) => r.ok).length === 1 && same.filter((r) => r.reason === "replay").length === 19 && account(d1, A).balance_micro === 990, "20 copies of one nonce: 1 charged, 19 replays");
}

console.log("\nrefundDebit");
{
  const steps: [string, RegExp][] = [
    ["the balance", REFUND_BATCH],
    ["the ledger row", /INSERT INTO ledger/],
    ["the last read", /^SELECT balance_micro FROM balances/],
  ];
  for (const [step, sql] of steps) {
    for (const message of [LOST, QUOTA]) {
      const d1 = makeSqliteD1();
      fund(d1, A, 30);
      await debitBalance(d1.db, A, 10n, "n1", "t");
      const before = snapshot(d1);
      d1.failMatching = { sql, message };
      const threw = await refundDebit(d1.db, A, 10n, "t", "n1").then(() => false, () => true);
      d1.failMatching = null;
      assert(threw && snapshot(d1) === before, `D1 failing at ${step} (${message.slice(10, 40)}): nothing changed`);
      const bal = await refundDebit(d1.db, A, 10n, "t", "n1");
      const l = ledgerOf(d1, A);
      assert(bal === 30n && account(d1, A).total_spent_micro === 0 && l.length === 2 && l[1].amount_micro === 10 && l[1].tool === "t:refund" && l[1].balance_after === 30, "  and it works afterwards, with its ledger row");
    }
  }
  const d1 = makeSqliteD1();
  fund(d1, A, 30);
  await debitBalance(d1.db, A, 10n, "n1", "t");
  await debitBalance(d1.db, A, 5n, "n2", "t");
  d1.loseAnswer = { sql: REFUND_BATCH, times: 1 };
  assert((await refundDebit(d1.db, A, 10n, "t", "n1")) === 25n && ledgerOf(d1, A).length === 3, "answer lost after the commit: tried again, refunded once");
  await Promise.all(Array.from({ length: 10 }, () => refundDebit(d1.db, A, 10n, "t", "n1")));
  assert(account(d1, A).balance_micro === 25 && ledgerOf(d1, A).length === 3, "10 more refunds of the same debit do nothing");
  assert((await refundDebit(d1.db, A, 5n, "t", "n2")) === 30n && account(d1, A).total_spent_micro === 0, "another debit has its own refund");
}

{
  const d1 = makeSqliteD1();
  const threw = await refundDebit(d1.db, "acct:nobody", 10n, "t", "n1").then(() => "", (e: Error) => e.message);
  assert(/no balance row/.test(threw) && ledgerOf(d1, "acct:nobody").length === 0, "an address with no balance row: it fails, and writes no ledger row", threw);
}

console.log("\nwhich errors prove that nothing was written");
for (const [msg, want] of [
  [QUOTA, true],
  ["D1_ERROR: UNIQUE constraint failed: spend_nonces.nonce: SQLITE_CONSTRAINT", true],
  ["Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan", true],
  [LOST, false],
  [RESET_7500, false],
  ["D1_ERROR: disk I/O error: SQLITE_IOERR", false],
  ["D1_ERROR: D1 DB is overloaded. Requests queued for too long.", false],
  ["D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.", false],
  ["D1_ERROR: Internal error in D1 DB storage caused object to be reset.", false],
] as const) {
  assert(isD1Rejection(new Error(msg)) === want, `${want ? "proves it" : "does not"}: ${msg.slice(0, 70)}`);
}

// --- through the Worker --------------------------------------------------------
const KEY = "sk_test_" + "A".repeat(43);
const TOKEN = "oat_" + "B".repeat(43);
const ACCT = "acct:acc1";
const START = 1_000_000;
const wallet = privateKeyToAccount(generatePrivateKey());
const WALLET = wallet.address.toLowerCase();

let falCalls = 0;
let falFails = false;
let falStatus = 200;
let falHold: Promise<void> | null = null;
const telegrams: string[] = [];
let telegramDown = false;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as RequestInfo, init);
  if (req.url.startsWith("https://api.telegram.org/")) {
    if (telegramDown) return new Response('{"ok":false}', { status: 500 });
    telegrams.push(((await req.json()) as { text: string }).text);
    return new Response('{"ok":true}');
  }
  if (req.url.startsWith("https://queue.fal.run/")) {
    falCalls++;
    await falHold;
    if (falStatus !== 200) return new Response("gone", { status: falStatus });
    if (falFails) return new Response("boom", { status: 500 });
    return new Response(JSON.stringify({ request_id: "r1", status_url: "https://queue.fal.run/s", response_url: "https://queue.fal.run/r" }), { headers: { "content-type": "application/json" } });
  }
  throw new Error(`unmocked fetch ${req.url}`);
}) as typeof fetch;

async function makeServer() {
  const d1 = makeSqliteD1();
  const now = Math.floor(Date.now() / 1000);
  d1.sqlite.prepare("INSERT INTO accounts (account_id, email, created_at) VALUES ('acc1', 'test@example.invalid', ?)").run(now);
  d1.sqlite.prepare("INSERT INTO api_keys (key_id, key_hash, account_id, created_at) VALUES ('k1', ?, 'acc1', ?)").run(await hashKey(KEY), now);
  d1.sqlite
    .prepare("INSERT INTO oauth_tokens (token_hash, token_id, kind, grant_id, client_id, account_id, created_at, expires_at) VALUES (?, 't1', 'access', 'g1', 'c1', 'acc1', ?, ?)")
    .run(await hashKey(TOKEN), now, now + 3600);
  fund(d1, ACCT, START);
  fund(d1, WALLET, START);
  const kv = new Map<string, string>();
  const kvState = { failPut: false, failGet: false, puts: 0, putOptions: [] as unknown[] };
  let r2Fails = false;
  const env = {
    PREPAID_DB: d1.db,
    X402_NONCES: {
      get: async (k: string) => {
        if (kvState.failGet) throw new Error("KV get() failed");
        return kv.get(k) ?? null;
      },
      put: async (k: string, v: string, options?: unknown) => {
        if (kvState.failPut) throw new Error("KV put() limit exceeded for the day.");
        if (k.startsWith("refund_pending:")) {
          kvState.puts++;
          kvState.putOptions.push(options);
        }
        kv.set(k, v);
      },
      delete: async (k: string) => void kv.delete(k),
      list: async ({ prefix = "" }: { prefix?: string } = {}) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true }),
    },
    SCREENSHOTS_BUCKET: { put: async () => { if (r2Fails) throw new Error("R2 is down"); } },
    ABUSE_RL: { limit: async () => ({ success: true }) },
    FREE_FETCH_RL: { limit: async () => ({ success: true }) },
    X402_NETWORK: "base",
    X402_PRICE_USDC: "0.02",
    X402_PREPAID_PRICE_USDC: "0.01",
    X402_MIN_DEPOSIT_USDC: "0.50",
    X402_PAY_TO_ADDRESS: "0x000000000000000000000000000000000000dEaD",
    BASE_RPC_URL: "https://rpc.test.invalid/",
    RELAYER_PRIVATE_KEY: generatePrivateKey(),
    ANALYTICS_HASH_SALT: "salt",
    FAL_API_KEY: "test",
    FAL_DAILY_BUDGET_USD: "1000",
    TELEGRAM_BOT_TOKEN: "t",
    TELEGRAM_CHAT_ID: "c",
  } as unknown as Env;
  const pendingKeys = () => [...kv.keys()].filter((k) => k.startsWith("refund_pending:"));
  return { d1, env, kv, kvState, pendingKeys, setR2Fails: (v: boolean) => void (r2Fails = v) };
}
type Server = Awaited<ReturnType<typeof makeServer>>;

let waits: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
const flush = async () => {
  while (waits.length) await Promise.allSettled(waits.splice(0));
};

const RAILS = ["api_key", "oauth", "prepaid"] as const;
type Rail = (typeof RAILS)[number];
const addressOf = (rail: Rail) => (rail === "prepaid" ? WALLET : ACCT);
async function signSpend(tool: string, max: bigint) {
  const message = { address: wallet.address, tool, maxAmount: max, nonce: generatePrivateKey(), validBefore: BigInt(Math.floor(Date.now() / 1000) + 300) };
  const signature = await wallet.signTypedData({
    domain: { name: "ToolSnap Prepaid", version: "1", chainId: 8453 },
    types: { SpendAuthorization: [{ name: "address", type: "address" }, { name: "tool", type: "string" }, { name: "maxAmount", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "validBefore", type: "uint256" }] },
    primaryType: "SpendAuthorization",
    message,
  });
  return { authorization: { ...message, maxAmount: max.toString(), validBefore: message.validBefore.toString() }, signature };
}
type Rpc = { result?: any; error?: any };
async function call(s: Server, rail: Rail, name = "video_generate", args: Record<string, unknown> = { prompt: "x" }, meta: Record<string, unknown> = {}): Promise<Rpc> {
  const auth: Record<string, string> = rail === "api_key" ? { authorization: `Bearer ${KEY}` } : rail === "oauth" ? { authorization: `Bearer ${TOKEN}` } : {};
  const _meta = { ...meta, ...(rail === "prepaid" && !meta["x402/prepaid-spend"] ? { "x402/prepaid-spend": await signSpend(name, 1_000_000n) } : {}) };
  const res = await worker.fetch(
    new Request("https://mcp.toolsnap.app/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta } }),
    }),
    s.env,
    ctx
  );
  const out = (await res.json()) as Rpc;
  await flush();
  return out;
}
const payment = (r: Rpc) => r.result?._meta?.["x402/payment-response"];
const text = (r: Rpc) => String(r.result?.content?.[0]?.text ?? r.error?.message ?? "");
const spent = (s: Server, addr: string) => START - account(s.d1, addr).balance_micro;

for (const rail of RAILS) {
  console.log(`\nthrough the server: ${rail}`);
  const addr = addressOf(rail);
  {
    const s = await makeServer();
    falCalls = 0;
    const r = await call(s, rail);
    const p = payment(r);
    assert(p?.success === true && falCalls === 1 && spent(s, addr) > 0 && p.balance_micro_usdc === String(account(s.d1, addr).balance_micro), "all well: runs, charged, balance reported", text(r));
  }
  for (const [what, message] of [["the write quota is spent", QUOTA], ["the connection is lost", LOST]] as const) {
    const s = await makeServer();
    const before = snapshot(s.d1);
    falCalls = 0;
    s.d1.failMatching = { sql: DEBIT_BATCH, message };
    const r = await call(s, rail);
    assert(r.error?.code === -32000 && r.error.data.charged === false && /Nothing was run or charged/.test(text(r)) && typeof r.error.data.retry_after_utc === "string", `${what} at the debit: error with charged false`, r);
    assert(falCalls === 0 && snapshot(s.d1) === before && s.pendingKeys().length === 0, "  the tool did not run, nothing changed, nothing queued");
  }
  {
    const s = await makeServer();
    const before = snapshot(s.d1);
    s.d1.failMatching = { sql: /^\s*(INSERT|UPDATE)/, message: QUOTA };
    const r = await call(s, rail);
    assert(r.error?.data?.charged === false && snapshot(s.d1) === before && s.pendingKeys().length === 0, "D1 takes no write at all, not even the check: still charged false, nothing queued", r);
  }
  {
    const s = await makeServer();
    s.d1.failWith = LOST;
    const r = await call(s, rail);
    s.d1.failWith = null;
    assert(r.error?.data?.charged === false && spent(s, addr) === 0 && s.pendingKeys().length === 0, "D1 down for everything: charged false, nothing queued", r);
  }
  {
    const s = await makeServer();
    falCalls = 0;
    s.d1.loseAnswer = { sql: DEBIT_BATCH, times: 1 };
    const r = await call(s, rail);
    assert(payment(r)?.success === true && falCalls === 1 && ledgerOf(s.d1, addr).length === 1, "answer of the debit lost: the call runs and is charged once", text(r));
  }
  {
    const s = await makeServer();
    falCalls = 0;
    s.d1.loseAnswer = { sql: DEBIT_BATCH };
    s.d1.failMatching = { sql: FENCE, message: LOST };
    const r = await call(s, rail);
    assert(r.error?.data?.charged === "unknown" && r.error.data.refund_pending === true && /could not be confirmed; if it was, it is refunded automatically/.test(text(r)) && falCalls === 0, "D1 down just after charging: charged unknown, refund pending, the tool did not run", r);
    assert(spent(s, addr) > 0 && s.pendingKeys().length === 1 && s.kvState.putOptions.every((o) => o === undefined), "  it was charged, and it is queued with no expiry");
    await retryPendingRefunds(s.env).then((x) => assert(x.left === 1 && x.done === 0, "  the cron leaves it while D1 is down"));
    s.d1.loseAnswer = s.d1.failMatching = null;
    const swept = await retryPendingRefunds(s.env);
    const l = ledgerOf(s.d1, addr);
    assert(swept.done === 1 && spent(s, addr) === 0 && l.length === 2 && l[0].amount_micro === -l[1].amount_micro && s.pendingKeys().length === 0, "  with D1 back the cron refunds it", l);
    assert((await retryPendingRefunds(s.env)).done === 0 && spent(s, addr) === 0, "  and the next run has nothing to do");
  }
  {
    const s = await makeServer();
    s.d1.failMatching = { sql: /balance_micro = balance_micro - \?|ON CONFLICT \(nonce\) DO NOTHING/, message: LOST };
    const r = await call(s, rail);
    assert(r.error?.data?.charged === "unknown" && spent(s, addr) === 0, "D1 down before charging: also unknown", r);
    s.d1.failMatching = null;
    assert((await retryPendingRefunds(s.env)).done === 1 && spent(s, addr) === 0 && ledgerOf(s.d1, addr).length === 0, "  the cron finds it was not charged and refunds nothing");
  }
  {
    const s = await makeServer();
    falFails = true;
    const ok = await call(s, rail);
    assert(payment(ok)?.refunded === true && payment(ok).balance_usdc === "1.000000" && spent(s, addr) === 0, "the tool fails: refunded, as before", payment(ok));
    s.d1.failMatching = { sql: REFUND_BATCH, message: QUOTA };
    const r = await call(s, rail);
    const p = payment(r);
    assert(r.result?.isError === true && p.success === false && p.refunded === false && p.refund_pending === true && Number(p.charged_usdc) * 1e6 === spent(s, addr) && spent(s, addr) > 0 && /boom|500/.test(text(r)) && /refunded automatically/.test(text(r)), "the tool fails and D1 refuses the refund: the tool's error, still charged, refund pending", [p, text(r)]);
    s.d1.failMatching = null;
    assert(s.pendingKeys().length === 1 && (await retryPendingRefunds(s.env)).done === 1 && spent(s, addr) === 0, "  the cron refunds it");
    falFails = false;
  }
}

console.log("\nprepaid: the same signature after a failure that charged nothing");
{
  const s = await makeServer();
  const spend = await signSpend("video_generate", 1_000_000n);
  s.d1.failMatching = { sql: DEBIT_BATCH, message: LOST };
  const r1 = await call(s, "prepaid", "video_generate", { prompt: "x" }, { "x402/prepaid-spend": spend });
  s.d1.failMatching = null;
  const r2 = await call(s, "prepaid", "video_generate", { prompt: "x" }, { "x402/prepaid-spend": spend });
  const r3 = await call(s, "prepaid", "video_generate", { prompt: "x" }, { "x402/prepaid-spend": spend });
  assert(r1.error?.data?.charged === false && payment(r2)?.success === true && /replay/.test(text(r3)) && ledgerOf(s.d1, WALLET).length === 1, "it still works once, and only once");
  assert(/Nothing ran and nothing was debited on this attempt\. If you already sent this same authorization before, that call may have been charged to your balance: check it with account_balance before spending again\./.test(text(r3)) && !/Sign a fresh one/.test(text(r3)), "sent again: told to check the balance before spending again", text(r3));
}

console.log("\ntwo copies of one authorization, both unknown");
{
  const s = await makeServer();
  s.d1.loseAnswer = { sql: DEBIT_BATCH };
  s.d1.failMatching = { sql: FENCE, message: LOST };
  const copies = await Promise.all([1, 2].map(() => outcome(debitOrQueue(s.env, WALLET, 10n, "copy", "t"))));
  s.d1.loseAnswer = s.d1.failMatching = null;
  assert(copies.every((c) => chargedOf(c) === "unknown") && spent(s, WALLET) === 10 && s.pendingKeys().length === 2, "one of them was charged, and each has its own note", [copies.map(chargedOf), s.pendingKeys()]);
  await Promise.all([retryPendingRefunds(s.env), retryPendingRefunds(s.env)]);
  assert(spent(s, WALLET) === 0 && ledgerOf(s.d1, WALLET).length === 2 && s.pendingKeys().length === 0, "two runs of the cron at once refund it once");
}

console.log("\nwhat is said when the server cannot tell");
{
  const s = await makeServer();
  s.d1.failWith = LOST;
  const chain = await call(s, "api_key", "video_generate", { prompt: "x" }, { "x402/payment": { x: 1 } });
  assert(chain.error?.code === -32000 && !("charged" in chain.error.data) && !/charged/.test(text(chain)), "a call that carried an on-chain payment: no `charged`", chain);
  const free = await call(s, "api_key", "tool_catalog", {});
  assert(free.error?.data?.charged === false, "a free tool with an API key: charged false");
  const list = (await (await worker.fetch(new Request("https://mcp.toolsnap.app/mcp", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), s.env, ctx)).json()) as Rpc;
  assert(list.error?.data?.charged === false, "an OAuth token D1 cannot look up: charged false");
}

console.log("\nKV down too, and stuck refunds");
{
  const s = await makeServer();
  telegrams.length = 0;
  s.kvState.failPut = true;
  falFails = true;
  s.d1.failMatching = { sql: REFUND_BATCH, message: LOST };
  const r = await call(s, "api_key");
  falFails = false;
  const [{ nonce, amount_micro }] = ledgerOf(s.d1, ACCT);
  const page = telegrams.find((t) => t.includes("reembolso pendiente sin guardar"));
  assert(payment(r)?.refund_pending === false && /support@toolsnap\.app/.test(text(r)) && !/automatically/.test(text(r)), "the caller is not promised an automatic refund", text(r));
  assert(!!page && page.includes(nonce) && page.includes(ACCT), "Telegram gets the account, the amount and the nonce", telegrams);

  await refundOrQueue(s.env, { address: ACCT, priceMicro: 1n, tool: "video_generate", nonce });
  assert(telegrams.filter((t) => t.includes(nonce)).length === 1, "asked again for the same refund, Telegram is not told twice");
  s.d1.loseAnswer = { sql: DEBIT_BATCH, times: 1 };
  s.d1.failMatching = { sql: FENCE, message: LOST };
  const u = await call(s, "api_key");
  assert(u.error?.data?.charged === "unknown" && u.error.data.refund_pending === false && !/automatically/.test(text(u)), "an unknown debit nobody could note down: refund_pending false", u);
  s.d1.failMatching = { sql: REFUND_BATCH, message: LOST };
  const lost = ledgerOf(s.d1, ACCT)[1];

  s.kvState.failPut = false;
  const queued = await refundOrQueue(s.env, { address: ACCT, priceMicro: BigInt(-amount_micro), tool: "video_generate", nonce });
  assert(!queued.refunded && queued.pending, "queued once KV is back");
  const note = [...s.kv.values()][0];
  for (let i = 0; i < 5; i++) await refundOrQueue(s.env, { address: ACCT, priceMicro: BigInt(-amount_micro), tool: "video_generate", nonce });
  assert(s.kvState.puts === 1 && [...s.kv.values()][0] === note, "asked again, the first note and its date stay, with no more puts", s.kvState.puts);
  const fresh = await retryPendingRefunds(s.env).then((x) => x.left, () => -1);
  assert(fresh === 1, "a recent one that still fails does not page");
  const stuck = await retryPendingRefunds(s.env, Date.now() + 26 * 3_600_000).then(() => "", (e: Error) => e.message);
  assert(/1 refund\(s\) stuck/.test(stuck), "one stuck for more than a day fails the cron task, which pages", stuck);
  s.kv.set("refund_pending:broken", "{not json");
  s.d1.failMatching = null;
  const broken = await retryPendingRefunds(s.env).then(() => "", (e: Error) => e.message);
  await refundDebit(s.d1.db, ACCT, BigInt(-lost.amount_micro), "video_generate", lost.nonce);
  assert(/broken/.test(broken) && spent(s, ACCT) === 0, "an entry nobody can read pages, and does not stop the others", broken);
}

{
  const s = await makeServer();
  s.d1.failMatching = { sql: REFUND_BATCH, message: QUOTA };
  const ask = (nonce: string) => refundOrQueue(s.env, { address: ACCT, priceMicro: 10n, tool: "t", nonce });
  s.kvState.failGet = true;
  const blind = await ask("g1");
  s.kvState.failGet = false;
  assert(!blind.refunded && blind.pending && s.pendingKeys().length === 1, "KV that cannot read but can write: noted down all the same", blind);
  const again = await ask("g1");
  assert(!again.refunded && again.pending, "and asked again, still pending");

  s.kvState.failPut = true;
  telegrams.length = 0;
  telegramDown = true;
  await ask("g2");
  telegramDown = false;
  await ask("g2");
  await ask("g2");
  await Promise.all([ask("g3"), ask("g3"), ask("g3")]);
  assert(telegrams.filter((t) => t.includes("`g2`")).length === 1 && telegrams.filter((t) => t.includes("`g3`")).length === 1, "Telegram down the first time: told the next one, once for each refund", telegrams.length);
}
{
  // Six that never settle, listed first, and three good ones.
  const s = await makeServer();
  s.d1.failMatching = { sql: REFUND_BATCH, message: QUOTA };
  for (const n of ["z1", "z2", "z3"]) {
    await debitOrQueue(s.env, ACCT, 10n, n, "t");
    await refundOrQueue(s.env, { address: ACCT, priceMicro: 10n, tool: "t", nonce: n });
  }
  for (let i = 0; i < 6; i++) s.kv.set(`refund_pending:a${i}`, "{not json");
  s.d1.failMatching = null;
  let runs = 0;
  while (spent(s, ACCT) > 0 && runs < 100) runs++, await retryPendingRefunds(s.env).catch(() => {});
  assert(spent(s, ACCT) === 0 && s.pendingKeys().length === 6, "refunds that keep failing do not hold back the others");
}

console.log("\nthe cron runs it once an hour");
{
  const s = await makeServer();
  const queue = async (nonce: string) => {
    await debitBalance(s.d1.db, ACCT, 10n, nonce, "t");
    s.d1.failMatching = { sql: REFUND_BATCH, message: QUOTA };
    await refundOrQueue(s.env, { address: ACCT, priceMicro: 10n, tool: "t", nonce });
    s.d1.failMatching = null;
  };
  const tick = async (minute: number) => {
    await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.UTC(2027, 0, 1, 10, minute), noRetry() {} } as unknown as ScheduledController, s.env, ctx);
    await flush();
  };
  await queue("c1");
  await tick(5);
  assert(s.pendingKeys().length === 1, "not at :05");
  await tick(0);
  assert(s.pendingKeys().length === 0 && spent(s, ACCT) === 0, "at :00 it refunds");

  for (let i = 0; i < 12; i++) await queue(`m${i}`);
  const runs = [];
  for (let i = 0; i < 3; i++) runs.push(await retryPendingRefunds(s.env));
  assert(runs.map((x) => `${x.done}/${x.left}`).join() === "5/7,5/2,2/0" && spent(s, ACCT) === 0, "twelve pending: five per run, all refunded in three", runs);
}

console.log("\nPOST /upload");
{
  const upload = async (s: Server) => {
    const res = await worker.fetch(
      new Request("https://mcp.toolsnap.app/upload", { method: "POST", headers: { "content-type": "text/csv", "content-length": String(25 * 1024 * 1024 + 1), authorization: `Bearer ${KEY}` }, body: "a,b\n" }),
      s.env,
      ctx
    );
    await flush();
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const s = await makeServer();
  const ok = await upload(s);
  assert(ok.status === 200 && spent(s, ACCT) === 20_000, "charged $0.02", ok);
  fund(s.d1, ACCT, START);
  s.d1.failMatching = { sql: DEBIT_BATCH, message: LOST };
  const down = await upload(s);
  assert(down.status === 503 && down.body.charged === false && spent(s, ACCT) === 0, "D1 fails at the debit: 503 with charged false", down);
  s.d1.failWith = LOST;
  const dead = await upload(s);
  s.d1.failWith = null;
  assert(dead.status === 503 && dead.body.charged === false, "D1 down before it: the same", dead);
  s.d1.loseAnswer = { sql: DEBIT_BATCH, times: 1 };
  s.d1.failMatching = { sql: FENCE, message: LOST };
  const maybe = await upload(s);
  s.d1.failMatching = null;
  assert(maybe.status === 503 && maybe.body.charged === "unknown" && maybe.body.refund_pending === true && spent(s, ACCT) === 20_000, "D1 down just after charging: 503 with charged unknown", maybe);
  assert((await retryPendingRefunds(s.env)).done === 1 && spent(s, ACCT) === 0, "  the cron refunds it");
  s.setR2Fails(true);
  const failed = await upload(s);
  assert(failed.status === 500 && failed.body.refunded === true && spent(s, ACCT) === 0, "R2 fails: refunded, and it says so", failed);
  assert(new Set(ledgerOf(s.d1, ACCT).slice(-2).map((l) => l.nonce)).size === 1, "  the refund is of that debit");
  s.d1.failMatching = { sql: REFUND_BATCH, message: LOST };
  const owed = await upload(s);
  s.d1.failMatching = null;
  assert(owed.status === 500 && owed.body.refunded === false && owed.body.refund_pending === true && owed.body.charged_usdc === "0.020000" && spent(s, ACCT) === 20_000, "R2 fails and D1 refuses the refund: pending", owed);
  assert((await retryPendingRefunds(s.env)).done === 1 && spent(s, ACCT) === 0, "  the cron refunds it");
}

console.log("\nmedia_job");
{
  const s = await makeServer();
  const submit = async () => (JSON.parse(text(await call(s, "api_key"))) as { job_id: string }).job_id;
  const poll = async (job_id: string) => JSON.parse(text(await call(s, "api_key", "media_job", { job_id }))) as Record<string, any>;
  const status = (id: string) => rows<{ status: string }>(s.d1, "SELECT status FROM media_jobs WHERE job_id = ?", id)[0].status;

  const a = await submit();
  falStatus = 404;
  s.d1.failMatching = { sql: REFUND_BATCH, message: QUOTA };
  const r1 = await poll(a);
  assert(r1.status === "failed" && r1.refunded === false && r1.refund_pending === true && spent(s, ACCT) > 0, "the render fails and D1 refuses the refund: failed, refund pending", r1);
  s.d1.failMatching = null;
  assert((await retryPendingRefunds(s.env)).done === 1 && spent(s, ACCT) === 0 && status(a) === "refunded", "  the cron refunds it and marks the job");
  const r2 = await poll(a);
  assert(r2.status === "refunded" && ledgerOf(s.d1, ACCT).length === 2, "  and polling it again pays nothing more", r2);

  falStatus = 200;
  const b = await submit();
  // Marked as failed, and the Worker stopped before the refund.
  s.d1.sqlite.prepare("UPDATE media_jobs SET status = 'failed', error = 'x' WHERE job_id = ?").run(b);
  const polls = await Promise.all([poll(b), poll(b), poll(b)]);
  assert(polls.every((p) => p.status === "refunded") && spent(s, ACCT) === 0 && ledgerOf(s.d1, ACCT).length === 4 && status(b) === "refunded", "a failed job that never got its refund gets it on the next poll, once", polls);

  const c = await submit();
  falStatus = 404;
  s.d1.failMatching = { sql: /SET status = 'refunded'/, message: LOST };
  const r3 = await poll(c);
  s.d1.failMatching = null;
  assert(r3.status === "refunded" && spent(s, ACCT) === 0 && status(c) === "failed", "refunded but not marked: it says refunded", r3);
  const r4 = await poll(c);
  assert(r4.status === "refunded" && status(c) === "refunded" && ledgerOf(s.d1, ACCT).length === 6, "  the next poll marks it without paying twice", r4);
  falStatus = 200;
}

console.log("\nthe client hangs up");
for (const rail of RAILS) {
  // Whatever happens to the response, the platform keeps what is in waitUntil.
  const s = await makeServer();
  let release = () => {};
  falHold = new Promise((r) => (release = r));
  falFails = true;
  falCalls = 0;
  waits = [];
  void call(s, rail).catch(() => {});
  while (falCalls === 0) await new Promise((r) => setTimeout(r, 2));
  const kept = Promise.allSettled([...waits]);
  assert(spent(s, addressOf(rail)) > 0 && (await Promise.race([kept.then(() => "done"), new Promise((r) => setTimeout(() => r("running"), 20))])) === "running", `${rail}: charged, the tool running, and the call is held open`);
  release();
  await kept;
  assert(spent(s, addressOf(rail)) === 0, "  the tool fails and the refund is written before it is let go");
  falHold = null;
  falFails = false;
}
{
  const s = await makeServer();
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  (s.env as any).SCREENSHOTS_BUCKET = { put: async () => { await held; throw new Error("client disconnected"); } };
  waits = [];
  void Promise.resolve(worker.fetch(new Request("https://mcp.toolsnap.app/upload", { method: "POST", headers: { "content-type": "text/csv", "content-length": String(25 * 1024 * 1024 + 1), authorization: `Bearer ${KEY}` }, body: "a,b\n" }), s.env, ctx)).catch(() => {});
  while (spent(s, ACCT) === 0) await new Promise((r) => setTimeout(r, 2));
  await new Promise((r) => setTimeout(r, 5));
  const kept = Promise.allSettled([...waits]);
  release();
  await kept;
  assert(spent(s, ACCT) === 0, "an upload cut halfway: refunded before it is let go");
}
{
  const s = await makeServer();
  waits = [];
  const res = worker.fetch(new Request("https://mcp.toolsnap.app/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "screenshot_url", arguments: { url: "https://example.com" }, _meta: { "x402/payment": { x: 1 } } } }) }), s.env, ctx);
  // What holds a call open is a promise of its JSON-RPC response.
  const held = async () => (await Promise.all(waits.splice(0))).some((v) => typeof v === "object" && v !== null && "jsonrpc" in v);
  await res;
  assert(!(await held()), "a call paid on-chain is not held: nothing changes there");
  await worker.fetch(new Request("https://mcp.toolsnap.app/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "screenshot_url", arguments: {}, _meta: { "x402/payment": { x: 1 } } } }) }), s.env, ctx);
  assert(await held(), "with an API key it is, whatever else it carries: the balance pays");
  for (const rail of ["oauth", "prepaid"] as const) {
    for (const extra of [null, { x: 1 }]) {
      const seen: Promise<unknown>[] = [];
      const own = { waitUntil: (p: Promise<unknown>) => void seen.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
      const _meta = { "x402/payment": extra, ...(rail === "prepaid" ? { "x402/prepaid-spend": await signSpend("video_generate", 1_000_000n) } : {}) };
      const was = spent(s, addressOf(rail));
      await worker.fetch(new Request("https://mcp.toolsnap.app/mcp", { method: "POST", headers: { "content-type": "application/json", ...(rail === "oauth" ? { authorization: `Bearer ${TOKEN}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "video_generate", arguments: { prompt: "x" }, _meta } }) }), s.env, own);
      const responses = (await Promise.all(seen)).filter((v) => typeof v === "object" && v !== null && "jsonrpc" in v);
      assert(responses.length === 1 && spent(s, addressOf(rail)) > was, `${rail} with x402/payment ${JSON.stringify(extra)}: the balance pays, and it is held`);
    }
  }
}

console.log("\none signature, one nonce");
{
  const d1 = makeSqliteD1();
  fund(d1, WALLET, 100);
  // Starts and ends in 0: without one of them (the first since viem 2.58, the
  // final before) it recovers the same signer.
  const nonce = `0x0a${"ab".repeat(30)}c0` as const;
  const message = { address: wallet.address, tool: "t", maxAmount: 10n, nonce, validBefore: BigInt(Math.floor(Date.now() / 1000) + 300) };
  const signature = await wallet.signTypedData({
    domain: { name: "ToolSnap Prepaid", version: "1", chainId: 8453 },
    types: { SpendAuthorization: [{ name: "address", type: "address" }, { name: "tool", type: "string" }, { name: "maxAmount", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "validBefore", type: "uint256" }] },
    primaryType: "SpendAuthorization",
    message,
  });
  const spend = async (n: string) => {
    const v = await verifySpendAuthorization({ authorization: { ...message, nonce: n, maxAmount: "10", validBefore: String(message.validBefore) }, signature }, "t", 10n);
    if (!v.ok) return v.reason!;
    const r = await debitBalance(d1.db, v.payer!, 10n, v.nonce!, "t");
    return r.ok ? "charged" : r.reason!;
  };
  const got = [await spend(nonce), await spend(nonce.slice(0, -1)), await spend(`0x${nonce.slice(3)}`), await spend(`${nonce} `), await spend(nonce.toUpperCase().replace("0X", "0x")), await spend(nonce)];
  assert(got[0] === "charged" && got.slice(1, 4).every((r) => /Invalid nonce/.test(r)) && got[4] === "replay" && got[5] === "replay" && account(d1, WALLET).balance_micro === 90, "written in six ways, it charges once", got);
}

// --- random run ----------------------------------------------------------------
console.log("\nrandom failures: charged if and only if it ran");
let queuedInAll = 0;
await Promise.all([1, 2, 3, 4].map(async (seed) => {
  let x = seed * 2654435761;
  const rnd = () => ((x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) | 0) >>> 0) / 2 ** 32;
  const s = await makeServer();
  const CALLS = 400;
  const PRICE = 7n;
  const accounts = ["acct:r1", "acct:r2", "acct:r3"];
  for (const addr of accounts) fund(s.d1, addr, 600); // for ~85 of its ~133 calls
  const late: Promise<unknown>[] = [];
  let healthy = false;
  const counts = { early: 0, lost: 0, late: 0 };
  // Any read or batch can fail before D1 sees it, after it commits, or arrive
  // late, and the error text does not tell which.
  const LOST = { toString: () => (rnd() < 0.5 ? RESET_7500 : "D1_ERROR: Network connection lost.") } as unknown as string;
  const flaky = {
    prepare: (sql: string) => {
      const wrap = (st: any): any => ({ ...st, bind: (...a: unknown[]) => wrap(st.bind(...a)), first: async () => { if (!healthy && rnd() < 0.05) throw new Error(String(LOST)); return st.first(); } });
      return wrap(s.d1.db.prepare(sql));
    },
    batch: async (stmts: D1PreparedStatement[]) => {
      await new Promise((r) => setTimeout(r, rnd() * 3));
      const dice = healthy ? 1 : rnd();
      if (dice < 0.12) { counts.early++; throw new Error(String(LOST)); }
      if (dice < 0.24) { counts.lost++; await s.d1.db.batch(stmts); throw new Error(String(LOST)); }
      if (dice < 0.36) {
        counts.late++;
        late.push(new Promise((r) => setTimeout(r, rnd() * 700)).then(() => s.d1.db.batch(stmts)).catch(() => {}));
        throw new Error(String(LOST));
      }
      return s.d1.db.batch(stmts);
    },
  } as unknown as D1Database;
  const env = { ...s.env, PREPAID_DB: flaky } as Env;
  // What the tool did, by nonce: a debit that came back ok ran it; some runs fail and are refunded.
  const kept = new Map<string, number>();
  const nonces: string[] = [];
  await Promise.all(
    Array.from({ length: CALLS }, async (_, i) => {
      const addr = accounts[i % accounts.length];
      const nonce = i > 10 && rnd() < 0.2 ? nonces[Math.floor(rnd() * nonces.length)] : `r${i}`;
      nonces.push(nonce);
      await new Promise((r) => setTimeout(r, rnd() * 300));
      const r = await debitOrQueue(env, addr, PRICE, nonce, "t").catch(() => null);
      if (!r?.ok) return;
      if (rnd() < 0.3) await refundOrQueue(env, { address: addr, priceMicro: PRICE, tool: "t", nonce });
      else kept.set(nonce, (kept.get(nonce) ?? 0) + 1);
    })
  );
  const queued = s.pendingKeys().length;
  queuedInAll += queued;
  // Half the queue is settled while D1 still fails and old writes still land.
  await retryPendingRefunds(env);
  await Promise.all(late);
  healthy = true;
  while ((await retryPendingRefunds(env)).left > 0);
  const net = new Map(rows<{ nonce: string; n: number }>(s.d1, "SELECT nonce, SUM(amount_micro) AS n FROM ledger GROUP BY nonce").map((r) => [r.nonce, r.n]));
  const wrong = [...new Set(nonces)].filter((n) => (net.get(n) ?? 0) !== -Number(PRICE) * (kept.get(n) ?? 0));
  assert(wrong.length === 0 && [...kept.values()].every((n) => n === 1), `seed ${seed}: ${CALLS} calls, ${kept.size} ran, each charged once, the rest nothing (${counts.early} failed before, ${counts.lost} after, ${counts.late} late, ${queued} queued)`, wrong.slice(0, 5));
  const books = accounts.every((addr) => {
    const l = ledgerOf(s.d1, addr);
    const a = account(s.d1, addr);
    let running = 600;
    return a.balance_micro >= 0 && l.every((r) => (running += r.amount_micro) === r.balance_after) && running === a.balance_micro && a.total_spent_micro === 600 - running;
  });
  assert(books && s.pendingKeys().length === 0, "  the ledger explains every balance row by row, and the queue is empty");
}));
assert(queuedInAll > 0, `${queuedInAll} refunds went through the queue`);

console.log(failures === 0 ? "\nAll atomic-charge tests passed" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
