/**
 * A paid Polar order is credited exactly once, whatever D1 does (2026-12-22).
 *
 * Before the fix, creditOrder wrote polar_orders first and the balance and the
 * ledger afterwards, on their own, took any D1 error for "already credited",
 * and the route answered 200 when the credit failed. A D1 failure in between
 * left the order marked, the balance untouched and nobody to retry it: the
 * customer had paid for nothing.
 *
 * Everything goes through the real POST /webhooks/polar with signed bodies,
 * against a real in-memory SQLite with the repo's migrations. Two kinds of
 * failure: a statement SQLite itself refuses halfway through the transaction
 * (a trigger, so the rollback is SQLite's), and D1 not answering. SQLite's own
 * errors are reworded as D1 words them (checked against workerd's D1).
 *
 * Run: npx tsx test/polar-credit.ts
 */
import "./_support/text-modules.js";
import { createHmac, randomUUID } from "node:crypto";
import { makeSqliteD1, type SqliteD1 } from "./_support/sqlite-d1.js";
import type { Env } from "../src/index.js";

const { default: worker } = await import("../src/index.js");

let failures = 0;
function assert(cond: boolean, msg: string, detail: unknown = ""): void {
  if (cond) console.log(`  OK   ${msg}`);
  else {
    const extra = typeof detail === "string" ? detail : JSON.stringify(detail);
    console.error(`  FAIL ${msg}${extra ? ` | ${extra}` : ""}`);
    failures++;
  }
}

const SECRET = "whsec_test_only_secret";
const NETWORK_LOST = "D1_ERROR: Network connection lost.";
const QUOTA = "D1_ERROR: D1 DB reached its daily read limit: SQLITE_ERROR (code 7500)";
const EMAIL = "Buyer@Example.com";

const realFetch = globalThis.fetch;
let telegram: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input).startsWith("https://api.telegram.org/")) {
    telegram.push(JSON.parse(String(init?.body)).text);
    return new Response("{}", { status: 200 });
  }
  throw new Error(`unexpected fetch ${String(input)}`);
}) as typeof fetch;
console.error = ((orig) => (...a: unknown[]) => {
  // The route logs its failures as JSON; only this file's own FAIL lines matter.
  if (String(a[0]).startsWith("  FAIL")) orig(...a);
})(console.error);

interface World {
  d1: SqliteD1;
  env: Env;
  /** Seconds each alert key is throttled for. */
  ttls: Map<string, number>;
  /** Everything handed to ctx.waitUntil so far. */
  pending: Promise<unknown>[];
  deliver(order: OrderInput): Promise<{ status: number; body: Record<string, unknown>; eventId: string }>;
  one<T = number>(sql: string, ...args: (string | number)[]): T;
}
interface OrderInput {
  id: string;
  /** Replaces the whole `data` of the event. */
  data?: unknown;
  cents?: number;
  email?: string | null;
  accountId?: string;
  type?: string;
  secret?: string;
  /** Do not wait for the work left in ctx.waitUntil. */
  leavePending?: boolean;
}

function makeWorld(): World {
  const d1 = makeSqliteD1();
  const batch = d1.db.batch.bind(d1.db);
  d1.db.batch = (async (stmts: D1PreparedStatement[]) => {
    try {
      return await batch(stmts);
    } catch (err) {
      const text = (err as Error).message;
      throw /^UNIQUE constraint/.test(text)
        ? new Error(`D1_ERROR: ${text}: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)`)
        : err;
    }
  }) as typeof d1.db.batch;
  const kvStore = new Map<string, string>();
  const ttls = new Map<string, number>();
  const pending: Promise<unknown>[] = [];
  const env = {
    X402_NONCES: {
      get: async (k: string) => kvStore.get(k) ?? null,
      put: async (k: string, v: string, o?: { expirationTtl?: number }) => {
        kvStore.set(k, v);
        ttls.set(k, o?.expirationTtl ?? Infinity);
      },
      delete: async (k: string) => void kvStore.delete(k),
      list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    },
    PREPAID_DB: d1.db,
    ABUSE_RL: { limit: async () => ({ success: true }) },
    FREE_FETCH_RL: { limit: async () => ({ success: true }) },
    POLAR_WEBHOOK_SECRET: SECRET,
    X402_NETWORK: "eip155:8453",
    X402_PRICE_USDC: "0.02",
    X402_PREPAID_PRICE_USDC: "0.01",
    X402_MIN_DEPOSIT_USDC: "0.50",
    TELEGRAM_BOT_TOKEN: "t",
    TELEGRAM_CHAT_ID: "c",
  } as unknown as Env;
  telegram = [];
  return {
    d1,
    env,
    ttls,
    pending,
    async deliver(o) {
      const raw = JSON.stringify({
        type: o.type ?? "order.paid",
        data:
          "data" in o
            ? o.data
            : {
                id: o.id,
                total_amount: o.cents ?? 500,
                metadata: o.accountId ? { account_id: o.accountId } : {},
                customer: o.email === null ? {} : { email: o.email ?? EMAIL },
              },
      });
      const id = randomUUID();
      const ts = Math.floor(Date.now() / 1000);
      const sig = createHmac("sha256", Buffer.from(o.secret ?? SECRET, "utf8")).update(`${id}.${ts}.${raw}`).digest("base64");
      const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
      const res = await worker.fetch(
        new Request("https://mcp.toolsnap.app/webhooks/polar", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "webhook-id": id,
            "webhook-timestamp": String(ts),
            "webhook-signature": `v1,${sig}`,
          },
          body: raw,
        }),
        env,
        ctx
      );
      if (!o.leavePending) await Promise.allSettled(pending);
      return { status: res.status, body: (await res.json()) as Record<string, unknown>, eventId: id };
    },
    one<T>(sql: string, ...args: (string | number)[]): T {
      return Object.values(d1.sqlite.prepare(sql).get(...args) as object)[0] as T;
    },
  };
}

/** What the money tables hold for one order and in total. */
function money(w: World, orderId: string) {
  return {
    order: w.one("SELECT COUNT(*) FROM polar_orders WHERE order_id = ?", orderId),
    ledger: w.one("SELECT COUNT(*) FROM ledger WHERE tx_hash = ? AND nonce = ? AND kind = 'deposit'", `polar:${orderId}`, orderId),
    balance: w.one("SELECT COALESCE(SUM(balance_micro), 0) FROM balances"),
    deposited: w.one("SELECT COALESCE(SUM(total_deposited_micro), 0) FROM balances"),
  };
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const NOTHING = { order: 0, ledger: 0, balance: 0, deposited: 0 };
const FIVE = { order: 1, ledger: 1, balance: 5_000_000, deposited: 5_000_000 };
/** Purchases the panel would count (analytics/queries.ts leaves replays out). */
const revenue = (w: World) => w.one("SELECT COALESCE(SUM(revenue_usdc), 0) FROM analytics_events");
const sales = (w: World) =>
  w.one("SELECT COUNT(*) FROM analytics_events WHERE payment_type = 'fiat_deposit_success' AND (detail IS NULL OR detail NOT LIKE 'replay%')");

console.log("=== Polar credit: exactly once, whatever D1 does ===");

console.log("\nnormal purchase and normal replay");
{
  const w = makeWorld();
  const r = await w.deliver({ id: "ord-1" });
  assert(r.status === 200 && r.body.credited === true, "first delivery: 200, credited", r);
  assert(same(money(w, "ord-1"), FIVE), "order, balance and ledger written", money(w, "ord-1"));
  assert(telegram.filter((t) => t.includes("compra de créditos")).length === 1, "one purchase message", telegram);

  const again = await w.deliver({ id: "ord-1" });
  assert(again.status === 200 && again.body.credited === false, "replay: 200, not credited again", again);
  assert(same(money(w, "ord-1"), FIVE), "replay changes nothing", money(w, "ord-1"));
  assert(sales(w) === 1 && revenue(w) === 5 && telegram.length === 1, "replay is not a second sale", { sales: sales(w), telegram });

  await w.deliver({ id: "ord-2", cents: 1000 });
  assert(
    same(money(w, "ord-2"), { order: 1, ledger: 1, balance: 15_000_000, deposited: 15_000_000 }),
    "a second order adds up on the same account",
    money(w, "ord-2")
  );
  assert(w.one("SELECT COUNT(*) FROM accounts") === 1, "one account for the email");
  const account = w.one<string>("SELECT account_id FROM accounts WHERE email = 'buyer@example.com'");
  const order = { ...w.d1.sqlite.prepare("SELECT account_id, amount_micro FROM polar_orders WHERE order_id = 'ord-2'").get() };
  assert(same(order, { account_id: account, amount_micro: 10_000_000 }), "the order row holds its account and amount", order);
  const entry = { ...w.d1.sqlite.prepare("SELECT address, amount_micro, balance_after FROM ledger WHERE nonce = 'ord-2'").get() };
  assert(
    same(entry, { address: `acct:${account}`, amount_micro: 10_000_000, balance_after: 15_000_000 }),
    "the ledger row holds the address, the amount and the balance right after it",
    entry
  );
}

console.log("\nSQLite refuses one statement of the transaction");
for (const table of ["polar_orders", "balances", "ledger"]) {
  const w = makeWorld();
  w.d1.sqlite.exec(`CREATE TRIGGER boom AFTER INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'D1_ERROR: injected'); END`);
  const r = await w.deliver({ id: "ord-1" });
  assert(r.status === 503, `${table}: 503, so Polar retries`, r);
  assert(same(money(w, "ord-1"), NOTHING), `${table}: nothing left behind`, money(w, "ord-1"));
  assert(sales(w) === 0, `${table}: not recorded as a sale or a replay`);
  w.d1.sqlite.exec("DROP TRIGGER boom");
  const retry = await w.deliver({ id: "ord-1" });
  assert(retry.status === 200 && retry.body.credited === true, `${table}: the retry credits`, retry);
  assert(same(money(w, "ord-1"), FIVE) && sales(w) === 1, `${table}: exactly once`, money(w, "ord-1"));
}
{
  // Same, with money already in the account: the upsert takes its UPDATE branch.
  const w = makeWorld();
  await w.deliver({ id: "ord-0" });
  w.d1.sqlite.exec("CREATE TRIGGER boom AFTER INSERT ON ledger BEGIN SELECT RAISE(ABORT, 'D1_ERROR: injected'); END");
  const r = await w.deliver({ id: "ord-1" });
  assert(r.status === 503 && money(w, "ord-1").balance === 5_000_000, "existing balance: rolled back to what it was", money(w, "ord-1"));
  w.d1.sqlite.exec("DROP TRIGGER boom");
  await w.deliver({ id: "ord-1" });
  assert(money(w, "ord-1").balance === 10_000_000, "existing balance: the retry adds it once", money(w, "ord-1"));
}

console.log("\nD1 does not answer one query");
for (const [what, sql] of [
  ["order", /INTO polar_orders/],
  ["balance", /INTO balances/],
  ["ledger", /INTO ledger/],
  ["account by email", /SELECT account_id FROM accounts/],
  ["new account", /INTO accounts/],
] as const) {
  const w = makeWorld();
  w.d1.failMatching = { sql, message: NETWORK_LOST };
  const r = await w.deliver({ id: "ord-1" });
  assert(r.status === 503 && same(money(w, "ord-1"), NOTHING), `${what}: 503 and nothing written`, { r, m: money(w, "ord-1") });
  w.d1.failMatching = null;
  const retry = await w.deliver({ id: "ord-1" });
  assert(retry.body.credited === true && same(money(w, "ord-1"), FIVE), `${what}: the retry credits once`, retry);
}
{
  const w = makeWorld();
  w.d1.sqlite.exec("INSERT INTO accounts (account_id, email, created_at) VALUES ('ACC-meta', 'other@example.com', 0)");
  w.d1.failMatching = { sql: /SELECT 1 FROM accounts/, message: NETWORK_LOST };
  const r = await w.deliver({ id: "ord-1", accountId: "ACC-meta" });
  assert(r.status === 503 && same(money(w, "ord-1"), NOTHING), "account in metadata: 503, not credited to the email's account instead", r);
  w.d1.failMatching = null;
  await w.deliver({ id: "ord-1", accountId: "ACC-meta" });
  assert(
    w.one("SELECT COALESCE(SUM(balance_micro), 0) FROM balances WHERE address = 'acct:acc-meta'") === 5_000_000,
    "account in metadata: the retry credits that account, in lowercase as balances are read"
  );
}

console.log("\nD1 down for several deliveries");
{
  const w = makeWorld();
  w.d1.failWith = QUOTA;
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await w.deliver({ id: "ord-1" })).status);
  assert(statuses.every((s) => s === 503), "every delivery answers 503", statuses);
  w.d1.failWith = null;
  const r = await w.deliver({ id: "ord-1" });
  assert(r.body.credited === true && same(money(w, "ord-1"), FIVE), "credited once when D1 is back", r);
}
{
  const w = makeWorld();
  await w.deliver({ id: "ord-1" });
  w.d1.failMatching = { sql: /polar_orders/, message: NETWORK_LOST };
  const r = await w.deliver({ id: "ord-1" });
  assert(r.status === 503, "replay with D1 failing: 503, it does not guess", r);
  assert(same(money(w, "ord-1"), FIVE), "and the money does not move", money(w, "ord-1"));
}

console.log("\nD1 commits and the answer is lost");
{
  const w = makeWorld();
  w.d1.loseAnswer = { sql: /INTO polar_orders/, times: 1 };
  const r = await w.deliver({ id: "ord-1" });
  assert(r.status === 200 && r.body.credited === true, "found credited: 200", r);
  assert(same(money(w, "ord-1"), FIVE) && sales(w) === 1, "credited once and recorded as a sale", money(w, "ord-1"));
  const again = await w.deliver({ id: "ord-1" });
  assert(again.body.credited === false && same(money(w, "ord-1"), FIVE), "a redelivery changes nothing", again);
}
{
  const w = makeWorld();
  w.d1.loseAnswer = { sql: /INTO polar_orders/, times: 1 };
  w.d1.failMatching = { sql: /SELECT credited_at FROM polar_orders/, message: NETWORK_LOST };
  const r = await w.deliver({ id: "ord-1" });
  assert(r.status === 503, "and D1 cannot say if it is credited: 503", r);
  w.d1.failMatching = null;
  const again = await w.deliver({ id: "ord-1" });
  assert(again.status === 200 && same(money(w, "ord-1"), FIVE), "the retry finds it credited, once", { again, m: money(w, "ord-1") });
}
{
  // A replay whose batch never reaches D1, of an order credited a minute ago.
  const w = makeWorld();
  await w.deliver({ id: "ord-1" });
  w.d1.sqlite.exec("UPDATE polar_orders SET credited_at = credited_at - 60");
  w.d1.failMatching = { sql: /INTO polar_orders/, message: NETWORK_LOST };
  const r = await w.deliver({ id: "ord-1" });
  assert(r.status === 200 && r.body.credited === false, "a replay that never reached D1 is still a replay", r);
  assert(sales(w) === 1 && revenue(w) === 5, "and not a second sale", { sales: sales(w), revenue: revenue(w) });
}

console.log("\nD1 takes longer than Polar waits");
{
  const w = makeWorld();
  let release = () => {};
  const slow = new Promise<void>((resolve) => (release = resolve));
  let reached = () => {};
  const inBatch = new Promise<void>((resolve) => (reached = resolve));
  const batch = w.d1.db.batch;
  w.d1.db.batch = (async (stmts: D1PreparedStatement[]) => {
    reached();
    await slow;
    return batch(stmts);
  }) as typeof batch;
  const delivery = w.deliver({ id: "ord-1" });
  await inBatch;
  assert(w.pending.length === 1, "the credit is in waitUntil before D1 answers, so a hang-up does not stop it", w.pending.length);
  release();
  await Promise.all(w.pending);
  assert(same(money(w, "ord-1"), FIVE), "and it is credited", money(w, "ord-1"));
  const r = await delivery;
  assert(r.status === 200 && telegram.length === 1, "answered in time: 200 and no false alarm", { r, telegram });
}
{
  // The 8 s of the route pass in 20 ms here.
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => realSetTimeout(fn, ms === 8000 ? 20 : ms)) as typeof setTimeout;
  const w = makeWorld();
  let release = () => {};
  const hung = new Promise<void>((resolve) => (release = resolve));
  const batch = w.d1.db.batch;
  w.d1.db.batch = (async (stmts: D1PreparedStatement[]) => {
    await hung;
    return batch(stmts);
  }) as typeof batch;
  const r = await w.deliver({ id: "ord-1", leavePending: true });
  assert(r.status === 503, "no answer from D1: 503 before Polar hangs up", r);
  await new Promise((resolve) => realSetTimeout(resolve, 20));
  assert(telegram.length === 1 && telegram[0].includes("no answer from D1 in 8 s"), "and an alert, without waiting for how it ends", telegram);
  release();
  await Promise.all(w.pending);
  assert(same(money(w, "ord-1"), FIVE) && sales(w) === 1, "if D1 ends up answering, it is credited and recorded", money(w, "ord-1"));
  w.d1.db.batch = batch;
  const again = await w.deliver({ id: "ord-1" });
  assert(again.status === 200 && same(money(w, "ord-1"), FIVE), "and Polar's retry changes nothing", again);
  const quick = makeWorld();
  await quick.deliver({ id: "ord-1" });
  await new Promise((resolve) => realSetTimeout(resolve, 60));
  assert(telegram.length === 1 && telegram[0].includes("compra de créditos"), "an order credited in time raises no alarm later", telegram);
  globalThis.setTimeout = realSetTimeout;
}

console.log("\nseveral deliveries at once");
for (const n of [2, 8]) {
  const w = makeWorld();
  const rs = await Promise.all(Array.from({ length: n }, () => w.deliver({ id: "ord-1" })));
  assert(rs.every((r) => r.status === 200), `${n} copies of one order: all 200`, rs);
  assert(rs.filter((r) => r.body.credited === true).length === 1, `${n} copies: one credits`, rs);
  assert(same(money(w, "ord-1"), FIVE) && sales(w) === 1, `${n} copies: the money goes in once`, money(w, "ord-1"));
}
{
  const w = makeWorld();
  const rs = await Promise.all([w.deliver({ id: "ord-1" }), w.deliver({ id: "ord-2", cents: 1000 })]);
  assert(rs.every((r) => r.body.credited === true), "two orders of a new customer: both credited", rs);
  assert(w.one("SELECT COUNT(*) FROM accounts") === 1 && money(w, "ord-1").balance === 15_000_000, "on the same account, added up", money(w, "ord-1"));
}

{
  // Another delivery creates the account between this one's SELECT and INSERT.
  const w = makeWorld();
  const prepare = w.d1.db.prepare.bind(w.d1.db);
  w.d1.db.prepare = ((sql: string) => {
    if (sql.startsWith("INSERT INTO accounts")) {
      w.d1.sqlite.exec("INSERT OR IGNORE INTO accounts (account_id, email, created_at) VALUES ('winner', 'buyer@example.com', 0)");
    }
    return prepare(sql);
  }) as typeof prepare;
  const r = await w.deliver({ id: "ord-1" });
  assert(
    r.body.credited === true && w.one("SELECT COALESCE(SUM(balance_micro), 0) FROM balances WHERE address = 'acct:winner'") === 5_000_000,
    "an account created meanwhile for the same email: credited there",
    r
  );
}

console.log("\nwhat is credited, and to whom");
{
  const w = makeWorld();
  await w.deliver({ id: "ord-1", data: { id: "ord-1", total_amount: 605, net_amount: 500, amount: 500, tax_amount: 105, customer: { email: EMAIL } } });
  assert(money(w, "ord-1").balance === 6_050_000, "the total paid, taxes included", money(w, "ord-1"));
}
{
  const w = makeWorld();
  const r = await w.deliver({ id: "ord-1", accountId: "gone" });
  const owner = w.one<string>("SELECT a.email FROM balances b JOIN accounts a ON b.address = 'acct:' || a.account_id");
  assert(r.body.credited === true && owner === "buyer@example.com", "unknown account in metadata: to the account of the email", { r, owner });
}

console.log("\nwhat is retried and what is not");
{
  const w = makeWorld();
  const orphan = await w.deliver({ id: "ord-1", email: null });
  assert(orphan.status === 503 && same(money(w, "ord-1"), NOTHING), "paid order with no account or email: 503, visible as failed in Polar", orphan);
  telegram = [];
  const free = await w.deliver({ id: "ord-2", cents: 0 });
  assert(free.status === 200 && same(money(w, "ord-2"), NOTHING) && telegram.length === 0, "zero amount: 200, nothing to credit, no alert", free);
  for (const [what, data] of [
    ["no order id", { total_amount: 500, customer: { email: EMAIL } }],
    ["no amount", { id: "ord-5", customer: { email: EMAIL } }],
    ["unreadable amount", { id: "ord-5", total_amount: { value: 500 }, customer: { email: EMAIL } }],
    ["empty amount", { id: "ord-5", total_amount: "", customer: { email: EMAIL } }],
    ["negative amount", { id: "ord-5", total_amount: -500, customer: { email: EMAIL } }],
    ["no data", null],
  ] as const) {
    const bad = makeWorld();
    const r = await bad.deliver({ id: "ord-5", data });
    assert(r.status === 503 && same(money(bad, "ord-5"), NOTHING), `order.paid with ${what}: 503`, r);
    assert(telegram.length === 1 && telegram[0].includes("malformed order.paid"), `order.paid with ${what}: alerted`, telegram);
  }
  const other = await w.deliver({ id: "ord-3", type: "order.created" });
  assert(other.status === 200 && same(money(w, "ord-3"), NOTHING), "another event type: 200, ignored", other);
  const forged = await w.deliver({ id: "ord-4", secret: "whsec_wrong" });
  assert(forged.status === 401 && same(money(w, "ord-4"), NOTHING), "bad signature: 401", forged);
}

console.log("\nthe alert");
{
  const w = makeWorld();
  w.d1.failWith = QUOTA;
  const { eventId } = await w.deliver({ id: "ord-1" });
  await w.deliver({ id: "ord-1" });
  await w.deliver({ id: "ord-2" });
  assert(telegram.length === 2, "one per order, not one per delivery", telegram);
  assert(w.ttls.get("alert:err:fiat_deposit_failed:ord-1") === 1800, "then quiet for 30 minutes", [...w.ttls]);
  assert(telegram[0]?.includes("ord-1") && telegram[1]?.includes("ord-2"), "each names its order", telegram);
  assert(telegram[0]?.includes(eventId), "with Polar's event id, the one its dashboard can search", telegram);
  assert(telegram.every((t) => /Redeliver/.test(t)), "and says what to do if it does not fix itself", telegram);
}
{
  const w = makeWorld();
  w.d1.failMatching = { sql: /INTO accounts/, message: NETWORK_LOST };
  await w.deliver({ id: "ord-1" });
  assert(telegram.length === 1 && telegram[0].includes(NETWORK_LOST), "carries D1's own error", telegram);
  assert(!telegram[0]?.toLowerCase().includes("buyer@"), "and not the customer's email", telegram);
}
{
  const w = makeWorld();
  await w.deliver({ id: "ord-1", secret: "whsec_wrong" });
  w.d1.failWith = QUOTA;
  await w.deliver({ id: "ord-1" });
  assert(telegram.length === 2 && telegram[1].includes("ord-1"), "a bad signature just before does not silence it", telegram);
  assert(!/Redeliver/.test(telegram[0] ?? ""), "a bad signature gets no order advice", telegram);
}

globalThis.fetch = realFetch;
console.log(failures === 0 ? "\nAll Polar credit checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
