/**
 * Unit tests for src/alerts/d1-quota.ts: the warning before D1's daily row
 * limit (Workers Free, per account) runs out.
 *
 *  - one notice at 70 % and one at 90 %, each once per UTC day; straight past
 *    90 % is one notice, not two;
 *  - the account's whole usage is asked for, with no database filter;
 *  - no CUOTA_CF_TOKEN → no request at all;
 *  - an API failure (HTTP, GraphQL, network, odd payload) never repeats a
 *    notice nor pages "cron fallando"; blind for over an hour → told once;
 *  - Telegram down → retried; KV refusing the mark → nothing is sent;
 *  - the token never reaches a log, an error, KV or Telegram;
 *  - the 5-minute cron runs it at :00, :15, :30 and :45 only.
 *
 * Fake KV, captured fetch. No network.
 *
 * Run: npx tsx test/d1-quota.ts
 */
import "./_support/text-modules.js";
import { checkD1Quota, crossedThreshold, D1_DAILY_ROWS_READ_LIMIT, formatQuotaAlert, QUOTA_FAILING_KEY, quotaKey } from "../src/alerts/d1-quota.js";
import { MutedCronError, readCronStatuses } from "../src/alerts/cron-status.js";
import type { Env } from "../src/index.js";

const { default: worker } = await import("../src/index.js");

let passed = 0;
let failed = 0;
const say = console.log;
function assert(name: string, condition: boolean, detail: unknown = ""): void {
  say(`  ${condition ? "✓" : "✗"}  ${name}${condition || detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`);
  condition ? passed++ : failed++;
}

const MIN = 60_000;
const DAY = "2027-01-05";
const at = (hhmm: string, day = DAY): number => Date.parse(`${day}T${hhmm}:00Z`);
const pct = (p: number): number => (D1_DAILY_ROWS_READ_LIMIT * p) / 100;
const TOKEN = "cuota-secret-token-value";

/** Telegram's legacy Markdown: outside code spans a lone `_`, `*` or `[` is a 400. */
function parsesAsLegacyMarkdown(text: string): boolean {
  if ((text.match(/`/g) ?? []).length % 2 !== 0) return false;
  const outside = text.replace(/`[^`]*`/g, "");
  return !/[_\[]/.test(outside) && (outside.match(/\*/g) ?? []).length % 2 === 0;
}

const logged: string[] = [];
for (const level of ["log", "warn", "error"] as const) console[level] = (...a: unknown[]): void => void logged.push(a.map(String).join(" "));

type Api = number | (() => Response | Promise<Response>);
const usage = (rowsRead: number): Response => Response.json({ data: { viewer: { accounts: [{ d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead } }] }] } }, errors: null });

/** For the other tasks of the 5-minute cron: a database with nothing in it. */
const emptyDb = { prepare: () => ({ bind: () => emptyDb.prepare(), all: async () => ({ results: [] }), first: async () => null, run: async () => ({ meta: {} }) }) } as any;

function setup(token: string | undefined = TOKEN) {
  const store = new Map<string, string>();
  const s = {
    store,
    puts: [] as string[],
    failPut: false,
    telegramUp: true,
    api: 0 as Api,
    sent: [] as string[],
    requests: [] as Array<{ url: string; auth: string | null; body: { query: string; variables: Record<string, string> } }>,
    env: {} as Env,
    async pass(now: number): Promise<unknown> {
      return checkD1Quota(s.env, now).then(() => null, (err: unknown) => err);
    },
  };
  s.env = {
    X402_NONCES: {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => {
        if (s.failPut) throw new Error("KV put() limit exceeded for the day.");
        s.puts.push(k);
        store.set(k, v);
      },
      delete: async (k: string) => void store.delete(k),
      list: async () => ({ keys: [], list_complete: true }),
    },
    PREPAID_DB: emptyDb,
    CUOTA_CF_TOKEN: token,
    VIGIA_ACCOUNT_ID: "acc123",
    TELEGRAM_BOT_TOKEN: "tg-token",
    TELEGRAM_CHAT_ID: "42",
  } as unknown as Env;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // A real Request, so a bad header fails here exactly as it does in fetch.
    const req = new Request(input, init);
    if (req.url.startsWith("https://api.telegram.org/")) {
      const { text } = (await req.json()) as { text: string };
      if (!s.telegramUp) return new Response("{}", { status: 500 });
      if (!parsesAsLegacyMarkdown(text)) return new Response("{}", { status: 400 });
      s.sent.push(text);
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    if (req.url === "https://api.cloudflare.com/client/v4/graphql") {
      s.requests.push({ url: req.url, auth: req.headers.get("authorization"), body: (await req.json()) as never });
      return typeof s.api === "number" ? usage(s.api) : s.api();
    }
    throw new Error(`unexpected fetch ${req.url}`);
  }) as typeof fetch;
  return s;
}

say("\nthresholds");
assert("69.99 % is below, 70 % and 90 % count", [69.99, 70, 89.99, 90, 130].map((p) => crossedThreshold(pct(p))).join() === "0,70,70,90,90");

say("\none notice per threshold and day");
{
  const s = setup();
  s.api = pct(69.9);
  await s.pass(at("10:00"));
  assert("under 70 %: silent, nothing written", s.sent.length === 0 && s.puts.length === 0);
  const { body, auth } = s.requests[0]!;
  assert("asks for the day's total of the whole account, no database filter", body.variables.account === "acc123" && body.variables.day === DAY && !/databaseId/.test(body.query) && auth === `Bearer ${TOKEN}`, body);

  s.api = pct(74.4);
  await s.pass(at("20:40"));
  assert("70 %: one notice, orange, with the figures", s.sent.length === 1 && s.sent[0]!.startsWith("🟠 *D1 al 74 %") && s.sent[0]!.includes("3,72 de 5,00 millones") && s.sent[0]!.includes("3 h 20 min"), s.sent);
  for (const t of ["20:55", "21:10", "21:25"]) await s.pass(at(t));
  assert("later passes at the same level: silent", s.sent.length === 1);
  s.api = pct(91);
  for (const t of ["21:40", "21:55"]) await s.pass(at(t));
  assert("90 %: one more, red", s.sent.length === 2 && s.sent[1]!.startsWith("🔴 *D1 al 91 %"), s.sent);
  s.api = pct(88);
  await s.pass(at("22:10"));
  s.api = pct(104);
  await s.pass(at("22:25"));
  assert("a dip in the estimate and going over 100 %: silent", s.sent.length === 2);
  assert("two KV writes in the whole day", s.puts.length === 2, s.puts);

  s.api = () => Response.json({ data: { viewer: { accounts: [{ d1AnalyticsAdaptiveGroups: [] }] } } });
  assert("new day with no reads yet: fine, silent", (await s.pass(at("00:00", "2027-01-06"))) === null && s.sent.length === 2);
  s.api = pct(70);
  await s.pass(at("09:00", "2027-01-06"));
  assert("and it can warn again", s.sent.length === 3);
}
{
  const s = setup();
  s.api = pct(95);
  await s.pass(at("10:00"));
  await s.pass(at("10:15"));
  assert("straight past 90 %: a single notice", s.sent.length === 1 && s.sent[0]!.startsWith("🔴"), s.sent);
}
assert("over the limit, it says D1 may already be refusing", formatQuotaAlert(pct(101), 90, at("12:00")).includes("puede estar rechazando"));

say("\nwithout the secret");
for (const [name, token] of [["missing", undefined], ["blank", " \n"]] as const) {
  const s = setup(token);
  if (token === undefined) delete s.env.CUOTA_CF_TOKEN;
  s.api = pct(99);
  assert(`${name}: no request, no notice, no error`, (await s.pass(at("10:00"))) === null && s.requests.length === 0 && s.sent.length === 0 && s.puts.length === 0);
}

say("\nthe API fails");
const failures: Record<string, () => Response | Promise<Response>> = {
  "HTTP 500": () => new Response("oops", { status: 500 }),
  "HTTP 400 (bad token)": () => Response.json({ success: false, errors: [{ code: 9106, message: "Authentication failed" }] }, { status: 400 }),
  "GraphQL error in a 200": () => Response.json({ data: null, errors: [{ message: "Account not found" }] }),
  "GraphQL error beside an empty list": () => Response.json({ data: { viewer: { accounts: [{ d1AnalyticsAdaptiveGroups: [] }] } }, errors: [{ message: "limit exceeded" }] }),
  "no account in the answer": () => Response.json({ data: { viewer: { accounts: [] } }, errors: null }),
  "no figure in the answer": () => Response.json({ data: { viewer: { accounts: [{ d1AnalyticsAdaptiveGroups: [{ sum: {} }] }] } } }),
  "not JSON": () => new Response("<html>", { status: 200 }),
  "network down": () => Promise.reject(new TypeError("fetch failed")),
};
for (const [name, api] of Object.entries(failures)) {
  const s = setup();
  s.api = pct(75);
  await s.pass(at("10:00"));
  s.api = api;
  const err = await s.pass(at("10:15"));
  s.api = pct(76);
  const after = await s.pass(at("10:30"));
  assert(`${name}: known error, and the 70 % notice is not repeated after it`, err instanceof MutedCronError && after === null && s.sent.length === 1 && s.store.get(quotaKey(DAY)) === "70" && !s.store.has(QUOTA_FAILING_KEY), [String(err), s.sent]);
}
{
  const s = setup();
  s.api = failures["HTTP 400 (bad token)"]!;
  for (let m = 0; m <= 45; m += 15) await s.pass(at("10:00") + m * MIN);
  assert("blind for 45 min: silent", s.sent.length === 0);
  for (let m = 60; m <= 24 * 60; m += 15) await s.pass(at("10:00") + m * MIN);
  assert("blind for a day: told once, naming the secret", s.sent.length === 1 && s.sent[0]!.includes("sin datos") && s.sent[0]!.includes("CUOTA_CF_TOKEN") && s.sent[0]!.includes("HTTP 400"), s.sent);
  assert("two KV writes for the whole incident", s.puts.length === 2, s.puts);
  s.api = pct(10);
  await s.pass(at("11:00", "2027-01-06"));
  assert("back again: the incident is closed", !s.store.has(QUOTA_FAILING_KEY));
}

say("\nTelegram or KV fail");
{
  const s = setup();
  s.api = pct(72);
  s.telegramUp = false;
  await s.pass(at("10:00"));
  s.telegramUp = true;
  await s.pass(at("10:15"));
  await s.pass(at("10:30"));
  assert("Telegram down at 70 %: sent on the next pass, once", s.sent.length === 1);
  s.api = pct(92);
  s.telegramUp = false;
  await s.pass(at("10:45"));
  assert("Telegram down at 90 %: the 70 % mark stays", s.store.get(quotaKey(DAY)) === "70");
  s.telegramUp = true;
  await s.pass(at("11:00"));
  await s.pass(at("11:15"));
  assert("and the 90 % one goes out once", s.sent.length === 2);
}
{
  const s = setup();
  s.api = pct(72);
  s.failPut = true;
  await s.pass(at("10:00"));
  await s.pass(at("10:15"));
  assert("KV out of writes: no mark, so nothing is sent", s.sent.length === 0);
  s.failPut = false;
  await s.pass(at("10:30"));
  await s.pass(at("10:45"));
  assert("KV back: one notice", s.sent.length === 1);
}

say("\nthe token stays secret");
{
  // What fetch says of a token pasted with a line break inside: it quotes the whole header.
  const s = setup();
  s.api = () => Promise.reject(new TypeError(`Headers.append: "Bearer ${TOKEN}" is an invalid header value.`));
  const errors = [];
  for (let m = 0; m <= 90; m += 15) errors.push(String(await s.pass(at("10:00") + m * MIN)));
  assert("not in the error, KV or Telegram", errors.every((e) => e.includes("[token]") && !e.includes(TOKEN)) && !JSON.stringify([...s.store]).includes(TOKEN) && s.sent.length === 1 && !s.sent[0]!.includes(TOKEN), [errors[0], s.sent]);
  const ok = setup(`${TOKEN}\n`);
  ok.api = pct(1);
  await ok.pass(at("10:00"));
  assert("a trailing newline is trimmed", ok.requests[0]?.auth === `Bearer ${TOKEN}`);
}

say("\nthe 5-minute cron");
{
  const s = setup();
  s.api = failures["HTTP 500"]!;
  const tick = async (minute: number): Promise<void> => {
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void tasks.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
    await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.UTC(2027, 0, 5, 10, minute), noRetry() {} } as unknown as ScheduledController, s.env, ctx);
    await Promise.all(tasks);
  };
  const ran: number[] = [];
  for (let m = 0; m < 60; m += 5) {
    const before = s.requests.length;
    await tick(m);
    if (s.requests.length > before) ran.push(m);
  }
  assert("asks at :00, :15, :30 and :45 only", ran.join() === "0,15,30,45" && s.requests.length === 4, ran);
  assert("a failing API does not page \"cron fallando\"", !s.sent.some((t) => t.includes("d1-quota")), s.sent);
  const status = (await readCronStatuses(s.env.X402_NONCES)).find((c) => c.name === "d1-quota");
  assert("but the panel shows it, as a known failure", status?.muted === true && !!status.last_error?.includes("HTTP 500"), status);
  s.api = pct(3);
  await tick(0);
  const after = (await readCronStatuses(s.env.X402_NONCES)).find((c) => c.name === "d1-quota");
  assert("and clears it once it works", after?.last_error === null && after.last_ok_ts !== null, after);
}

assert("no token in any log", logged.length > 0 && !logged.some((l) => l.includes(TOKEN)));

say(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
