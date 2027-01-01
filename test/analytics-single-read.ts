/**
 * La lectura unica del panel (src/analytics/event-window.ts) frente al calculo
 * anterior, sobre los mismos datos y en un SQLite real con las migraciones.
 *
 * Covers:
 *  - El payload entero de getDashboardData es igual al de antes
 *    (test/_support/dashboard-before.ts), con y sin trafico interno, leyendo en
 *    una pagina y en muchas, con llamadas que comparten milisegundo.
 *  - Pasar de las 50.000 llamadas a las que recortaba el LIMIT de antes no
 *    pierde ninguna.
 *  - Al llegar al tope de paginas avisa (summary.incomplete_before_ts y el
 *    texto del panel), lo que falta es lo mas viejo, y 24 h y 7 d salen enteras.
 *  - Una sola consulta recorre las llamadas de 30 d, por indice y sin ordenar.
 *  - Las tres consultas de los crones leen por indice y hacen lo mismo que antes.
 *
 * Run: npx tsx test/analytics-single-read.ts
 */
import "./_support/text-modules.js";
import { makeSqliteD1, type SqliteD1 } from "./_support/sqlite-d1.js";
import { dashboardBefore } from "./_support/dashboard-before.js";
import { getDashboardData, type DashboardData } from "../src/analytics/queries.js";
import { rollupAnalyticsDaily } from "../src/analytics/daily.js";
import { EVENT_PAGE_ROWS, MAX_EVENT_PAGES } from "../src/analytics/event-window.js";
import { coverageNotice } from "../src/analytics/panel/panel-lib.js";
import { CONNECT_RETENTION_DAYS } from "../src/analytics/retention.js";

const { runRetention } = await import("../src/alerts/usage-alerts.js");
const { checkServerHealth } = await import("../src/alerts/health.js");
const { expireStaleReplyCandidates } = await import("../src/x-agent/discovery.js");

let passed = 0;
let failed = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  ✓  ${name}`);
    passed++;
  } else {
    console.log(`  ✗  ${name}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 20, 15, 30);
Date.now = () => NOW;

/** mulberry32: los mismos datos en cada pasada. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOOLS = ["fetch_extract", "html_to_markdown", "sitemap_parse", "pdf_text_extract", "csv_query", "json_query", "screenshot_url", "keyword_research", "image_generate", "wallet_setup", "tool_catalog", "hash", "no_existe", "constructor"];
const CLIENTS: Array<string | null> = ["claude-ai", "claude-code", "cursor", "python-script", "Cursor", "__proto__", "constructor", "", null, "glama", "smithery-scanner", "our-audit"];
const AGENTS: Array<string | null> = ["claude-cli/2.1", "python-httpx/0.27", "Mozilla/5.0 (compatible; bingbot/2.0)", "GlamaBot/1.0", "", null];
const OUTCOMES: Array<[type: string, weight: number, revenue: number]> = [
  ["free_tool", 60, 0], ["tool_error", 9, 0], ["402_rejected", 9, 0], ["x402_paid", 4, 0.02], ["x402_free_first", 1, 0],
  ["prepaid", 4, 0.01], ["api_key", 3, 0.013], ["oauth", 3, 0.25], ["settle_failed", 1, 0], ["prepaid_insufficient", 1, 0],
  ["oauth_rejected", 1, 0], ["deposit_failed", 1, 0], ["deposit_success", 1, 5.5], ["fiat_deposit_success", 1, 10],
  ["connect", 12, 0],
];
const WEIGHT = OUTCOMES.reduce((s, o) => s + o[1], 0);
const DETAILS: Record<string, Array<string | null>> = {
  "402_rejected": [null, "no_payment_payload", "no_payment_payload", "invalid signature", "insufficient_funds"],
  tool_error: [null, "TypeError: x is undefined", "Fetch failed: HTTP 403 Forbidden", "`url` is required (non-empty string)", "timeout"],
  deposit_success: [null, "replay of 0xabc"],
  fiat_deposit_success: ["order_1", "replay order_1"],
  free_tool: [null, "no deberia viajar"],
};

/** `days` hacia atras desde NOW; una de cada tres llamadas correctas comparte milisegundo con otras. */
function seed(d1: SqliteD1, count: number, days: number, agents = 90): void {
  const r = rng(11);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(r() * items.length)];
  const insert = d1.sqlite.prepare(
    `INSERT INTO analytics_events (ts, tool_name, payment_type, payer, revenue_usdc, latency_ms, detail, client, internal, client_name, session_id, cogs_usdc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  d1.sqlite.exec("BEGIN");
  for (let i = 0; i < count; i++) {
    let x = r() * WEIGHT;
    const [type, , revenue] = OUTCOMES.find((o) => (x -= o[1]) <= 0) ?? OUTCOMES[0];
    let ts = NOW - Math.floor(r() * r() * days * DAY);
    // Los cortes caen entre llamadas; el log de fallos se ordena solo por ts, asi que esos no empatan.
    if (type === "free_tool" && r() < 0.35) ts = Math.floor(ts / HOUR) * HOUR;
    const agent = Math.floor(r() * agents);
    const payer = type === "connect" || r() < 0.03 ? "anon" : revenue > 0 ? pick(["0xAbC1", "acct:uno", "acct:dos", "key:k1", "oauth:t1"]) : r() < 0.02 ? "admin" : `${r() < 0.02 ? "ANON" : "anon"}:${agent}`;
    const session = r() < 0.15 ? null : r() < 0.03 ? "" : `s${agent}-${Math.floor(r() * 6)}`;
    insert.run(
      ts, pick(TOOLS), type, payer, revenue, r() < 0.1 ? 0 : Math.floor(r() * r() * 9000), pick(DETAILS[type] ?? [null, "x"]),
      pick(AGENTS), r() < 0.12 ? 1 : 0, pick(CLIENTS), session, r() < 0.3 ? Math.round(r() * 20000) / 1e6 : null
    );
  }
  d1.sqlite.exec("COMMIT");
}

/** Importes a micro-USDC (antes, los totales arrastraban el ruido de sumar en coma flotante). */
const normal = (v: unknown): unknown =>
  typeof v === "number" ? Math.round(v * 1e6) / 1e6
  : Array.isArray(v) ? v.map(normal)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [`.${k}`, normal(x)]))
  : v;

/** El payload nuevo, sin los dos campos que antes no existian; el embudo por cliente no tenia orden. */
function comparable(data: unknown): Record<string, unknown> {
  const d = structuredClone(data) as DashboardData;
  delete (d.summary as Partial<DashboardData["summary"]>).incomplete_before_ts;
  delete (d.surface as Partial<DashboardData["surface"]>).connects_capped;
  d.surface.funnel_by_client.sort((a, b) => (a.client < b.client ? -1 : 1));
  return normal(d) as Record<string, unknown>;
}

/** Campos que no coinciden, con su ruta. */
function diff(a: unknown, b: unknown, path = ""): string[] {
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return Array.from(keys).flatMap((k) => diff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}/${k}`));
  }
  return Object.is(a, b) ? [] : [`${path}: antes ${JSON.stringify(a)}, ahora ${JSON.stringify(b)}`];
}

const canaryFetch = async () => new Response("ok");
const before = (d1: SqliteD1, internal: boolean) => dashboardBefore(d1.db, internal, undefined, canaryFetch);
const after = (d1: SqliteD1, internal: boolean, pages?: { pageRows?: number; maxPages?: number }) =>
  getDashboardData(d1.db, internal, { fresh: true, canaryFetch, pages });
const callsIn = (d1: SqliteD1, sinceMs: number): number =>
  Number((d1.sqlite.prepare("SELECT count(*) AS n FROM analytics_events WHERE payment_type <> 'connect' AND ts >= ?").get(sinceMs) as { n: number }).n);

const d1 = makeSqliteD1();
seed(d1, 9000, 40);
d1.sqlite.exec("INSERT INTO balances (address, balance_micro, total_deposited_micro, total_spent_micro, created_at, updated_at) VALUES ('0xabc', 1500000, 5000000, 3500000, 1, 1)");
d1.sqlite.exec(`INSERT INTO directory_stats (ts, source, use_count) VALUES (${NOW - DAY}, 'glama', 12)`);
await rollupAnalyticsDaily({ PREPAID_DB: d1.db }, NOW, 365);

console.log("mismas cifras que el calculo anterior");
const payloads: Record<string, Awaited<ReturnType<typeof before>>> = {};
for (const internal of [false, true]) {
  const label = internal ? "con trafico interno" : "sin trafico interno";
  const old = await before(d1, internal);
  payloads[label] = old;
  for (const [how, pages] of [["una pagina", undefined], ["paginas de 97", { pageRows: 97, maxPages: 1000 }]] as const) {
    const now = await after(d1, internal, pages);
    const changes = diff(comparable(old), comparable(now));
    assert(`${label}, ${how}: el payload entero coincide`, changes.length === 0, `${changes.length} diferencias; ${changes.slice(0, 6).join(" · ")}`);
    assert(`${label}, ${how}: sin aviso`, now.summary.incomplete_before_ts === null && !now.surface.connects_capped && coverageNotice(now) === "");
  }
}
{
  // Que la comparacion no pase por vacia: cada vista tiene datos y el boton cambia las cifras.
  const [out, all] = [payloads["sin trafico interno"], payloads["con trafico interno"]];
  const views = [out.top_tools, out.payment_breakdown, out.latency_by_tool, out.error_rate_by_tool, out.by_window.h24.cogs, out.by_window.d7.tools, out.surface.funnel_by_client, out.surface.revenue_by_client, out.calls_by_halfhour, out.credit_purchases];
  assert("los datos de prueba llenan todas las vistas", views.every((v) => v.length > 0) && out.recent_errors.length === 200 && out.summary.returning_agents_7d > 0 && out.summary.revenue_30d > 0, views.map((v) => v.length).join());
  assert("con y sin trafico interno son cifras distintas", all.summary.calls_30d > out.summary.calls_30d && all.summary.revenue_30d > out.summary.revenue_30d, `${all.summary.calls_30d} / ${out.summary.calls_30d}`);
  assert("hay escaneres que se cuentan aparte", out.surface.calls_by_client.some((c) => c.probe));
}

console.log("\npor encima de 50.000 llamadas");
{
  const big = makeSqliteD1();
  seed(big, 62_000, 29, 9000);
  // El embudo cruza cada 402 con cada pago: con miles de los dos, SQLite tarda segundos y aqui no se mira.
  big.sqlite.exec("UPDATE analytics_events SET payment_type = 'prepaid_rejected' WHERE payment_type = '402_rejected'");
  const total = callsIn(big, NOW - 30 * DAY);
  const data = await after(big, true);
  assert("se cuentan todas", total > 50_000 && data.summary.calls_30d === total && data.summary.incomplete_before_ts === null, `${data.summary.calls_30d} de ${total}`);
  const withLatency = Number((big.sqlite.prepare("SELECT round(avg(latency_ms)) AS n FROM analytics_events WHERE payment_type <> 'connect' AND latency_ms > 0").get() as { n: number }).n);
  assert("la latencia media tambien sale de todas (antes, LIMIT 50000)", data.summary.avg_latency_ms === withLatency, `${data.summary.avg_latency_ms} vs ${withLatency}`);
  assert("el tope queda por encima del LIMIT de antes", EVENT_PAGE_ROWS * MAX_EVENT_PAGES >= 2 * 50_000);
}

console.log("\nal llegar al tope");
{
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (m: string) => void warnings.push(m);
  const full = await after(d1, true);
  const in7 = callsIn(d1, NOW - 7 * DAY);
  const cut = await after(d1, true, { pageRows: 500, maxPages: Math.ceil(in7 / 500) + 1 });
  const exact = await after(d1, true, { pageRows: callsIn(d1, NOW - 30 * DAY), maxPages: 1 });
  console.warn = warn;
  const from = cut.summary.incomplete_before_ts;
  assert("dice desde cuando estan completas", from !== null && from < NOW - 7 * DAY && from > NOW - 30 * DAY, String(from));
  assert("desde ahi no falta ninguna", callsIn(d1, from!) <= cut.summary.calls_30d && cut.summary.calls_30d < full.summary.calls_30d, `${callsIn(d1, from!)} / ${cut.summary.calls_30d} / ${full.summary.calls_30d}`);
  const recent = diff(normal([full.by_window.h24, full.by_window.d7]), normal([cut.by_window.h24, cut.by_window.d7]));
  // Juntar los seudonimos de un mismo agente usa sus sesiones de 30 d: con menos historia salen algunos de mas.
  assert("24 h y 7 d salen enteras (menos el recuento de agentes anonimos)", recent.every((d) => d.includes("/.unique_anon_agents:")), recent.slice(0, 6).join(" · "));
  assert("las series por dia tambien", diff(full.calls_by_day, cut.calls_by_day).length === 0);
  assert("el panel lo dice con la fecha", /^Hay más llamadas .* desde el \d{1,2} (nov|dic) a las \d{2}:\d{2}\.$/.test(coverageNotice(cut)), coverageNotice(cut));
  assert("y queda en los logs del Worker", warnings.some((w) => w.includes(new Date(from!).toISOString())));
  assert("justo en el limite avisa: no puede saber si quedaba alguna", exact.summary.incomplete_before_ts !== null && exact.summary.calls_30d === full.summary.calls_30d);
  assert("las conexiones tienen su propio aviso", /conexiones/.test(coverageNotice({ summary: {}, surface: { connects_capped: true } })));
}

console.log("\ncoste en D1");
const plan = (sql: string): string =>
  (d1.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(Array(sql.split("?").length - 1).fill(0) as never[])) as Array<{ detail: string }>).map((r) => r.detail).join(" / ");
{
  for (const internal of [false, true]) {
    d1.log.length = 0;
    await after(d1, internal, { pageRows: 6000 });
    const reads = d1.log.filter((sql) => /latency_ms/.test(sql));
    assert(`dos paginas, y ninguna otra consulta lee las llamadas enteras (interno: ${internal})`, reads.length === 2 && !d1.log.some((sql) => /GROUP BY (tool_name|COALESCE\(client_name)/.test(sql)), String(reads.length));
    for (const sql of reads) assert("por el indice, hacia atras, sin B-tree temporal", /^SEARCH analytics_events USING INDEX idx_ae_noconnect_ts \(ts>/.test(plan(sql)) && !/TEMP B-TREE/.test(plan(sql)), plan(sql));
    const connects = d1.log.find((sql) => /payment_type = 'connect'/.test(sql))!;
    assert("los connects, solo los de la ventana", /\(payment_type=\? AND internal=\? AND ts>\?\)/.test(plan(connects)), plan(connects));
    assert("ninguna lista IN en la lectura grande: D1 cobra una fila por comprobacion", reads.every((sql) => !/\bIN \(/.test(sql)));
  }
}

console.log("\ncrones");
const kvStore = new Map<string, string>();
const kv = { get: async (k: string) => kvStore.get(k) ?? null, put: async (k: string, v: string) => void kvStore.set(k, v), delete: async (k: string) => void kvStore.delete(k) };
const env = { PREPAID_DB: d1.db, X402_NONCES: kv, TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "c" } as never;
const sent: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input).includes("api.telegram.org")) sent.push(JSON.parse(String(init?.body)).text);
  return new Response("{}", { status: 200 });
}) as typeof fetch;
{
  const old = NOW - (CONNECT_RETENTION_DAYS + 1) * DAY;
  const add = d1.sqlite.prepare("INSERT INTO analytics_events (ts, tool_name, payment_type, payer, internal) VALUES (?, 'x', ?, 'anon', ?)");
  add.run(old, "connect", 0);
  add.run(old, "connect", 1);
  add.run(old, "free_tool", 0);
  const count = (where: string): number => Number((d1.sqlite.prepare(`SELECT count(*) AS n FROM analytics_events WHERE ${where}`).get() as { n: number }).n);
  const recent = count(`payment_type = 'connect' AND ts >= ${NOW - CONNECT_RETENTION_DAYS * DAY}`);
  d1.log.length = 0;
  const log = console.log;
  console.log = () => {};
  await runRetention(env, new Date(NOW));
  console.log = log;
  assert("retencion: borra los connects viejos, internos o no, y nada mas", count(`ts = ${old}`) === 1 && count("payment_type = 'connect'") === recent, `${count(`ts = ${old}`)}`);
  const sql = d1.log.find((s) => /^DELETE.*connect/.test(s))!;
  assert("retencion: entra por (payment_type, internal, ts)", /idx_ae_pay_int_ts_client \(payment_type=\? AND internal=\? AND ts<\?\)/.test(plan(sql)), plan(sql));
}
{
  const seconds = Math.floor(NOW / 1000);
  const queue = d1.sqlite.prepare("INSERT INTO x_queue (id, account, kind, text, reply_to_tweet_id, status, created_at) VALUES (?, 'personal', 'reply', 'x', ?, ?, 1)");
  const candidate = d1.sqlite.prepare("INSERT INTO x_reply_candidates (id, sweep_id, tweet_id, status, queue_id, created_at) VALUES (?, 's', ?, ?, ?, ?)");
  const rows: Array<[id: number, queueStatus: string, status: string, created: number]> = [
    [1, "pending_approval", "alerted", 1], // caduca
    [2, "pending_approval", "alerted", seconds], // reciente
    [3, "published", "alerted", 1],
    [4, "pending_approval", "skipped", 1],
  ];
  for (const [id, queueStatus, status, created] of rows) {
    queue.run(id, `t${id}`, queueStatus);
    candidate.run(id, `t${id}`, status, id, created);
  }
  d1.log.length = 0;
  const expired = await expireStaleReplyCandidates(d1.db);
  const states = (d1.sqlite.prepare("SELECT c.status AS c, q.status AS q FROM x_reply_candidates c JOIN x_queue q ON q.id = c.queue_id ORDER BY c.id").all() as Array<{ c: string; q: string }>).map((s) => `${s.c}/${s.q}`);
  assert("respuestas de X: caduca solo la vieja y pendiente", expired === 1 && states.join() === "expired/canceled,alerted/pending_approval,alerted/published,skipped/pending_approval", states.join());
  const sql = d1.log.find((s) => /CROSS JOIN x_reply_candidates/.test(s))!;
  assert("respuestas de X: la cola primero, por indice", /^SEARCH q USING INDEX idx_x_queue_due \(status=\?\) \/ SEARCH c USING INDEX idx_x_reply_candidates_tweet/.test(plan(sql)), plan(sql));
}
{
  d1.log.length = 0;
  await checkServerHealth(env, new Date(NOW));
  assert("salud: con trafico no cuenta los eventos", !d1.log.some((s) => /count\(\*\)/.test(s)) && !sent.some((t) => /sin trafico|restablecido/.test(t)));
  const later = new Date(NOW + 5 * HOUR);
  await checkServerHealth(env, later);
  assert("salud: sin un solo evento en 3 h, avisa", sent.filter((t) => /sin trafico/.test(t)).length === 1, sent.join(" | "));
  for (let i = 0; i < 3; i++) d1.sqlite.prepare("INSERT INTO analytics_events (ts, tool_name, payment_type, payer) VALUES (?, 'x', 'connect', 'anon')").run(NOW + 5 * HOUR - i);
  await checkServerHealth(env, later);
  assert("salud: al volver, dice cuantos", sent.some((t) => /restablecido \(3 eventos/.test(t)), sent.join(" | "));
}
globalThis.fetch = realFetch;

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
