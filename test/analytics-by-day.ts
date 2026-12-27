/**
 * Datos del panel que se calculan por dia, por herramienta y por cliente, y que
 * cuenta como uso propio.
 *
 *  - by_day: las series de 30 d de cada herramienta y cliente suman lo mismo
 *    que los eventos crudos; sin escaneres en los clientes.
 *  - by_window[*].tools: todas las herramientas (no 10), con sus fallos,
 *    latencia e ingresos.
 *  - revenue_by_client no cuenta los depositos y cuadra con el total de ingresos.
 *  - Coste: ninguna consulta nueva sobre la tabla de eventos, y las dos que
 *    cambian recorren el mismo indice que antes.
 *  - isInternalEvent: cartera propia, cuenta propia y nunca el nombre del cliente.
 *
 * SQL real: SQLite en memoria con todas las migraciones.
 *
 * Run: npx tsx test/analytics-by-day.ts
 */
import { makeSqliteD1 } from "./_support/sqlite-d1.js";
import { dailySeries, foldDays, getDashboardData, getWeeklySurfaceDigest } from "../src/analytics/queries.js";
import { isInternalEvent } from "../src/analytics/logger.js";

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

const DAY = 86_400_000;
const now = Math.floor(Date.now() / DAY) * DAY + 15 * 3_600_000;
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
const day = (ts: number) => new Date(ts).toISOString().slice(0, 10);

const d1 = makeSqliteD1();
const ins = d1.sqlite.prepare(
  "INSERT INTO analytics_events (ts, tool_name, payment_type, payer, revenue_usdc, latency_ms, detail, internal, client_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
);
type Ev = { ts: number; tool: string; type: string; payer: string; rev: number; lat: number; detail: string | null; internal: number; client: string | null };
const events: Ev[] = [];
const add = (e: Partial<Ev> & { ts: number }) => {
  const ev: Ev = { tool: "fetch_extract", type: "free_tool", payer: "anon:aa", rev: 0, lat: 100, detail: null, internal: 0, client: "claude-code", ...e };
  events.push(ev);
  ins.run(ev.ts, ev.tool, ev.type, ev.payer, ev.rev, ev.lat, ev.detail, ev.internal, ev.client);
};

// 14 herramientas a lo largo de 32 dias (los dos ultimos, fuera de la ventana de 30 d).
const TOOLS = Array.from({ length: 14 }, (_, i) => `tool_${String(i).padStart(2, "0")}`);
for (let d = 0; d < 32; d++)
  for (let t = 0; t < TOOLS.length; t++)
    for (let k = 0; k <= (d + t) % 4; k++)
      add({ ts: now - d * DAY - k * 3_600_000 - t * 60_000, tool: TOOLS[t], client: ["claude-code", "cursor", null][(d + k) % 3], lat: 50 + t * 10 + k });
add({ ts: now - 2 * DAY, tool: TOOLS[13], type: "tool_error", detail: "`url` is required (non-empty string)" });
add({ ts: now - 2 * DAY + 5, tool: TOOLS[13], type: "tool_error", detail: "TypeError: cannot read properties of undefined" });
// Uso de pago y un deposito desde el mismo cliente.
add({ ts: now - 3 * DAY, type: "x402_paid", payer: "0xabc", rev: 0.02, client: "toolsnap-local" });
add({ ts: now - 3 * DAY + 9, type: "prepaid", payer: "0xabc", rev: 0.06, client: "toolsnap-local" });
add({ ts: now - 3 * DAY + 20, tool: "account_deposit", type: "deposit_success", payer: "0xabc", rev: 0.5, client: "toolsnap-local" });
add({ ts: now - 3 * DAY + 30, tool: "fiat_webhook", type: "fiat_deposit_success", payer: "account:1", rev: 5, client: "toolsnap-local" });
// Escaner, trafico interno, y un cliente con el nombre mas incomodo posible.
add({ ts: now - DAY, client: "glama", type: "prepaid", rev: 0.01, payer: "0xdef" });
add({ ts: now - DAY + 1, client: "cursor", internal: 1, type: "prepaid", rev: 0.03, payer: "0xfff" });
add({ ts: now - DAY + 2, client: "__proto__" });
add({ ts: now - DAY + 3, client: "claude-code", type: "connect", lat: 0 });

const realNow = Date.now;
Date.now = () => now;
const outside = await getDashboardData(d1.db, false, { fresh: true });
const sqlOutside = d1.log.slice();
const all = await getDashboardData(d1.db, true, { fresh: true });
Date.now = realNow;

const deposit = (e: Ev) => e.type === "deposit_success" || e.type === "fiat_deposit_success";
const since30 = now - 30 * DAY;
const visible = events.filter((e) => e.ts >= since30 && e.type !== "connect" && !e.internal && e.client !== "glama");

console.log("series por dia");
{
  const { days, tools, clients } = outside.by_day;
  assert("31 dias UTC seguidos, del de hace 30 al de hoy", days.length === 31 && days[0] === day(since30) && days[30] === day(now), `${days[0]} ${days.at(-1)}`);
  const expected = (key: (e: Ev) => string) => {
    const m = new Map<string, [number, number]>();
    for (const e of visible) {
      const k = `${key(e)}|${day(e.ts)}`;
      const a = m.get(k) ?? [0, 0];
      m.set(k, [a[0] + 1, a[1] + (deposit(e) ? 0 : e.rev)]);
    }
    return m;
  };
  const same = (series: typeof tools, want: Map<string, [number, number]>) => {
    let points = 0;
    for (const [id, serie] of Object.entries(series))
      for (const [i, calls, revenue] of serie) {
        const w = want.get(`${id}|${days[i]}`);
        if (!w || w[0] !== calls || !near(w[1], revenue)) return false;
        points++;
      }
    return points === want.size;
  };
  assert("cada herramienta, dia a dia, igual que los eventos crudos", same(tools, expected((e) => e.tool)));
  assert("cada cliente, dia a dia, igual que los eventos crudos", same(clients, expected((e) => e.client ?? "unknown")));
  assert("los escaneres no salen como clientes", !("glama" in clients));
  assert("un cliente llamado __proto__ es una clave mas", Object.keys(clients).includes("__proto__") && ({} as Record<string, unknown>).polluted === undefined);
  assert("las series van en orden y sin dias repetidos", Object.values(tools).every((s) => s.every((p, i) => i === 0 || p[0] > s[i - 1][0])));
  assert("foldDays y dailySeries con listas vacias", foldDays([], () => "").length === 0 && Object.keys(dailySeries([], () => "", 0)).length === 0);
}

console.log("tabla de herramientas completa");
{
  const w = outside.by_window.d30;
  const ids = new Set(visible.map((e) => e.tool));
  assert("salen todas, no 10", w.tools.length === ids.size && w.tools.length > 14, String(w.tools.length));
  assert("sus llamadas suman el total de la ventana", w.tools.reduce((s, r) => s + r.calls, 0) === w.calls, `${w.calls}`);
  assert("sus ingresos suman el total de la ventana", near(w.tools.reduce((s, r) => s + r.revenue, 0), w.revenue), `${w.revenue}`);
  const last = w.tools.find((r) => r.tool === TOOLS[13])!;
  assert("fallos repartidos por causa", last.our_errors === 1 && last.caller_errors === 1 && last.upstream_errors === 0, JSON.stringify(last));
  assert("latencia de las que no estan entre las 10 primeras", w.tools.every((r) => r.p50_latency_ms !== null && r.p95_latency_ms !== null && r.p50_latency_ms <= r.p95_latency_ms));
  assert("las listas de siempre siguen en 10", w.top_tools.length === 10 && w.latency_by_tool.length === 10);
  assert("24 h y 7 d cortan por su columna", outside.by_window.h24.tools.reduce((s, r) => s + r.calls, 0) === outside.by_window.h24.calls && outside.by_window.d7.tools.reduce((s, r) => s + r.calls, 0) === outside.by_window.d7.calls);
}

console.log("ingresos por cliente");
{
  const rows = outside.surface.revenue_by_client;
  assert("sin depositos: 0,08 y no 5,58", near(rows.find((r) => r.client === "toolsnap-local")!.revenue, 0.08), JSON.stringify(rows.slice(0, 3)));
  assert("cuadra con el total de ingresos", near(rows.reduce((s, r) => s + r.revenue, 0), outside.summary.revenue_30d));
  assert("externo no cuenta escaneres ni lo interno", !rows.some((r) => r.client === "glama") && near(rows.find((r) => r.client === "cursor")!.revenue, 0));
  assert("con lo interno, si, y sigue cuadrando", near(all.surface.revenue_by_client.reduce((s, r) => s + r.revenue, 0), all.summary.revenue_30d) && near(all.summary.revenue_30d, 0.12), `${all.summary.revenue_30d}`);
  assert("calls_by_client lleva los ingresos de su ventana", near(outside.by_window.d7.calls_by_client.find((r) => r.client === "toolsnap-local")!.revenue, 0.08) && outside.by_window.h24.calls_by_client.every((r) => r.probe || r.revenue === 0));
  const digest = await getWeeklySurfaceDigest(d1.db, now);
  assert("el resumen semanal tampoco suma los depositos", near(digest.total_revenue_this_week, 0.08), String(digest.total_revenue_this_week));
}

console.log("coste en D1");
{
  const grouped = sqlOutside.filter((s) => /GROUP BY (tool_name|COALESCE\(client_name)/.test(s));
  assert("una consulta por herramienta y una por cliente", grouped.length === 2, String(grouped.length));
  const plan = (sql: string) =>
    (d1.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(Array(sql.split("?").length - 1).fill(0) as never[])) as Array<{ detail: string }>).map((r) => r.detail).join(" / ");
  for (const sql of grouped) {
    const before = sql.replace(/, ts \/ 86400000`?$/, "").replace(/,\s*ts \/ 86400000 AS day/, "");
    assert("el dia no cambia el recorrido: mismo plan que sin el", before !== sql && plan(sql) === plan(before) && !/SCAN analytics_events(?! USING)/.test(plan(sql)), `${plan(sql)} | ${plan(before)}`);
  }
}

console.log("uso propio");
{
  const env = { INTERNAL_WALLETS: "0xAAA, admin", INTERNAL_PAYERS: " 0xBBB ,acct:Cuenta-1," };
  const is = (e: { payer: string; internal?: boolean; accountId?: string | null }) => isInternalEvent(env, e);
  assert("cartera de cualquiera de las dos listas, sin mirar mayusculas", is({ payer: "0xaaa" }) && is({ payer: "0xbbb" }));
  assert("cuenta propia con cualquier clave o token", is({ payer: "key:1", accountId: "cuenta-1" }) && is({ payer: "oauth:9", accountId: "Cuenta-1" }));
  assert("saldo de la cuenta propia (acct:)", is({ payer: "acct:cuenta-1" }));
  assert("otra cartera, otra cuenta y anonimos siguen siendo externos", !is({ payer: "0xccc" }) && !is({ payer: "key:1", accountId: "otra" }) && !is({ payer: "anon:aa" }) && !is({ payer: "" }));
  assert("sin listas, solo la marca y admin", !isInternalEvent({}, { payer: "0xaaa" }) && !isInternalEvent({}, { payer: "" }) && isInternalEvent({}, { payer: "admin" }) && isInternalEvent({}, { payer: "x", internal: true }));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
